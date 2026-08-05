import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context, Message } from "../src/cursor/types.ts";
import { fitCursorHistory } from "../src/history-budget.ts";

function user(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistant(text: string): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.6-sol",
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

function context(messages: Message[]): Context {
	return { systemPrompt: [], messages };
}

test("keeps the newest complete turns within the Cursor context budget", () => {
	const messages = [
		user("old question"),
		assistant("x".repeat(800)),
		user("recent question"),
		assistant("y".repeat(80)),
		user("active question"),
	];

	const fitted = fitCursorHistory(context(messages), 100);

	assert.deepEqual(fitted.messages, messages.slice(2));
});

test("never starts retained history with an orphaned assistant or tool result", () => {
	const messages = [
		user("old question"),
		assistant("x".repeat(800)),
		{
			role: "toolResult" as const,
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text" as const, text: "result" }],
			isError: false,
			timestamp: Date.now(),
		},
		user("active question"),
	];

	const fitted = fitCursorHistory(context(messages), 50);

	assert.deepEqual(fitted.messages, [messages[3]]);
});
