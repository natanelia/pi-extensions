import assert from "node:assert/strict";
import { test } from "node:test";

import type { Context, Model } from "@earendil-works/pi-ai";
import {
  ANTIGRAVITY_MODELS,
  getAntigravityRequestModelId,
  getFallbackRuntimeModel,
  getMaxOutputTokens,
} from "../src/models/models.ts";
import { buildGeminiRequestBody } from "../src/stream/stream.ts";
import type { AntigravityApi } from "../src/types/types.ts";

test("registers gemini-3.8-flash in ANTIGRAVITY_MODELS", () => {
  const model = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-3.8-flash");
  assert.ok(model, "gemini-3.8-flash should be in ANTIGRAVITY_MODELS");
  assert.equal(model.name, "Gemini 3.8 Flash (Antigravity)");
  assert.equal(model.reasoning, true);
  assert.equal(model.maxTokens, 65536);
  assert.equal(model.contextWindow, 1048576);
  assert.deepEqual(model.input, ["text", "image"]);
});

test("routes gemini-3.8-flash to gemini-3.8-flash-tiered", () => {
  assert.equal(getAntigravityRequestModelId("gemini-3.8-flash", undefined), "gemini-3.8-flash-tiered");
  assert.equal(getAntigravityRequestModelId("gemini-3.8-flash", "off"), "gemini-3.8-flash-tiered");
  assert.equal(getAntigravityRequestModelId("gemini-3.8-flash", "low"), "gemini-3.8-flash-tiered");
  assert.equal(getAntigravityRequestModelId("gemini-3.8-flash", "medium"), "gemini-3.8-flash-tiered");
  assert.equal(getAntigravityRequestModelId("gemini-3.8-flash", "high"), "gemini-3.8-flash-tiered");
  assert.equal(getAntigravityRequestModelId("gemini-3.8-flash", "xhigh"), "gemini-3.8-flash-tiered");
});

test("resolves fallback runtime model for gemini-3.8-flash", () => {
  assert.equal(
    getFallbackRuntimeModel("gemini-3.8-flash-tiered", "high"),
    "gemini-3.7-flash-tiered",
  );
  assert.equal(
    getFallbackRuntimeModel("gemini-3.8-flash-low"),
    "gemini-3.7-flash-low",
  );
  assert.equal(
    getFallbackRuntimeModel("gemini-3.8-flash-high"),
    "gemini-3.7-flash-high",
  );
  assert.equal(
    getFallbackRuntimeModel("gemini-3.8-flash"),
    "gemini-3.7-flash-tiered",
  );
});

test("returns 65536 max output tokens for gemini-3.8-flash", () => {
  assert.equal(getMaxOutputTokens("gemini-3.8-flash"), 65536);
  assert.equal(getMaxOutputTokens("gemini-3.8-flash", "gemini-3.8-flash-tiered"), 65536);
});

test("sets thinkingConfig in request body for gemini-3.8-flash-tiered", () => {
  const model = { id: "gemini-3.8-flash", maxTokens: 65536 } as Model<AntigravityApi>;
  const context: Context = { systemPrompt: "", messages: [], tools: [] };

  const reqLow = buildGeminiRequestBody(
    model,
    context,
    { reasoning: "low" },
    "gemini-3.8-flash-tiered",
  );
  assert.deepEqual(reqLow.generationConfig?.thinkingConfig, { thinkingLevel: "LOW" });

  const reqMed = buildGeminiRequestBody(
    model,
    context,
    { reasoning: "medium" },
    "gemini-3.8-flash-tiered",
  );
  assert.deepEqual(reqMed.generationConfig?.thinkingConfig, { thinkingLevel: "MEDIUM" });

  const reqHigh = buildGeminiRequestBody(
    model,
    context,
    { reasoning: "high" },
    "gemini-3.8-flash-tiered",
  );
  assert.deepEqual(reqHigh.generationConfig?.thinkingConfig, { thinkingLevel: "HIGH" });
});
