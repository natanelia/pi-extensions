import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWriteTool } from "@earendil-works/pi-coding-agent";
import { createCursorExecHandlers } from "../src/tool-bridge.ts";

test("executes a Cursor MCP write inline because the server waits for its result", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-cursor-bridge-"));
	try {
		const write = createWriteTool(cwd);
		const handlers = createCursorExecHandlers(cwd, {
			messages: [],
			tools: [{ name: write.name, description: write.description, parameters: write.parameters }],
		});
		assert.ok(handlers.mcp);
		const result = await handlers.mcp({
			name: "write",
			providerIdentifier: "pi-agent",
			toolName: "write",
			toolCallId: "write-1",
			args: { path: "result.txt", content: "bridge works\n" },
			rawArgs: {},
		});
		assert.ok("role" in result);
		assert.equal(result.isError, false);
		assert.equal(await readFile(join(cwd, "result.txt"), "utf8"), "bridge works\n");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
