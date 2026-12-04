import assert from "node:assert/strict";
import { test } from "node:test";

import {
	hasCrossedCompactionThreshold,
	POST_COMPACTION_TOKEN_SENTINEL,
	resolveModelThresholdTokens,
	resolvePriceCliffCap,
	resolveSmartThresholds,
} from "../src/threshold.ts";

test("treats the first sample over the threshold as a crossing", () => {
	assert.equal(hasCrossedCompactionThreshold(200_001, 200_000, undefined), true);
	assert.equal(hasCrossedCompactionThreshold(200_001, 200_000, null), true);
});

test("does not compact while remaining above the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(220_000, 200_000, 250_000), false);
	assert.equal(hasCrossedCompactionThreshold(220_000, 200_000, 200_001), false);
	assert.equal(
		hasCrossedCompactionThreshold(220_000, 200_000, POST_COMPACTION_TOKEN_SENTINEL),
		false,
	);
});

test("compacts again only after dropping to or below the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(150_000, 200_000, POST_COMPACTION_TOKEN_SENTINEL), false);
	assert.equal(hasCrossedCompactionThreshold(200_001, 200_000, 150_000), true);
	assert.equal(hasCrossedCompactionThreshold(200_001, 200_000, 200_000), true);
});

test("ignores samples that stay at or below the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(200_000, 200_000, undefined), false);
	assert.equal(hasCrossedCompactionThreshold(1, 200_000, undefined), false);
});

test("resolves per-model thresholds with exact match before longest prefix before default", () => {
	const overrides = {
		"antigravity/": 550_000,
		"antigravity/gemini-4-neon": 600_000,
		"amazon-bedrock/": 185_000,
	};
	assert.equal(
		resolveModelThresholdTokens(260_000, overrides, { provider: "antigravity", id: "gemini-4-neon" }),
		600_000,
	);
	assert.equal(
		resolveModelThresholdTokens(260_000, overrides, { provider: "antigravity", id: "gemini-4-carbon" }),
		550_000,
	);
	assert.equal(
		resolveModelThresholdTokens(260_000, overrides, { provider: "amazon-bedrock", id: "global.anthropic.claude-opus-5-5" }),
		185_000,
	);
	assert.equal(
		resolveModelThresholdTokens(260_000, overrides, { provider: "cursor", id: "gemini-4-neon@300k" }),
		260_000,
	);
});

test("detects real price cliffs from model.cost.tiers and ignores flat-priced models", () => {
	// Flat-priced 1M / 300k models have no cliff
	assert.equal(resolvePriceCliffCap({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }), undefined);
	assert.equal(resolvePriceCliffCap({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), undefined);
	// Non-increasing tier is not a cliff
	assert.equal(
		resolvePriceCliffCap({
			input: 2,
			output: 10,
			tiers: [{ inputTokensAbove: 200_000, input: 2, output: 10 }],
		}),
		undefined,
	);
	// Haiku 5.5 5x jump at 100k -> 92k
	assert.equal(
		resolvePriceCliffCap({
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite: 0.125,
			tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
		}),
		92_000,
	);
	// GPT-6.1 / 6.2 2x jump at 272k -> 252k (20k max margin)
	assert.equal(
		resolvePriceCliffCap({
			input: 1,
			output: 5,
			cacheRead: 0.05,
			cacheWrite: 1.25,
			tiers: [{ inputTokensAbove: 272_000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }],
		}),
		252_000,
	);
	// Legacy Claude 4 / Gemini 3.1 200k jump -> 184k
	assert.equal(
		resolvePriceCliffCap({
			input: 3,
			output: 15,
			tiers: [{ inputTokensAbove: 200_000, input: 6, output: 22.5 }],
		}),
		184_000,
	);
});

test("resolves smart active and idle thresholds dynamically across 300k, 1M, and tiered models", () => {
	// Flat 1M model (e.g. Antigravity Gemini 4 Neon or Bedrock Opus 5.5)
	assert.deepEqual(
		resolveSmartThresholds({
			defaultThresholdTokens: 550_000,
			idleThresholdTokens: 300_000,
			respectCostTiers: true,
			model: {
				provider: "amazon-bedrock",
				id: "global.anthropic.claude-opus-5-5",
				contextWindow: 1_000_000,
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			},
		}),
		{ activeTokens: 550_000, idleTokens: 300_000, hasExplicitOverride: false },
	);

	// Flat 300k model (e.g. Cursor Gemini 4 Neon @300k): 88% active backstop, 75% idle
	assert.deepEqual(
		resolveSmartThresholds({
			defaultThresholdTokens: 550_000,
			idleThresholdTokens: 300_000,
			respectCostTiers: true,
			model: {
				provider: "cursor",
				id: "gemini-4-neon@300k",
				contextWindow: 300_000,
				cost: { input: 3.25, output: 15.25, cacheRead: 0.4, cacheWrite: 3.25 },
			},
		}),
		{ activeTokens: 264_000, idleTokens: 225_000, hasExplicitOverride: false },
	);

	// 1M model with real 272k price cliff (Bedrock GPT-6.1 Terra)
	assert.deepEqual(
		resolveSmartThresholds({
			defaultThresholdTokens: 550_000,
			idleThresholdTokens: 300_000,
			respectCostTiers: true,
			model: {
				provider: "amazon-bedrock",
				id: "global.openai.gpt-6.1-terra",
				contextWindow: 1_050_000,
				cost: {
					input: 1,
					output: 5,
					cacheRead: 0.05,
					cacheWrite: 1.25,
					tiers: [{ inputTokensAbove: 272_000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }],
				},
			},
		}),
		{ activeTokens: 252_000, idleTokens: 252_000, priceCliffCap: 252_000, hasExplicitOverride: false },
	);

	// Haiku 5.5 100k price cliff caps both active and idle at 92k
	assert.deepEqual(
		resolveSmartThresholds({
			defaultThresholdTokens: 550_000,
			idleThresholdTokens: 300_000,
			respectCostTiers: true,
			model: {
				provider: "cursor",
				id: "claude-haiku-5-5@300k",
				contextWindow: 300_000,
				cost: {
					input: 0.1,
					output: 0.5,
					cacheRead: 0.01,
					cacheWrite: 0.125,
					tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
				},
			},
		}),
		{ activeTokens: 92_000, idleTokens: 92_000, priceCliffCap: 92_000, hasExplicitOverride: false },
	);

	// Explicit modelThresholds override bypasses priceCliffCap
	assert.deepEqual(
		resolveSmartThresholds({
			defaultThresholdTokens: 550_000,
			idleThresholdTokens: 300_000,
			modelThresholds: { "cursor/claude-haiku-5-5@300k": 150_000 },
			respectCostTiers: true,
			model: {
				provider: "cursor",
				id: "claude-haiku-5-5@300k",
				contextWindow: 300_000,
				cost: {
					input: 0.1,
					output: 0.5,
					tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5 }],
				},
			},
		}),
		{ activeTokens: 150_000, idleTokens: 150_000, hasExplicitOverride: true },
	);
});
