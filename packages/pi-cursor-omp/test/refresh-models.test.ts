import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Api, Model, ModelsPublication, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

// Why: `register()` seeds its initial catalog from `auth.json` under the agent
// dir. Pointing that at an empty temp dir keeps the test offline and hermetic.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-cursor-omp-"));

const { default: register } = await import("../src/index.ts");

type RefreshModels = (context: RefreshModelsContext) => Promise<ProviderModelConfig[]>;

function storedModel(id: string, name: string): Model<Api> {
	return {
		id,
		name,
		api: "cursor-agent",
		provider: "cursor",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	} as Model<Api>;
}

async function captureRefreshModels(): Promise<RefreshModels> {
	let captured: RefreshModels | undefined;
	const pi = {
		on: () => {},
		registerProvider: (_id: string, config: { refreshModels?: RefreshModels }) => {
			captured = config.refreshModels;
		},
	};

	await register(pi as never);
	assert.ok(captured, "expected the Cursor provider to register refreshModels");
	return captured;
}

function refreshContext(overrides: Partial<RefreshModelsContext> = {}): {
	context: RefreshModelsContext;
	publications: ModelsPublication[];
} {
	const publications: ModelsPublication[] = [];
	const context = {
		allowNetwork: false,
		signal: new AbortController().signal,
		publish: async (publication: ModelsPublication) => {
			publications.push(publication);
			return true;
		},
		...overrides,
	} as RefreshModelsContext;
	return { context, publications };
}

test("restores the cached catalog from context.stored when offline", async () => {
	const refreshModels = await captureRefreshModels();
	const { context, publications } = refreshContext({
		stored: {
			models: [
				storedModel("gpt-5.6-luna-medium", "GPT-5.6 Luna Medium"),
				storedModel("gpt-5.6-luna-xhigh", "GPT-5.6 Luna Xhigh"),
			],
			checkedAt: 1,
		},
	});

	const models = await refreshModels(context);

	assert.deepEqual(models.map(({ id }) => id), ["gpt-5.6-luna"]);
	assert.equal(publications.length, 0, "offline refresh must not persist");
});

test("falls back to the built-in catalog when nothing is stored", async () => {
	const refreshModels = await captureRefreshModels();
	const { context, publications } = refreshContext();

	const models = await refreshModels(context);

	assert.ok(models.length > 0, "expected fallback models");
	assert.equal(publications.length, 0, "offline refresh must not persist");
});

test("keeps the cached catalog when the credential is not OAuth", async () => {
	const refreshModels = await captureRefreshModels();
	const { context, publications } = refreshContext({
		allowNetwork: true,
		credential: { type: "api_key", key: "sk-test" } as RefreshModelsContext["credential"],
		stored: {
			models: [storedModel("claude-sonnet", "Claude Sonnet")],
			checkedAt: 2,
		},
	});

	const models = await refreshModels(context);

	assert.deepEqual(models.map(({ id }) => id), ["claude-sonnet"]);
	assert.equal(publications.length, 0, "a non-OAuth credential must not trigger a fetch or persist");
});
