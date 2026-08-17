import http2 from "node:http2";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
	GetUsableModelsRequestSchema,
	GetUsableModelsResponseSchema,
	type ModelDetails,
} from "./cursor/agent_pb.js";
import { CURSOR_API_URL, CURSOR_CLIENT_VERSION } from "./cursor/provider.js";
import type { CursorModelIds } from "./cursor/types.js";

const MODELS_PATH = "/agent.v1.AgentService/GetUsableModels";
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;
const MULTIMODAL_MODEL = /claude|gemini|gpt-|codex/i;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
type CursorEffort = (typeof EFFORT_ORDER)[number];
type CursorVariantEffort = CursorEffort | "none";

function effortVariant(modelId: string): { base: string; effort: CursorVariantEffort } | undefined {
	const match = /^(.*?)[-_](minimal|low|medium|high|xhigh|max|none|extra-high)$/i.exec(modelId);
	if (!match?.[1]) return undefined;
	const suffix = match[2].toLowerCase();
	return { base: match[1], effort: suffix === "extra-high" ? "xhigh" : suffix as CursorVariantEffort };
}

function stripEffortSuffix(name: string): string {
	return name.replace(/(?:[\s_-]+|\()(?:minimal|low|medium|high|xhigh|max|none|extra-high)\)?$/i, "").trim() || name;
}

function nearestEffort(available: ReadonlySet<CursorEffort>, target: CursorEffort): CursorEffort | undefined {
	const targetIndex = EFFORT_ORDER.indexOf(target);
	for (let distance = 0; distance < EFFORT_ORDER.length; distance++) {
		const lower = EFFORT_ORDER[targetIndex - distance];
		if (lower && available.has(lower)) return lower;
		const higher = EFFORT_ORDER[targetIndex + distance];
		if (higher && available.has(higher)) return higher;
	}
	return undefined;
}

function thinkingLevelMap(
	available: ReadonlySet<CursorEffort>,
	hasNone: boolean,
): NonNullable<ProviderModelConfig["thinkingLevelMap"]> {
	return {
		off: hasNone ? "off" : null,
		...Object.fromEntries(EFFORT_ORDER.map((effort) => [effort, available.has(effort) ? effort : null])),
	} as NonNullable<ProviderModelConfig["thinkingLevelMap"]>;
}

function connectBody(payload: Uint8Array): Uint8Array {
	if (payload.length < 5) return payload;
	let offset = 0;
	while (offset + 5 <= payload.length) {
		const flags = payload[offset];
		const length = new DataView(payload.buffer, payload.byteOffset + offset, 5).getUint32(1, false);
		const end = offset + 5 + length;
		if (end > payload.length || (flags & 1) !== 0) break;
		if ((flags & 2) === 0) return payload.subarray(offset + 5, end);
		offset = end;
	}
	return payload;
}

function requestModels(accessToken: string, signal?: AbortSignal): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const client = http2.connect(CURSOR_API_URL);
		const chunks: Buffer[] = [];
		let settled = false;
		const finish = (error?: Error): void => {
			if (settled) return;
			settled = true;
			client.close();
			if (error) reject(error);
			else resolve(new Uint8Array(Buffer.concat(chunks)));
		};
		const request = client.request({
			":method": "POST",
			":path": MODELS_PATH,
			"content-type": "application/proto",
			te: "trailers",
			authorization: `Bearer ${accessToken}`,
			"x-ghost-mode": "true",
			"x-cursor-client-version": CURSOR_CLIENT_VERSION,
			"x-cursor-client-type": "cli",
		});
		const timer = setTimeout(() => {
			client.destroy();
			finish(new Error("Cursor model discovery timed out"));
		}, 10_000);
		const done = (error?: Error): void => {
			clearTimeout(timer);
			finish(error);
		};
		client.on("error", done);
		request.on("error", done);
		request.on("response", (headers) => {
			const status = Number(headers[":status"] ?? 0);
			if (status < 200 || status >= 300) done(new Error(`Cursor model discovery failed with HTTP ${status}`));
		});
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => done());
		signal?.addEventListener("abort", () => {
			client.destroy();
			done(new Error("Cursor model discovery was aborted"));
		}, { once: true });
		const body = toBinary(GetUsableModelsRequestSchema, create(GetUsableModelsRequestSchema, { customModelIds: [] }));
		request.end(body);
	});
}

function displayName(model: ModelDetails): string {
	return [model.displayName, model.displayNameShort, model.displayModelId, ...model.aliases, model.modelId]
		.find((value) => value.trim().length > 0) ?? model.modelId;
}

function normalizeModel(model: ModelDetails): ProviderModelConfig | undefined {
	const id = model.modelId.trim();
	if (!id) return undefined;
	const reasoning = model.thinkingDetails !== undefined;
	const contextWindow = /\b1m\b/i.test(`${id} ${displayName(model)}`) || (model.maxMode && /claude|gemini/i.test(id))
		? 1_000_000
		: DEFAULT_CONTEXT_WINDOW;
	return {
		id,
		name: displayName(model),
		reasoning,
		...(reasoning ? { thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } : {}),
		input: MULTIMODAL_MODEL.test(id) ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: DEFAULT_MAX_TOKENS,
	};
}

/** Collapse Cursor's `model-effort` entries into one model with selectable efforts. */
export function consolidateCursorModels(models: ProviderModelConfig[]): ProviderModelConfig[] {
	const byId = new Map(models.map((model) => [model.id, model]));
	const families = new Map<string, ProviderModelConfig[]>();
	for (const model of models) {
		const variant = effortVariant(model.id);
		if (!variant) continue;
		const family = families.get(variant.base) ?? [];
		family.push(model);
		families.set(variant.base, family);
	}

	const consolidated = new Map<string, ProviderModelConfig>();
	const consumed = new Set<string>();
	for (const [base, variants] of families) {
		const baseModel = byId.get(base);
		const family = baseModel ? [baseModel, ...variants] : variants;
		if (family.length < 2) continue;

		const variantByEffort = new Map<CursorVariantEffort, ProviderModelConfig>();
		for (const model of variants) {
			const variant = effortVariant(model.id);
			if (variant && !variantByEffort.has(variant.effort)) variantByEffort.set(variant.effort, model);
		}
		const available = new Set<CursorEffort>(EFFORT_ORDER.filter((effort) => variantByEffort.has(effort)));
		const noneModel = variantByEffort.get("none");
		const defaultModel = noneModel ?? baseModel ?? variantByEffort.get(nearestEffort(available, "medium") ?? "medium") ?? variants[0];
		if (!defaultModel) continue;

		const efforts: CursorModelIds["efforts"] = {};
		for (const effort of EFFORT_ORDER) {
			const variant = variantByEffort.get(effort);
			if (variant) efforts[effort] = variant.id;
		}
		const mergedInput = [...new Set(family.flatMap((model) => model.input))] as ("text" | "image")[];
		const canonical: ProviderModelConfig & { cursorModelIds: CursorModelIds } = {
			...defaultModel,
			id: base,
			name: stripEffortSuffix(defaultModel.name),
			reasoning: true,
			thinkingLevelMap: thinkingLevelMap(available, noneModel !== undefined),
			input: mergedInput,
			contextWindow: Math.max(...family.map((model) => model.contextWindow)),
			maxTokens: Math.max(...family.map((model) => model.maxTokens)),
			cursorModelIds: {
				default: noneModel?.id ?? baseModel?.id ?? defaultModel.id,
				efforts,
			},
		};
		consolidated.set(canonical.id, canonical);
		for (const model of family) consumed.add(model.id);
	}

	for (const model of models) {
		if (!consumed.has(model.id)) consolidated.set(model.id, model);
	}
	return [...consolidated.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export async function discoverCursorModels(accessToken: string, signal?: AbortSignal): Promise<ProviderModelConfig[]> {
	const payload = await requestModels(accessToken, signal);
	const response = fromBinary(GetUsableModelsResponseSchema, connectBody(payload));
	const models = response.models.map(normalizeModel).filter((model): model is ProviderModelConfig => model !== undefined);
	if (models.length === 0) throw new Error("Cursor returned no usable models");
	return consolidateCursorModels([...new Map(models.map((model) => [model.id, model])).values()]);
}
