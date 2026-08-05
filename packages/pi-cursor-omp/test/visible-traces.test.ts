import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { kCursorExecResolved, kStreamingBlockKind } from "../src/cursor/block-symbols.ts";
import { visibleMessage } from "../src/index.ts";

function message(): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Need project context" },
			{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "file.txt" } },
			{ type: "text", text: "Final answer" },
		],
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

test("keeps replayable Cursor tool calls visible to Pi", () => {
	const assistant = message();
	const block = assistant.content[1];
	Reflect.set(block, kCursorExecResolved, true);
	Reflect.set(block, kStreamingBlockKind, "cursor-exec");

	assert.deepEqual(
		visibleMessage(assistant, new Set(["read"])).content.map((content) => content.type),
		["thinking", "toolCall", "text"],
	);
	assert.deepEqual(
		visibleMessage(assistant, new Set()).content.map((content) => content.type),
		["thinking", "text"],
	);
});
