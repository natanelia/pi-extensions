import assert from "node:assert/strict";
import { test } from "node:test";
import { consolidateCursorModels } from "../src/catalog.ts";
import type { CursorModelIds } from "../src/cursor/types.ts";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

function model(id: string, name = id): ProviderModelConfig {
	return {
		id,
		name,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	};
}

test("consolidates Cursor effort variants into one selectable model", () => {
	const models = consolidateCursorModels([
		model("gpt-5.6-luna-medium", "GPT-5.6 Luna Medium"),
		model("gpt-5.6-luna-xhigh", "GPT-5.6 Luna Xhigh"),
		model("claude-sonnet", "Claude Sonnet"),
	]);

	assert.deepEqual(models.map(({ id }) => id), ["claude-sonnet", "gpt-5.6-luna"]);
	const luna = models.find(({ id }) => id === "gpt-5.6-luna") as ProviderModelConfig & { cursorModelIds: CursorModelIds };
	assert.equal(luna.name, "GPT-5.6 Luna");
	assert.equal(luna.reasoning, true);
	assert.deepEqual(luna.cursorModelIds, {
		default: "gpt-5.6-luna-medium",
		efforts: {
			medium: "gpt-5.6-luna-medium",
			xhigh: "gpt-5.6-luna-xhigh",
		},
	});
	assert.equal(luna.thinkingLevelMap?.medium, "medium");
	assert.equal(luna.thinkingLevelMap?.low, null);
});

test("uses Cursor's none and extra-high variants for off and xhigh", () => {
	const models = consolidateCursorModels([
		model("gpt-5.5-none", "GPT-5.5 None"),
		model("gpt-5.5-high", "GPT-5.5 High"),
		model("gpt-5.5-extra-high", "GPT-5.5 Extra High"),
	]);

	const gpt = models.find(({ id }) => id === "gpt-5.5") as ProviderModelConfig & { cursorModelIds: CursorModelIds };
	assert.equal(gpt.cursorModelIds.default, "gpt-5.5-none");
	assert.equal(gpt.cursorModelIds.efforts.xhigh, "gpt-5.5-extra-high");
	assert.equal(gpt.thinkingLevelMap?.off, "off");
	assert.deepEqual(models.map(({ id }) => id), ["gpt-5.5"]);
});

test("does not collapse a lone effort-suffixed model", () => {
	const models = consolidateCursorModels([model("gpt-5.6-luna-xhigh")]);
	assert.deepEqual(models.map(({ id }) => id), ["gpt-5.6-luna-xhigh"]);
});
