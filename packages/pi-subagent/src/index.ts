import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum, type Message, type Usage } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getMarkdownTheme, truncateHead } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { AGENT_NAMES, type AgentConfig, type AgentName, discoverAgents } from "./agents.ts";

const MAX_TASKS = 3;
const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_OUTPUT_LINES = 120;
const MAX_STDERR_BYTES = 8 * 1024;
const ROOT_GUIDANCE =
	"Delegation: use subagent only when it saves context or time; do simple work directly. The root owns " +
	"requirements, architecture, synthesis, diff inspection, verification, and acceptance. Use explore for " +
	"one unknown, implement for one decided scope, and audit for one risk lens. Give bounded packets; " +
	"parallel tasks must be independent and read-only; use one writer.";
const CHILD_SYSTEM_PROMPT =
	"You are a bounded coding subagent. Follow the task, role, and loaded project instructions. " +
	"Read any listed skill before acting. Inspect evidence before concluding, use tools only as needed, " +
	"never delegate or widen scope, and report verification and uncertainty concisely.";
const BUNDLED_AGENTS_DIR = fileURLToPath(new URL("./agents", import.meta.url));

const TaskSchema = Type.Object({
	agent: StringEnum(AGENT_NAMES, { description: "Bounded role: explore, implement, or audit" }),
	task: Type.String({ description: "Goal, scope, constraints, acceptance criteria, verification, and output contract" }),
	cwd: Type.Optional(
		Type.String({ description: "Working directory; relative paths resolve from the root session cwd" }),
	),
	model: Type.Optional(
		Type.String({ description: "Exceptional built-in Pi model override, optionally with :thinking" }),
	),
	skills: Type.Optional(
		Type.Array(Type.String({ description: "Skill file or directory path" }), {
			description: "Zero to two explicitly relevant skills",
			maxItems: 2,
		}),
	),
});

const SubagentParamsSchema = Type.Object({
	tasks: Type.Array(TaskSchema, {
		description: "One task, or independent read-only tasks to run in parallel",
		minItems: 1,
		maxItems: MAX_TASKS,
	}),
});

type SubagentParams = Static<typeof SubagentParamsSchema>;
type DelegatedTask = SubagentParams["tasks"][number];

type RunStatus = "running" | "completed" | "failed";

interface RunResult {
	agent: AgentName;
	agentSource: AgentConfig["source"];
	task: string;
	cwd: string;
	status: RunStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: Usage;
	turns: number;
	contextTokens: number;
	model: string;
	stopReason?: string;
	errorMessage?: string;
}

interface SubagentDetails {
	projectAgentsDir: string | null;
	results: RunResult[];
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function addUsage(total: Usage, usage: Usage | undefined): void {
	if (!usage) return;
	total.input += usage.input || 0;
	total.output += usage.output || 0;
	total.cacheRead += usage.cacheRead || 0;
	total.cacheWrite += usage.cacheWrite || 0;
	total.totalTokens += usage.totalTokens || 0;
	if (usage.cacheWrite1h !== undefined) total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
	if (usage.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
	total.cost.input += usage.cost?.input || 0;
	total.cost.output += usage.cost?.output || 0;
	total.cost.cacheRead += usage.cost?.cacheRead || 0;
	total.cost.cacheWrite += usage.cost?.cacheWrite || 0;
	total.cost.total += usage.cost?.total || 0;
}

function aggregateUsage(results: RunResult[]): Usage {
	const total = emptyUsage();
	for (const result of results) addUsage(total, result.usage);
	return total;
}

function formatTokens(value: number): string {
	if (value < 1_000) return String(value);
	if (value < 10_000) return `${(value / 1_000).toFixed(1)}k`;
	return `${Math.round(value / 1_000)}k`;
}

function formatUsage(result: RunResult): string {
	const parts = [`${result.turns}t`];
	if (result.usage.input) parts.push(`↑${formatTokens(result.usage.input)}`);
	if (result.usage.output) parts.push(`↓${formatTokens(result.usage.output)}`);
	if (result.usage.cacheRead) parts.push(`R${formatTokens(result.usage.cacheRead)}`);
	if (result.usage.cost.total) parts.push(`$${result.usage.cost.total.toFixed(4)}`);
	if (result.contextTokens) parts.push(`ctx:${formatTokens(result.contextTokens)}`);
	parts.push(result.model);
	return parts.join(" ");
}

function finalOutput(messages: Message[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		const text = message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();
		if (text) return text;
	}
	return "";
}

function resultOutput(result: RunResult): string {
	const output = finalOutput(result.messages);
	if (result.status === "failed") {
		return result.errorMessage || output || result.stderr.trim() || "No response.";
	}
	return output || "No response.";
}

function cappedOutput(output: string): string {
	const truncated = truncateHead(output, { maxBytes: MAX_OUTPUT_BYTES, maxLines: MAX_OUTPUT_LINES });
	return truncated.truncated ? `${truncated.content}\n\n[Output truncated; full output is in tool details.]` : output;
}

function isFailure(result: RunResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	if (currentScript && !currentScript.startsWith("/$bunfs/root/") && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const executable = path.basename(process.execPath).toLowerCase();
	return /^(node|bun)(\.exe)?$/.test(executable)
		? { command: "pi", args }
		: { command: process.execPath, args };
}

function appendBounded(current: string, chunk: string, maxBytes: number): string {
	const combined = current + chunk;
	if (Buffer.byteLength(combined, "utf8") <= maxBytes) return combined;
	let tail = combined.slice(-maxBytes);
	while (Buffer.byteLength(tail, "utf8") > maxBytes) tail = tail.slice(1);
	return tail;
}

async function runAgent(
	rootCwd: string,
	depth: number,
	agent: AgentConfig,
	task: DelegatedTask,
	signal: AbortSignal | undefined,
	onProgress: (result: RunResult) => void,
): Promise<RunResult> {
	const cwd = path.resolve(rootCwd, task.cwd ?? ".");
	const model = task.model ?? agent.model;
	const result: RunResult = {
		agent: agent.name,
		agentSource: agent.source,
		task: task.task,
		cwd,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		turns: 0,
		contextTokens: 0,
		model,
	};

	const args = [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-approve",
		"--model",
		model,
		"--models",
		model,
		"--tools",
		agent.tools.join(","),
		"--system-prompt",
		CHILD_SYSTEM_PROMPT,
		"--append-system-prompt",
		agent.systemPrompt,
	];
	for (const skill of task.skills ?? []) args.push("--skill", path.resolve(cwd, skill));
	args.push(`Task:\n${task.task}`);

	let stdoutBuffer = "";
	let aborted = false;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const invocation = getPiInvocation(args);

	await new Promise<void>((resolve) => {
		const child = spawn(invocation.command, invocation.args, {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				PI_OFFLINE: "1",
				PI_SKIP_VERSION_CHECK: "1",
				PI_SUBAGENT_DEPTH: String(depth + 1),
			},
		});

		const processLine = (line: string) => {
			if (!line.trim()) return;
			try {
				const event = JSON.parse(line) as { type?: string; message?: Message };
				if (event.type !== "message_end" || !event.message || event.message.role === "user") return;
				result.messages.push(event.message);
				if (event.message.role === "assistant") {
					result.turns++;
					addUsage(result.usage, event.message.usage);
					result.contextTokens = event.message.usage?.totalTokens ?? result.contextTokens;
					result.model = event.message.model || result.model;
					result.stopReason = event.message.stopReason;
					result.errorMessage = event.message.errorMessage;
				}
				onProgress(result);
			} catch {
				// Ignore non-JSON stdout; JSON mode's message_end events are authoritative.
			}
		};

		child.stdout.on("data", (chunk) => {
			stdoutBuffer += chunk.toString();
			const lines = stdoutBuffer.split("\n");
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		});
		child.stderr.on("data", (chunk) => {
			result.stderr = appendBounded(result.stderr, chunk.toString(), MAX_STDERR_BYTES);
		});
		child.on("error", (error) => {
			result.errorMessage = error.message;
		});
		child.on("close", (code) => {
			if (stdoutBuffer.trim()) processLine(stdoutBuffer);
			if (signal) signal.removeEventListener("abort", abort);
			if (killTimer) clearTimeout(killTimer);
			result.exitCode = aborted ? 1 : (code ?? 1);
			if (aborted) result.stopReason = "aborted";
			if (!aborted && result.exitCode === 0 && !result.messages.some((message) => message.role === "assistant")) {
				result.exitCode = 1;
				result.errorMessage ||= result.stderr.trim() || "Child produced no assistant response.";
			}
			result.status = isFailure(result) ? "failed" : "completed";
			onProgress(result);
			resolve();
		});

		function abort() {
			aborted = true;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => {
				if (child.exitCode === null) child.kill("SIGKILL");
			}, 5_000);
			killTimer.unref?.();
		}

		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });
	});

	return result;
}

function lastActivity(result: RunResult): string {
	if (result.status !== "running") return resultOutput(result).split("\n")[0].slice(0, 160);
	for (let messageIndex = result.messages.length - 1; messageIndex >= 0; messageIndex--) {
		const message = result.messages[messageIndex];
		if (message.role !== "assistant") continue;
		for (let partIndex = message.content.length - 1; partIndex >= 0; partIndex--) {
			const part = message.content[partIndex];
			if (part.type === "toolCall") return `→ ${part.name}`;
			if (part.type === "text" && part.text.trim()) return part.text.trim().split("\n")[0].slice(0, 160);
		}
	}
	return "starting…";
}

function statusIcon(status: RunStatus): string {
	return status === "running" ? "…" : status === "completed" ? "✓" : "✗";
}

export default function subagentExtension(pi: ExtensionAPI): void {
	const parsedDepth = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
	const depth = Number.isFinite(parsedDepth) ? parsedDepth : 0;
	if (depth > 0) return;

	pi.on("before_agent_start", (event) => {
		if (!pi.getActiveTools().includes("subagent") || event.systemPrompt.includes(ROOT_GUIDANCE)) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${ROOT_GUIDANCE}` };
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: "Delegate one to three bounded explore, implement, or audit tasks; multiple tasks run in parallel.",
		promptSnippet: "Delegate bounded exploration, implementation, or audit work",
		parameters: SubagentParamsSchema,
		prepareArguments(args) {
			if (!args || typeof args !== "object") return args as SubagentParams;
			const legacy = args as { agent?: unknown; task?: unknown; tasks?: unknown };
			if (!legacy.tasks && typeof legacy.agent === "string" && typeof legacy.task === "string") {
				return { tasks: [{ agent: legacy.agent, task: legacy.task }] } as SubagentParams;
			}
			return args as SubagentParams;
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const discovery = discoverAgents(ctx.cwd, BUNDLED_AGENTS_DIR, ctx.isProjectTrusted());
			const byName = new Map(discovery.agents.map((agent) => [agent.name, agent]));
			const missing = params.tasks.map((task) => task.agent).filter((name) => !byName.has(name));
			if (missing.length > 0) {
				return {
					content: [{ type: "text", text: `Missing agent definition(s): ${[...new Set(missing)].join(", ")}.` }],
					details: { projectAgentsDir: discovery.projectAgentsDir, results: [] },
				};
			}
			if (params.tasks.length > 1 && params.tasks.some((task) => task.agent === "implement")) {
				return {
					content: [{ type: "text", text: "Invalid delegation: implement must run alone (one writer per working tree)." }],
					details: { projectAgentsDir: discovery.projectAgentsDir, results: [] },
				};
			}

			const results: RunResult[] = params.tasks.map((task) => {
				const agent = byName.get(task.agent)!;
				return {
					agent: task.agent,
					agentSource: agent.source,
					task: task.task,
					cwd: path.resolve(ctx.cwd, task.cwd ?? "."),
					status: "running",
					exitCode: null,
					messages: [],
					stderr: "",
					usage: emptyUsage(),
					turns: 0,
					contextTokens: 0,
					model: task.model ?? agent.model,
				};
			});
			const details = (): SubagentDetails => ({
				projectAgentsDir: discovery.projectAgentsDir,
				results: [...results],
			});
			const emit = () => {
				const done = results.filter((result) => result.status !== "running").length;
				onUpdate?.({
					content: [{ type: "text", text: `${done}/${results.length} delegated task(s) complete` }],
					details: details(),
				});
			};

			await Promise.all(
				params.tasks.map(async (task, index) => {
					results[index] = await runAgent(ctx.cwd, depth, byName.get(task.agent)!, task, signal, (current) => {
						results[index] = current;
						emit();
					});
				}),
			);
			if (signal?.aborted) throw new Error("Subagent execution aborted");

			const text = results
				.map(
					(result) =>
						`## ${result.agent}: ${result.status}\n\n${cappedOutput(resultOutput(result))}`,
				)
				.join("\n\n---\n\n");
			return {
				content: [{ type: "text", text }],
				details: details(),
				usage: aggregateUsage(results),
			};
		},

		renderCall(args, theme) {
			const tasks = args.tasks ?? [];
			const names = tasks.map((task) => task.agent).join(" + ") || "…";
			return new Text(
				theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", names) +
					theme.fg("muted", tasks.length > 1 ? " (parallel)" : ""),
				0,
				0,
			);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as SubagentDetails | undefined;
			if (!details?.results.length) {
				const content = result.content[0];
				return new Text(content?.type === "text" ? content.text : "No result.", 0, 0);
			}

			const done = details.results.filter((item) => item.status !== "running").length;
			if (!expanded) {
				let text = theme.fg("toolTitle", theme.bold(`subagents ${done}/${details.results.length}`));
				for (const item of details.results) {
					const color = item.status === "failed" ? "error" : item.status === "completed" ? "success" : "warning";
					text +=
						`\n${theme.fg(color, statusIcon(item.status))} ${theme.fg("accent", item.agent)} ` +
						theme.fg("dim", lastActivity(item));
				}
				if (done === details.results.length) {
					const usage = aggregateUsage(details.results);
					const turns = details.results.reduce((sum, item) => sum + item.turns, 0);
					const summary =
						`${turns}t ↑${formatTokens(usage.input)} ↓${formatTokens(usage.output)} ` +
						`$${usage.cost.total.toFixed(4)}`;
					text += `\n${theme.fg("dim", summary)}`;
				}
				return new Text(text, 0, 0);
			}

			const container = new Container();
			container.addChild(new Text(theme.fg("toolTitle", theme.bold(`subagents ${done}/${details.results.length}`)), 0, 0));
			for (const item of details.results) {
				const color = item.status === "failed" ? "error" : item.status === "completed" ? "success" : "warning";
				container.addChild(new Spacer(1));
				container.addChild(
					new Text(
						`${theme.fg(color, statusIcon(item.status))} ${theme.fg("accent", item.agent)}` +
							theme.fg("muted", ` (${item.agentSource})`),
						0,
						0,
					),
				);
				container.addChild(new Text(theme.fg("dim", `${item.cwd}\n${item.task}`), 0, 0));
				const output = item.status === "running" ? lastActivity(item) : resultOutput(item);
				container.addChild(new Spacer(1));
				container.addChild(new Markdown(output, 0, 0, getMarkdownTheme()));
				container.addChild(new Text(theme.fg("dim", formatUsage(item)), 0, 0));
			}
			return container;
		},
	});
}
