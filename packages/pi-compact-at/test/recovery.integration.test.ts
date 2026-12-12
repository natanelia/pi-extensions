import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const extensionPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));

async function startOfflineSession(
	t: import("node:test").TestContext,
	opts: {
		files?: Record<string, string>;
		compactAtConfig?: Record<string, unknown>;
		compactionSettings?: Record<string, unknown>;
		onChatTurn: (
			turn: number,
			payload: Record<string, unknown>,
			helpers: { cmd: (type: string, args?: Record<string, unknown>) => Promise<void> },
		) => Promise<{ content?: string; toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>; tokens?: number }>;
	},
) {
	const dir = await mkdtemp(join(tmpdir(), "pi-recovery-test-"));
	const captured: Array<{ kind: "summary" | "chat"; payload: Record<string, unknown> }> = [];
	let chatTurn = 0;

	let cmdFn: (type: string, args?: Record<string, unknown>) => Promise<void> = async () => {};

	const server = createServer(async (req, res) => {
		let body = "";
		for await (const part of req) body += part;
		const payload = JSON.parse(body) as { tools?: unknown[]; messages: Array<{ role: string; content: unknown }> };
		const isSummary = !payload.tools?.length;
		const lastText = JSON.stringify(payload.messages.at(-1)?.content ?? "");
		const isWarmup = !isSummary && lastText.includes("__WARMUP__");
		if (!isWarmup) captured.push({ kind: isSummary ? "summary" : "chat", payload });

		let delta: Record<string, unknown>;
		let finishReason = "stop";
		let tokens = 1000;
		if (isSummary) {
			delta = { role: "assistant", content: "## Goal\nResume task.\n## Next Steps\n1. Continue." };
		} else if (isWarmup) {
			delta = { role: "assistant", content: "Warmup ok." };
			tokens = 500;
		} else {
			chatTurn++;
			const step = await opts.onChatTurn(chatTurn, payload, { cmd: cmdFn });
			delta = step.toolCalls
				? {
						role: "assistant",
						...(step.content ? { content: step.content } : {}),
						tool_calls: step.toolCalls.map((tc, idx) => ({
							index: idx,
							id: "tc-" + chatTurn + "-" + idx,
							type: "function",
							function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
						})),
					}
				: { role: "assistant", content: step.content ?? "Done." };
			finishReason = step.toolCalls ? "tool_calls" : "stop";
			tokens = step.tokens ?? 1000;
		}

		res.writeHead(200, { "content-type": "text/event-stream" });
		const chunk = (choices: object[], usage?: object) =>
			res.write("data: " + JSON.stringify({ id: "t", object: "chat.completion.chunk", model: "fixture", choices, usage }) + "\n\n");
		chunk([{ index: 0, delta, finish_reason: null }]);
		chunk([{ index: 0, delta: {}, finish_reason: finishReason }]);
		chunk([], { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 });
		res.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");

	await writeFile(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl: "http://127.0.0.1:" + addr.port + "/v1",
					api: "openai-completions",
					apiKey: "fixture",
					models: [{ id: "fixture", contextWindow: 1_000_000, maxTokens: 4096 }],
				},
			},
		}),
	);
	await writeFile(
		join(dir, "settings.json"),
		JSON.stringify({ retry: { enabled: false }, cacheWarming: "off", ...(opts.compactionSettings ? { compaction: opts.compactionSettings } : {}) }),
	);
	if (opts.compactAtConfig) {
		await writeFile(join(dir, "compact-at.json"), JSON.stringify(opts.compactAtConfig));
	}
	if (opts.files) {
		for (const [rel, content] of Object.entries(opts.files)) {
			const full = join(dir, rel);
			await mkdir(join(full, ".."), { recursive: true });
			await writeFile(full, content);
		}
	}

	const sessionPath = join(dir, "session.jsonl");
	const child = spawn(
		process.env.PI_BOLT_TEST_BIN ?? "pi-bolt",
		[
			"--offline", "--mode", "rpc", "--no-extensions", "--no-skills", "--no-prompt-templates",
			"-e", extensionPath, "--model", "fixture/fixture", "--tools", "read,edit,bash,read_previous_session",
			"--session", sessionPath,
		],
		{ cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_TELEMETRY: "0" }, stdio: ["pipe", "pipe", "pipe"] },
	);
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	const events: Record<string, unknown>[] = [];
	let stderr = "";
	child.stderr.on("data", (d) => { stderr += d; });
	createInterface({ input: child.stdout }).on("line", (line) => {
		try { events.push(JSON.parse(line)); } catch { /* ignore */ }
	});
	t.after(async () => {
		child.kill("SIGTERM");
		const timer = globalThis.setTimeout(() => child.kill("SIGKILL"), 2000);
		await closed;
		globalThis.clearTimeout(timer);
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
		await rm(dir, { recursive: true, force: true });
	});

	const waitFor = async (pred: () => boolean, label: string) => {
		for (let i = 0; i < 300; i++) {
			if (pred()) return;
			assert.equal(child.exitCode, null, stderr);
			await delay(25);
		}
		assert.fail("Timeout waiting for " + label + "; stderr=" + stderr);
	};

	let cid = 0;
	cmdFn = async (type: string, args: Record<string, unknown> = {}) => {
		const id = String(++cid);
		child.stdin.write(JSON.stringify({ id, type, ...args }) + "\n");
		await waitFor(() => events.some((e) => e.type === "response" && e.id === id), "response:" + type);
	};

	await cmdFn("get_state");
	await cmdFn("prompt", { message: "__WARMUP__" });
	await waitFor(() => events.some((e) => e.type === "agent_settled"), "warmup");
	events.length = 0;

	return { dir, sessionPath, captured, events, cmd: cmdFn, waitFor };
}

test("defers discretionary idle cleanup while a queued follow-up reply is pending, then compacts on true idle", { timeout: 20000 }, async (t) => {
	let queued = false;
	let summariesBeforeFollowUp = -1;
	const PAD = "history ".repeat(260);
	const s = await startOfflineSession(t, {
		compactionSettings: { keepRecentTokens: 250 },
		compactAtConfig: { thresholdTokens: 550_000, idleThresholdTokens: 300_000, mode: "handoff", autoCleanSlate: false },
		onChatTurn: async (turn, _payload, { cmd }) => {
			if (turn === 1) return { tokens: 50_000, content: "Initial work. " + PAD };
			if (turn === 2) {
				if (!queued) {
					queued = true;
					void cmd("follow_up", { message: "Pending reply before idle" });
					await delay(80);
				}
				return { tokens: 350_000, content: "Answer before queued follow-up." };
			}
			summariesBeforeFollowUp = s.captured.filter((c) => c.kind === "summary").length;
			return { tokens: 360_000, content: "Answered pending follow-up." };
		},
	});

	await s.cmd("prompt", { message: "Phase 1 " + PAD });
	await s.waitFor(() => s.events.some((e) => e.type === "agent_settled"), "p1");
	await s.cmd("prompt", { message: "Phase 2 " + PAD });
	await s.waitFor(() => s.events.some((e) => e.type === "compaction_end"), "idle compaction");
	await delay(100);

	assert.equal(summariesBeforeFollowUp, 0, "discretionary idle cleanup must not interrupt a pending follow-up reply");
	assert.deepEqual(
		s.captured.map((c) => c.kind),
		["chat", "chat", "chat", "summary"],
	);
});

test("never delays hard active threshold compaction even when a follow-up message is queued", { timeout: 20000 }, async (t) => {
	let queued = false;
	let summariesBeforeFollowUp = -1;
	const PAD = "history ".repeat(260);
	const s = await startOfflineSession(t, {
		compactionSettings: { keepRecentTokens: 250 },
		compactAtConfig: { thresholdTokens: 200_000, idleThresholdTokens: 150_000, mode: "handoff", autoCleanSlate: false },
		onChatTurn: async (turn, payload, { cmd }) => {
			if (turn === 1) return { tokens: 50_000, content: "Initial work. " + PAD };
			if (turn === 2) {
				if (!queued) {
					queued = true;
					void cmd("follow_up", { message: "Queued while over hard active limit" });
					await delay(80);
				}
				return { tokens: 250_000, content: "Crossed hard active limit." };
			}
			if (JSON.stringify(payload.messages).includes("Queued while over hard active limit")) {
				summariesBeforeFollowUp = s.captured.filter((c) => c.kind === "summary").length;
			}
			return { tokens: 1500, content: "Handled after hard-limit compaction." };
		},
	});

	await s.cmd("prompt", { message: "Phase 1 " + PAD });
	await s.waitFor(() => s.events.some((e) => e.type === "agent_settled"), "p1");
	await s.cmd("prompt", { message: "Phase 2 " + PAD });
	await s.waitFor(() => summariesBeforeFollowUp !== -1, "queued follow-up after hard compaction");
	assert.ok(summariesBeforeFollowUp > 0, "the summary must precede the queued follow-up");
});

test("flags externally modified file as STALE in post-compaction context and allows explicit refresh read", { timeout: 20000 }, async (t) => {
	const PAD = "history ".repeat(260);
	let postSummaryPayload = "";
	const s = await startOfflineSession(t, {
		files: { "src/config.ts": "export const TIMEOUT = 30;\n" },
		compactionSettings: { keepRecentTokens: 250 },
		compactAtConfig: { thresholdTokens: 200_000, mode: "handoff", autoCleanSlate: false },
		onChatTurn: async (turn, payload) => {
			if (turn === 1) return { tokens: 50_000, toolCalls: [{ name: "read", arguments: { path: "src/config.ts" } }] };
			if (turn === 2) return { tokens: 60_000, content: "Read src/config.ts. " + PAD };
			if (turn === 3) return { tokens: 210_000, content: "Compacting now." };
			if (turn === 4) {
				postSummaryPayload = JSON.stringify(payload.messages);
				return { tokens: 1200, toolCalls: [{ name: "read", arguments: { path: "src/config.ts" } }] };
			}
			return { tokens: 1200, content: "Refreshed config successfully." };
		},
	});

	await s.cmd("prompt", { message: "Read src/config.ts " + PAD });
	await s.waitFor(() => s.events.some((e) => e.type === "agent_settled"), "t1");
	await s.cmd("prompt", { message: "Checkpoint " + PAD });
	await s.waitFor(() => s.events.some((e) => e.type === "compaction_end"), "compacted");

	const cfgPath = join(s.dir, "src/config.ts");
	await writeFile(cfgPath, "export const TIMEOUT = 90;\n");
	const future = new Date(Date.now() + 5000);
	await utimes(cfgPath, future, future);

	await s.cmd("prompt", { message: "Apply updated timeout from src/config.ts." });
	await s.waitFor(() => s.events.filter((e) => e.type === "agent_settled").length >= 3, "resumed");

	assert.ok(postSummaryPayload.includes("src/config.ts [full, STALE: changed on disk -> refresh before relying]"));
	const refreshRead = s.events.filter((e) => e.type === "tool_execution_end" && e.toolName === "read").at(-1) as { isError?: boolean; result?: { content?: Array<{ text?: string }> } } | undefined;
	assert.equal(refreshRead?.isError, false, "explicit refresh read must never be blocked");
	const readText = refreshRead?.result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
	assert.ok(readText.includes("TIMEOUT = 90"));

	const rawLines = await readFile(s.sessionPath, "utf8");
	assert.ok(rawLines.includes("TIMEOUT = 30"), "original session history must remain intact");
});


test("sends the progress notice in the next request in an active tool loop", { timeout: 20000 }, async (t) => {
	let nextRequest = "";
	const s = await startOfflineSession(t, {
		files: { "fixture.txt": "fixture" },
		onChatTurn: async (turn, payload) => {
			if (turn <= 15) return { toolCalls: [{ name: "read", arguments: { path: "fixture.txt" } }] };
			nextRequest = JSON.stringify(payload.messages);
			return { content: "Done" };
		},
	});
	await s.cmd("prompt", { message: "Read the fixture through a tool loop" });
	await s.waitFor(() => s.events.some((e) => e.type === "agent_settled"), "tool loop");
	assert.equal(s.captured.length, 16, "the notice must not start another turn");
	assert.match(nextRequest, /Turn 15: check progress/);
});
