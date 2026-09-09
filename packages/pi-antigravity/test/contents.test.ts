import assert from "node:assert/strict";
import { test } from "node:test";

import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import {
  convertMessages,
  skipFunctionCallSignatureValidation,
} from "../src/stream/contents.ts";

const MODEL = { id: "gemini-3.7-flash" } as Model<Api>;
const RUNTIME = "gemini-3.7-flash-tiered";

function convert(messages: Message[]) {
  const context = { systemPrompt: "", messages, tools: [] } as unknown as Context;
  return convertMessages(MODEL, context, RUNTIME);
}

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp: 0 };
}

function toolResult(toolName: string, text: string): Message {
  return {
    role: "toolResult",
    toolCallId: `call_${toolName}`,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 0,
  };
}

function assistantToolCall(toolName: string): Message {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id: `call_${toolName}`, name: toolName, arguments: {} }],
    api: "antigravity-api",
    provider: "antigravity",
    model: MODEL.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 0,
  } as Message;
}

// Steering a running turn lands a user message right after a tool result. Merging both
// into one turn makes the backend answer 400 "Requests ending with a model turn are not
// supported", which killed every follow-up prompt in the session.
test("keeps a steering message out of the tool result turn", () => {
  const contents = convert([
    user("list files"),
    assistantToolCall("bash"),
    toolResult("bash", "a.txt"),
    user("try again"),
  ]);

  assert.deepEqual(
    contents.map((c) => [c.role, c.parts.map((p) => Object.keys(p).join("+"))]),
    [
      ["user", ["text"]],
      ["model", ["functionCall"]],
      ["user", ["functionResponse"]],
      ["user", ["text"]],
    ],
  );
});

test("merges parallel tool results into one turn", () => {
  const contents = convert([
    user("look around"),
    assistantToolCall("bash"),
    toolResult("bash", "a.txt"),
    toolResult("read", "content"),
  ]);

  assert.equal(contents.length, 3);
  assert.deepEqual(contents[2]?.parts.map((p) => Object.keys(p).join("+")), [
    "functionResponse",
    "functionResponse",
  ]);
});

test("merges consecutive user text into one turn", () => {
  const contents = convert([user("first"), user("second")]);

  assert.equal(contents.length, 1);
  assert.equal(contents[0]?.parts.length, 2);
});

test("prepends a user turn when history starts with the model", () => {
  const contents = convert([assistantToolCall("bash"), toolResult("bash", "a.txt")]);

  assert.equal(contents[0]?.role, "user");
  assert.equal(contents[1]?.role, "model");
});

test("replaces function call signatures with the backend validation sentinel", () => {
  const contents = convert([
    user("inspect"),
    {
      ...assistantToolCall("read"),
      content: [
        {
          type: "toolCall",
          id: "call_read",
          name: "read",
          arguments: {},
          thoughtSignature: "corrupted-signature",
        },
      ],
    } as Message,
  ]);

  skipFunctionCallSignatureValidation(contents);

  const part = contents[1]?.parts[0];
  assert.ok(part && "thoughtSignature" in part);
  assert.equal(part.thoughtSignature, "skip_thought_signature_validator");
});
