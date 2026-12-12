import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import output, { reduceText } from "../src/index.ts";

const log = "PASS test 你好 🙂\n".repeat(450);
const fixture = log + "\x1b[31mFAIL suite\x1b[0m\nexpected 12, got 13\n" + log;

test("keeps failures, causes and counters and saves the exact original once", () => {
	const value = fixture + "actual: 13\nsource.c:8:9\n" + log + "Tests: 1 failed\n";
	const saved: string[] = [];
	const result = reduceText(value, 4000, text => { saved.push(text); return "/private/output"; });
	assert.ok(result && result.length <= 4000 && result.isWellFormed());
	for (const evidence of ["FAIL suite", "expected 12", "1-450:", "actual: 13", "source.c:8:9", "Tests: 1 failed", "🙂", "/private/output"]) assert.ok(result.includes(evidence));
	assert.ok(!result.includes("\x1b"));
	assert.equal(reduceText(result, 1000), undefined);
	assert.deepEqual(saved, [value]);
});

test("does not create copies of sensitive, malformed, structured or unfit output", () => {
	for (const value of ["small", log + "\ud800", log + "\0", log + "API_KEY=fixture", log + "Authorization: Bearer fixture", JSON.stringify({log}), "a,b,c\n".repeat(900), "error: important\n".repeat(500)]) {
		assert.equal(reduceText(value, 4000, () => assert.fail("should not spill")), undefined);
	}
	assert.equal(reduceText(log, 4000, () => undefined), undefined);
});

test("tool hooks leave nested data, pipes, ranges, failures and raw requests intact", () => {
	const hooks: Record<string, (event: unknown) => unknown> = {};
	output({ on(name: string, fn: (event: unknown) => unknown) { hooks[name] = fn; } } as never);
	const base = { toolName: "bash", input: { command: "make" }, content: [{ type: "text", text: fixture }] };
	for (const override of [
		{ parentToolCallId: "outer" }, { isError: true }, { input: { command: "make | cat" } },
		{ input: { command: "make # pi-raw" } }, { toolName: "read", input: { offset: 4 } },
		{ toolName: "codemode", input: { code: "// pi-raw" } },
		{ toolName: "codemode", input: { code: 'return tools.read({"limit": 3})' } },
		{ toolName: "codemode", input: { code: '// @options: {"max_output_tokens": 3000}' } },
	]) assert.equal(hooks.tool_result({ ...base, ...override }), undefined);
	hooks.before_agent_start({ prompt: "Return the exact output" });
	assert.equal(hooks.tool_result(base), undefined);
	assert.equal(base.input.command, "make");
});

test("never samples unique locations, diffs, protocols or shortened results", () => {
	for (const value of [log + "[Full output: /tmp/x]", log + "diff --git a/a b/b", log + "==> text 2/2 <==",
		log + '{"result":1}', log + "TAP version 13", log + "Cookie: fixture", log + "Bearer fixture",
		Array.from({ length: 500 }, (_, i) => "file.ts:" + i + ":text").join("\n"),
		Array.from({ length: 500 }, (_, i) => "PASS suite " + i).join("\n")]) {
		assert.equal(reduceText(value, 4000, () => assert.fail("unexpected copy")), undefined);
	}
});

test("only marked final logs can spill; storage is private and fails open", t => {
	if (!process.getuid) return t.skip();
	const root = mkdtempSync(join(tmpdir(), "pi-output-test-"));
	const env = { TMPDIR: process.env.TMPDIR, PI_OUTPUT_RAW: process.env.PI_OUTPUT_RAW };
	t.after(() => {
		if (env.TMPDIR === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = env.TMPDIR;
		if (env.PI_OUTPUT_RAW !== undefined) process.env.PI_OUTPUT_RAW = env.PI_OUTPUT_RAW;
		else delete process.env.PI_OUTPUT_RAW;
		rmSync(root, { recursive: true, force: true });
	});
	process.env.TMPDIR = root;
	delete process.env.PI_OUTPUT_RAW;
	const hooks: Record<string, (event: unknown, ctx: unknown) => { content: { text: string }[]; structuredContent: unknown } | undefined> = {};
	output({ on(name: string, fn: typeof hooks[string]) { hooks[name] = fn; } } as never);
	const data = { output: fixture, exit_code: 0, truncated: false, wall_time_seconds: 1 };
	const base = { toolName: "bash", input: { command: "make # pi-summary" }, structuredContent: data, content: [{ type: "text", text: fixture }] };
	const run = (patch = {}, cwd = root) => hooks.tool_result({ ...base, ...patch }, { cwd });
	for (const patch of [{ toolName: "custom" }, { toolName: "read" }, { isError: true }, { parentToolCallId: "nested" },
		{ input: { command: "make" } }, { input: { ...base.input, limit: 6 } }, { structuredContent: { ...data, extra: 1 } },
		{ structuredContent: { ...data, truncated: true } }, { details: { truncation: { truncated: true } } }, { content: [...base.content, { type: "image" }] }]) assert.equal(run(patch), undefined);
	const result = run();
	assert.equal(result?.structuredContent, data);
	const path = (value: ReturnType<typeof run>) => /original: (.*?);/.exec(value!.content[0].text)![1];
	const file = path(result);
	assert.equal(readFileSync(file, "utf8"), fixture);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
	assert.notEqual(dirname(file), dirname(path(run({}, join(root, "other tree")))));
	utimesSync(file, 1, 1);
	const current = path(run());
	assert.throws(() => readFileSync(file), { code: "ENOENT" });
	process.env.PI_OUTPUT_RAW = "1";
	assert.equal(run(), undefined);
	delete process.env.PI_OUTPUT_RAW;
	chmodSync(dirname(file), 0o755);
	assert.equal(run(), undefined);
	process.env.TMPDIR = current + "/missing";
	assert.equal(run(), undefined);
});

test("codemode must report one successful Bash call and one plain output", () => {
	const hooks: Record<string, (e: unknown, ctx: unknown) => unknown> = {};
	output({ on(name: string, fn: typeof hooks[string]) { hooks[name] = fn; } } as never);
	const bash = { name: "bash", status: "ok" };
	const header = { type: "text", text: "Script completed\nWall time 1 seconds\nOutput:\n" };
	const base = { toolName: "codemode", input: { code: "// pi-summary\nreturn value" }, details: { calls: [bash] },
		content: [header, { type: "text", text: fixture }] };
	let accessed = false;
	for (const patch of [{ input: { code: "// pi-summary\n// @options: {\"max_output_tokens\": 5000}" } }, { details: { calls: [bash, bash] } }, { details: { calls: [{ ...bash, name: "read" }] } },
		{ details: { calls: [{ ...bash, status: "error" }] } }, { details: { calls: [bash], fullOutputPath: "/tmp/original" } }, { structuredContent: {} }, { content: [...base.content, header] },
		{ content: [header, { type: "text", text: fixture + "==> text 2/2 <==" }] }]) {
		assert.equal(hooks.tool_result({ ...base, ...patch }, { get cwd() { accessed = true; return ""; } }), undefined);
	}
	assert.equal(accessed, false);
});
