import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const extension = fileURLToPath(new URL("../src/index.ts", import.meta.url));

async function session(t: import("node:test").TestContext, options: { tool?: boolean; failSummary?: boolean; length?: boolean; terminate?: boolean; tokens?: number; keepHighTokensOnAnswer?: boolean; modelCost?: Record<string, unknown>; readbackAfterHandoff?: boolean; compactAtConfig?: Record<string, unknown> } = {}) {
	const dir = await mkdtemp(join(tmpdir(), "pi-compact-at-"));
	const requests: string[] = [];
	const requestBodies: Array<Record<string, unknown>> = [];
	let failSummary = options.failSummary ?? false;
	let normalRequests = 0;
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const part of req) body += part;
		const payload = JSON.parse(body);
		const summary = !payload.tools?.length;
		const warmup = !summary && JSON.stringify(payload.messages.at(-1)?.content).includes("fixture warmup");
		const tool = !summary && !warmup && options.tool && normalRequests === 0;
		if (!warmup) {
			requests.push(summary ? "summary" : tool ? "tool" : "answer");
			requestBodies.push(payload);
		}
		if (summary && failSummary) {
			failSummary = false;
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Summary fixture failure", type: "invalid_request_error" } }));
			return;
		}
		if (!summary && !warmup) normalRequests++;
		const callReadback = !summary && !warmup && options.readbackAfterHandoff && normalRequests === 2;
		const delta = tool
			? { role: "assistant", tool_calls: [{ index: 0, id: "read-fixture", type: "function", function: { name: "read", arguments: JSON.stringify({ path: join(dir, "tool.txt") }) } }] }
			: callReadback
				? { role: "assistant", tool_calls: [{ index: 0, id: "readback-fixture", type: "function", function: { name: "read_previous_session", arguments: JSON.stringify({ action: "search", query: "Keep this task detail." }) } }] }
				: { role: "assistant", content: summary ? "The earlier work is complete. Continue the current task." : "Task complete." };
		const tokens = summary || warmup || (((options.tool && !options.keepHighTokensOnAnswer) || options.length) && normalRequests > 1) ? 1000 : (options.tokens ?? 210000);
		res.writeHead(200, { "content-type": "text/event-stream" });
		const chunk = (choices: object[], usage?: object) => res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "fixture", choices, usage })}\n\n`);
		chunk([{ index: 0, delta, finish_reason: null }]);
		chunk([{ index: 0, delta: {}, finish_reason: tool || callReadback ? "tool_calls" : options.length && !summary && !warmup && normalRequests === 1 ? "length" : "stop" }]);
		chunk([], { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 });
		res.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
		baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "fixture",
		models: [{ id: "fixture", contextWindow: 1000000, maxTokens: 4096, ...(options.modelCost ? { cost: options.modelCost } : {}) }],
	} } }));
	await writeFile(join(dir, "settings.json"), JSON.stringify({ retry: { enabled: false }, cacheWarming: "off" }));
	if (options.compactAtConfig) {
		await writeFile(join(dir, "compact-at.json"), JSON.stringify(options.compactAtConfig));
	}
	await writeFile(join(dir, "tool.txt"), "The tool ran.");
	await writeFile(join(dir, "reload.ts"), `export default function(pi) {
		if (${options.terminate ?? false}) pi.on("tool_call", () => ({ block: true, reason: "Task complete", terminate: true }));
		pi.registerCommand("fixture-reload", { description: "Reload the test runtime", handler: async (_args, ctx) => { await ctx.reload(); } });
	}`);
	const child = spawn(process.env.PI_BOLT_TEST_BIN ?? "pi-bolt", [
		"--offline", "--mode", "rpc", "--no-extensions", "--no-skills", "--no-prompt-templates",
		"-e", extension, "-e", join(dir, "reload.ts"), "--model", "fixture/fixture", "--tools", options.readbackAfterHandoff ? "read,read_previous_session" : "read",
		"--session", join(dir, "session.jsonl"),
	], { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_TELEMETRY: "0" }, stdio: ["pipe", "pipe", "pipe"] });
	const events: Record<string, unknown>[] = [];
	let stderr = "";
	child.stderr.on("data", (part) => { stderr += part; });
	createInterface({ input: child.stdout }).on("line", (line) => {
		try { events.push(JSON.parse(line)); } catch { /* Ignore startup output. */ }
	});
	t.after(async () => {
		child.kill("SIGTERM");
		const killTimer = globalThis.setTimeout(() => child.kill("SIGKILL"), 2000);
		await once(child, "close");
		globalThis.clearTimeout(killTimer);
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	});
	const waitFor = async (predicate: () => boolean, message: string) => {
		for (let i = 0; i < 200; i++) {
			if (predicate()) return;
			assert.equal(child.exitCode, null, stderr);
			await setTimeout(25);
		}
		assert.fail(`${message}; requests=${JSON.stringify(requests)}; stderr=${stderr}`);
	};
	let commandId = 0;
	const command = async (type: string, args: Record<string, unknown> = {}) => {
		const id = String(++commandId);
		child.stdin.write(`${JSON.stringify({ id, type, ...args })}\n`);
		await waitFor(() => events.some((event) => event.type === "response" && event.id === id), `No response to ${type}`);
		const response = events.find((event) => event.type === "response" && event.id === id);
		assert.equal(response?.success, true, JSON.stringify(response));
	};
	await command("get_state");
	await command("prompt", { message: "fixture warmup" });
	await waitFor(() => events.some((event) => event.type === "agent_settled"), "Warmup did not settle");
	events.length = 0;
	return {
		dir, requests, requestBodies, events, command, waitFor,
		prompt: () => command("prompt", { message: "Earlier context: " + "Keep this task detail. ".repeat(15000) }),
		compactions: async () => (await readFile(join(dir, "session.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.type === "compaction"),
	};
}

test("compacts between tool turns and continues from the saved summary", { timeout: 20000 }, async (t) => {
	const s = await session(t, { tool: true });
	await s.prompt();
	await s.waitFor(() => s.requests.length >= 3, "The task did not continue");
	await s.waitFor(() => s.events.filter((event) => event.type === "agent_settled").length >= 2, "The resumed task did not settle");
	assert.deepEqual(s.requests, ["tool", "summary", "answer"]);
	assert.equal((await s.compactions()).length, 1);
});

test("compacts a completed task without starting another answer", { timeout: 20000 }, async (t) => {
	const s = await session(t);
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "compaction_end"), "No final compaction");
	await setTimeout(150);
	assert.deepEqual(s.requests, ["answer", "summary"]);
	assert.equal((await s.compactions()).length, 1);
});

test("retries a failed compaction even when usage stays above the threshold", { timeout: 20000 }, async (t) => {
	const s = await session(t, { failSummary: true });
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "compaction_end"), "No failed compaction");
	await s.prompt();
	await s.waitFor(() => s.events.filter((event) => event.type === "compaction_end").length >= 2, "Compaction was not retried");
	assert.deepEqual(s.requests, ["answer", "summary", "answer", "summary"]);
	assert.equal((await s.compactions()).length, 1);
});

test("enforces turn cooldown after auto-compaction to prevent rapid read/compact loops", { timeout: 20000 }, async (t) => {
	const s = await session(t, {
		tokens: 210000,
		compactAtConfig: {
			thresholdTokens: 200000,
			mode: "handoff",
			autoCleanSlate: false,
			minTurnsBetweenAutoCompactions: 6,
		},
	});
	// First prompt crosses 200k and compacts once
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "compaction_end"), "First compaction did not finish");
	assert.equal((await s.compactions()).length, 1);
	// Immediate follow-up prompt stays within the 6-turn cooldown and must not trigger another compaction
	await s.command("prompt", { message: "Short follow-up right after compaction" });
	await s.waitFor(() => s.events.filter((event) => event.type === "agent_settled").length >= 2, "Follow-up did not settle");
	await setTimeout(150);
	assert.equal((await s.compactions()).length, 1);
});

test("keeps auto-compaction active after a runtime reload", { timeout: 20000 }, async (t) => {
	const s = await session(t);
	await s.command("prompt", { message: "/fixture-reload" });
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "compaction_end"), "Reload disabled compaction");
	assert.deepEqual(s.requests, ["answer", "summary"]);
	assert.equal((await s.compactions()).length, 1);
});


test("preserves native recovery for a truncated response", { timeout: 20000 }, async (t) => {
	const s = await session(t, { length: true });
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "agent_settled") && s.requests.length >= 3, "Native recovery did not finish");
	// Native recovery summarizes both the older history and the split turn prefix.
	assert.deepEqual(s.requests, ["answer", "summary", "summary", "answer"]);
	assert.ok(s.events.some((event) => event.type === "compaction_end" && event.reason === "overflow" && event.willRetry === true));
	assert.equal((await s.compactions()).length, 1);
});

test("does not restart a terminating tool batch", { timeout: 20000 }, async (t) => {
	const s = await session(t, { tool: true, terminate: true });
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "compaction_end"), "No compaction after terminating tools");
	await setTimeout(150);
	assert.deepEqual(s.requests, ["tool", "summary"]);
	assert.equal((await s.compactions()).length, 1);
});

test("does not compact below the default 200000-token threshold when compact-at.json is absent", { timeout: 20000 }, async (t) => {
	const s = await session(t, { tokens: 150000 });
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "agent_settled"), "Prompt did not settle");
	await setTimeout(150);
	assert.deepEqual(s.requests, ["answer"]);
	assert.equal((await s.compactions()).length, 0);
});

test("automatic compaction archives epoch for readback while keeping recent turns intact (no clean-slate wipe mid-task)", { timeout: 20000 }, async (t) => {
	const s = await session(t, { tool: true });
	await s.prompt();
	await s.waitFor(() => s.events.filter((event) => event.type === "agent_settled").length >= 2, "Resumed task did not settle");
	const compactions = await s.compactions();
	assert.equal(compactions.length, 1);
	const comp = compactions[0] as { firstKeptEntryId: string };
	const allLines = (await readFile(join(s.dir, "session.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const boundary = allLines.find((e: { type?: string; customType?: string }) => e.type === "custom" && e.customType === "auto-handoff-epoch");
	assert.ok(boundary, "auto-handoff-epoch archive entry should be recorded");
	assert.notEqual(comp.firstKeptEntryId, boundary.id, "Auto-compaction should preserve Pi keepRecentTokens cut point instead of dropping 100% of recent turns");
	const archivePath = boundary?.data?.archivePath as string;
	assert.ok(archivePath && archivePath.endsWith("epoch-001.json"));
	const archived = JSON.parse(await readFile(archivePath, "utf8")) as { meta: { epoch: number; turnCount: number }; turns: Array<{ text: string }> };
	assert.equal(archived.meta.epoch, 1);
	assert.ok(archived.turns.some((turn) => turn.text.includes("Keep this task detail.")));
	const lastAnswerMessages = s.requestBodies.at(-1)?.messages as Array<{ role: string; content: unknown }> | undefined;
	assert.ok(lastAnswerMessages && lastAnswerMessages.length > 0);
	const serializedNext = JSON.stringify(lastAnswerMessages);
	assert.ok(serializedNext.includes("read_previous_session"), "Post-compaction context should receive readback pointer");
	assert.ok(serializedNext.includes("The tool ran."), "Recent tool result should remain in context on automatic compaction");
});

test("respects per-model modelThresholds override to avoid premature compaction on large-context models", { timeout: 20000 }, async (t) => {
	const s = await session(t, {
		tokens: 210000,
		compactAtConfig: {
			thresholdTokens: 160000,
			modelThresholds: { "fixture/": 500000 },
			mode: "handoff",
			autoCleanSlate: false,
		},
	});
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "agent_settled"), "Prompt did not settle");
	await setTimeout(150);
	assert.deepEqual(s.requests, ["answer"]);
	assert.equal((await s.compactions()).length, 0);
});

test("fresh post-handoff agent reads back the previous agent epoch via read_previous_session tool and /handoff works on demand", { timeout: 25000 }, async (t) => {
	const s = await session(t, { tool: true, readbackAfterHandoff: true });
	await s.prompt();
	await s.waitFor(() => s.events.filter((event) => event.type === "agent_settled").length >= 2, "Resumed task with readback did not settle");
	const readbackResultEvent = s.events.find((event) => event.type === "tool_execution_end" && event.toolName === "read_previous_session") as { result?: { content?: Array<{ text?: string }> }; isError?: boolean } | undefined;
	assert.ok(readbackResultEvent, "read_previous_session tool should have executed");
	assert.equal(readbackResultEvent?.isError, false);
	const toolText = readbackResultEvent?.result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
	assert.ok(toolText.includes("epoch #1"), "readback should cite epoch #1");
	assert.ok(toolText.includes("Keep this task detail."), "readback should return prior epoch content");

	// Add substantive work in Epoch #2, then trigger manual /handoff in the same Pi session -> creates epoch #2 archive
	await s.command("prompt", { message: "Epoch 2 context: " + "Second phase work detail. ".repeat(15000) });
	await s.waitFor(() => s.events.filter((event) => event.type === "agent_settled").length >= 3, "Epoch 2 prompt did not settle");
	await s.command("prompt", { message: "/handoff focus on final verification" });
	await s.waitFor(() => s.events.filter((event) => event.type === "compaction_end").length >= 2, "Manual /handoff did not finish");
	const compactions = await s.compactions();
	assert.equal(compactions.length, 2);
	const allLines = (await readFile(join(s.dir, "session.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const boundaries = allLines.filter((e: { type?: string; customType?: string }) => e.type === "custom" && e.customType === "auto-handoff-epoch");
	assert.equal(boundaries.length, 2);
	assert.equal(boundaries[1].data.epoch, 2);
	assert.ok(boundaries[1].data.archivePath.endsWith("epoch-002.json"));
	// Manual /handoff still performs a full clean-slate reset pointing firstKeptEntryId at the boundary
	assert.equal((compactions[1] as { firstKeptEntryId: string }).firstKeptEntryId, boundaries[1].id);
});

test("skips mid-task compaction between idle and active thresholds, then compacts cleanly on stop", { timeout: 20000 }, async (t) => {
	const s = await session(t, {
		tool: true,
		tokens: 350_000,
		keepHighTokensOnAnswer: true,
		compactAtConfig: {
			thresholdTokens: 550_000,
			idleThresholdTokens: 300_000,
			respectCostTiers: true,
			mode: "handoff",
			autoCleanSlate: false,
		},
	});
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "compaction_end"), "Idle-boundary compaction did not run after task finished");
	await setTimeout(150);
	// Tool turn ran at 350k (< 550k active), answer completed without mid-task interruption, then idle boundary compacted once.
	assert.deepEqual(s.requests, ["tool", "answer", "summary"]);
	assert.equal((await s.compactions()).length, 1);
});

test("automatically caps compaction below a model cost.tiers price cliff", { timeout: 20000 }, async (t) => {
	const s = await session(t, {
		tokens: 95_000,
		modelCost: {
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite: 0.125,
			tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
		},
		compactAtConfig: {
			thresholdTokens: 550_000,
			idleThresholdTokens: 300_000,
			respectCostTiers: true,
			mode: "handoff",
			autoCleanSlate: false,
		},
	});
	await s.prompt();
	await s.waitFor(() => s.events.some((event) => event.type === "compaction_end"), "Price-cliff compaction did not trigger at 95k");
	assert.deepEqual(s.requests, ["answer", "summary"]);
	assert.equal((await s.compactions()).length, 1);
});

test("delivers archive reminder inside compactionSummary on Turn 1 without emitting mid-run custom_message after toolResult", { timeout: 20000 }, async (t) => {
	const s = await session(t, {
		tool: true,
		tokens: 210_000,
		compactAtConfig: {
			thresholdTokens: 200_000,
			mode: "handoff",
			autoCleanSlate: false,
		},
	});
	await s.prompt();
	await s.waitFor(() => s.events.filter((event) => event.type === "agent_settled").length >= 2, "Post-compaction turn did not settle");
	const allLines = (await readFile(join(s.dir, "session.jsonl"), "utf8"))
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as { type?: string; customType?: string });
	const customHandoffMsgs = allLines.filter((e) => e.type === "custom_message" && e.customType === "auto-handoff-context");
	assert.equal(customHandoffMsgs.length, 0, "auto-compaction must not emit a custom_message that can flush after a toolResult");
	const postCompactionBody = JSON.stringify(s.requestBodies[2] ?? {});
	assert.ok(postCompactionBody.includes("[Archived Epoch #1"), "Turn 1 after compaction should include archived epoch header");
	assert.ok(postCompactionBody.includes("read_previous_session"), "Turn 1 after compaction should mention read_previous_session");
	assert.ok(postCompactionBody.includes("Do not bulk re-read files already listed above"), "Turn 1 after compaction should include anti-re-read guidance");
});
