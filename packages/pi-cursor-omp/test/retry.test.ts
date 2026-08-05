import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import { cursorConnectErrorMessage, cursorIncompleteStreamErrorMessage } from "../src/retry.ts";

function failedMessage(errorMessage: string, content: AssistantMessage["content"] = []): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "cursor",
		model: "cursor-grok-4.5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: 0,
	};
}

test("classifies an empty incomplete Cursor turn as retryable by Pi", () => {
	const message = failedMessage(cursorIncompleteStreamErrorMessage(false));
	assert.equal(isRetryableAssistantError(message), true);
});

test("classifies Cursor unavailable envelopes as retryable by Pi", () => {
	const message = failedMessage(cursorConnectErrorMessage("unavailable", "Error"));
	assert.equal(isRetryableAssistantError(message), true);
});

test("does not retry Cursor unavailable envelopes after output was emitted", () => {
	const errorMessage = cursorConnectErrorMessage("unavailable", "Error", true);
	const message = failedMessage(errorMessage, [{ type: "text", text: "partial" }]);
	assert.equal(isRetryableAssistantError(message), false);
});

test("does not retry an incomplete Cursor turn after output was emitted", () => {
	const errorMessage = cursorIncompleteStreamErrorMessage(true);
	const message = failedMessage(errorMessage, [{ type: "text", text: "partial" }]);
	assert.equal(isRetryableAssistantError(message), false);
});
