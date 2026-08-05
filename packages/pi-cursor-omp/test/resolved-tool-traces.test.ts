import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import {
	installResolvedToolReplay,
	recordResolvedToolResult,
	takeResolvedToolError,
} from "../src/resolved-tool-traces.ts";

const parameters = Type.Object({ path: Type.String() });

test("replays a Cursor-resolved tool through Pi without executing it twice", async () => {
	let executions = 0;
	const tool: AgentTool<typeof parameters, { source: string }> = {
		name: "read",
		label: "read",
		description: "Read a file",
		parameters,
		execute: async () => {
			executions++;
			return { content: [{ type: "text", text: "local" }], details: { source: "local" } };
		},
	};
	installResolvedToolReplay([tool]);
	recordResolvedToolResult({
		role: "toolResult",
		toolCallId: "cursor-read-1",
		toolName: "read",
		content: [{ type: "text", text: "cursor" }],
		details: { source: "cursor" },
		isError: true,
		timestamp: Date.now(),
	});

	const replay = await tool.execute("cursor-read-1", { path: "file.txt" });
	assert.equal(executions, 0);
	assert.deepEqual(replay.content, [{ type: "text", text: "cursor" }]);
	assert.deepEqual(replay.details, { source: "cursor" });
	assert.equal(replay.terminate, true);
	assert.equal(takeResolvedToolError("cursor-read-1"), true);

	await tool.execute("ordinary-read", { path: "file.txt" });
	assert.equal(executions, 1);
});
