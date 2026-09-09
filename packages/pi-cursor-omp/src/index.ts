import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Api,
	type Context,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { kCursorExecResolved, kStreamingBlockKind } from "./cursor/block-symbols.js";
import { CURSOR_API_URL } from "./cursor/endpoint.js";
import type { Context as CursorContext, CursorModelIds, CursorThinkingLevel, Model as CursorModel } from "./cursor/types.js";
import { fitCursorHistory } from "./history-budget.js";
import { isObject, stringValue } from "./json.js";
import { loginCursor, refreshCursorToken } from "./oauth.js";
import {
	discardResolvedToolResults,
	installResolvedToolReplay,
	recordResolvedToolResult,
	takeResolvedToolError,
} from "./resolved-tool-traces.js";

// The protobuf client (agent_pb.ts, ~20k lines) and the provider cost ~1.2s to
// parse, so they load on first use instead of at startup.
const loadCatalog = () => import("./catalog.js");

const fallbackModels: ProviderModelConfig[] = [
	{
		id: "gpt-5.6-sol-medium",
		name: "GPT-5.6 Sol Medium",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	},
];

type CursorProviderModelConfig = ProviderModelConfig & {
	cursorModelIds?: CursorModelIds;
};

function storedModel(model: CursorProviderModelConfig): CursorModel<"cursor-agent"> {
	const { api: _api, baseUrl: _baseUrl, compat: _compat, headers: _headers, ...fields } = model;
	return {
		...fields,
		api: "cursor-agent",
		provider: "cursor",
		baseUrl: CURSOR_API_URL,
	};
}

function modelConfig(model: Model<Api>): CursorProviderModelConfig {
	const cursorModel = model as CursorModel<Api>;
	return {
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		thinkingLevelMap: model.thinkingLevelMap,
		input: model.input,
		cost: model.cost,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		...(cursorModel.cursorModelIds ? { cursorModelIds: cursorModel.cursorModelIds } : {}),
	};
}

const THINKING_LEVEL_ORDER: Exclude<CursorThinkingLevel, "off">[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

function requestModelId(model: Model<Api>, reasoning?: string): string | undefined {
	const cursorModel = model as CursorModel<Api>;
	if (!cursorModel.cursorModelIds) return cursorModel.requestModelId;
	if (reasoning && reasoning !== "off") {
		const exact = cursorModel.cursorModelIds.efforts[reasoning as Exclude<CursorThinkingLevel, "off">];
		if (exact) return exact;
		const requestedIndex = THINKING_LEVEL_ORDER.indexOf(reasoning as Exclude<CursorThinkingLevel, "off">);
		for (let distance = 1; distance < THINKING_LEVEL_ORDER.length; distance++) {
			const lower = THINKING_LEVEL_ORDER[requestedIndex - distance];
			if (lower && cursorModel.cursorModelIds.efforts[lower]) return cursorModel.cursorModelIds.efforts[lower];
			const higher = THINKING_LEVEL_ORDER[requestedIndex + distance];
			if (higher && cursorModel.cursorModelIds.efforts[higher]) return cursorModel.cursorModelIds.efforts[higher];
		}
	}
	return cursorModel.cursorModelIds.default;
}

const CURSOR_CONTEXT_RESERVE_TOKENS = 16_384;

function cursorContext(model: Model<Api>, context: Context): CursorContext {
	const cursorContext: CursorContext = {
		...context,
		systemPrompt: context.systemPrompt ? [context.systemPrompt] : undefined,
		messages: context.messages,
	};
	return fitCursorHistory(cursorContext, Math.max(1, model.contextWindow - CURSOR_CONTEXT_RESERVE_TOKENS));
}

function hiddenBlock(block: object, executableNames: ReadonlySet<string>): boolean {
	const kind = Reflect.get(block, kStreamingBlockKind);
	if (kind === "todo" || kind === "connect-scm") return true;
	if (Reflect.get(block, kCursorExecResolved) !== true && kind !== "cursor-exec") return false;
	const name = Reflect.get(block, "name");
	return typeof name !== "string" || !executableNames.has(name);
}

export function visibleMessage(message: AssistantMessage, executableNames: ReadonlySet<string>): AssistantMessage {
	return { ...message, content: message.content.filter((block) => !hiddenBlock(block, executableNames)) };
}

function visibleIndex(message: AssistantMessage, sourceIndex: number, executableNames: ReadonlySet<string>): number {
	let index = 0;
	for (let current = 0; current < sourceIndex; current++) {
		const block = message.content[current];
		if (block && !hiddenBlock(block, executableNames)) index++;
	}
	return index;
}

function visibleEvent(
	event: AssistantMessageEvent,
	executableNames: ReadonlySet<string>,
): AssistantMessageEvent | undefined {
	if (event.type === "start") return { ...event, partial: visibleMessage(event.partial, executableNames) };
	if (event.type === "done") return { ...event, message: visibleMessage(event.message, executableNames) };
	if (event.type === "error") return { ...event, error: visibleMessage(event.error, executableNames) };
	const block = event.partial.content[event.contentIndex];
	if (block && hiddenBlock(block, executableNames) && event.type.startsWith("toolcall_")) return undefined;
	const contentIndex = visibleIndex(event.partial, event.contentIndex, executableNames);
	const partial = visibleMessage(event.partial, executableNames);
	switch (event.type) {
		case "text_start": return { ...event, contentIndex, partial };
		case "text_delta": return { ...event, contentIndex, partial };
		case "text_end": return { ...event, contentIndex, partial };
		case "thinking_start": return { ...event, contentIndex, partial };
		case "thinking_delta": return { ...event, contentIndex, partial };
		case "thinking_end": return { ...event, contentIndex, partial };
		case "toolcall_start": return { ...event, contentIndex, partial };
		case "toolcall_delta": return { ...event, contentIndex, partial };
		case "toolcall_end": return { ...event, contentIndex, partial };
	}
}

function streamNative(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const output = createAssistantMessageEventStream();
	const { compat: _compat, ...modelFields } = model;
	const executableNames = installResolvedToolReplay(context.tools);
	const resolvedToolCallIds = new Set<string>();
	const selectedRequestModelId = requestModelId(model, options?.reasoning);
	void (async () => {
		const [{ streamCursor }, { createCursorExecHandlers }] = await Promise.all([
			import("./cursor/provider.js"),
			import("./tool-bridge.js"),
		]);
		const native = streamCursor(
			{
				...modelFields,
				api: "cursor-agent",
				...(selectedRequestModelId ? { requestModelId: selectedRequestModelId } : {}),
			},
			cursorContext(model, context),
			{
				...options,
				conversationId: options?.sessionId,
				execHandlers: createCursorExecHandlers(process.cwd(), context),
				onToolResult: async (result) => {
					if (!executableNames.has(result.toolName)) return result;
					resolvedToolCallIds.add(result.toolCallId);
					return recordResolvedToolResult(result);
				},
			},
		);
		for await (const event of native) {
			const visible = visibleEvent(event, executableNames);
			if (visible) output.push(visible);
			if (event.type === "error") discardResolvedToolResults(resolvedToolCallIds);
		}
	})().catch((error) => {
		console.error("[cursor] stream failed to start:", error);
		output.end();
	});
	return output;
}

async function storedModels(): Promise<ProviderModelConfig[]> {
	try {
		const store: unknown = JSON.parse(await readFile(join(getAgentDir(), "models-store.json"), "utf8"));
		if (!isObject(store) || !isObject(store.cursor)) return [];
		const models = store.cursor.models;
		if (!Array.isArray(models)) return [];
		return models.map((model) => modelConfig(model as unknown as Model<Api>));
	} catch {
		return [];
	}
}

async function initialModels(): Promise<ProviderModelConfig[]> {
	// Models persisted by refreshModels are good enough to boot with; discovering
	// over the network here would block startup on an HTTP/2 round trip.
	const stored = await storedModels();
	if (stored.length > 0) return stored;
	try {
		const auth: unknown = JSON.parse(await readFile(join(getAgentDir(), "auth.json"), "utf8"));
		if (!isObject(auth) || !isObject(auth.cursor)) return fallbackModels;
		const accessToken = stringValue(auth.cursor, "access");
		if (!accessToken) return fallbackModels;
		return await (await loadCatalog()).discoverCursorModels(accessToken);
	} catch {
		return fallbackModels;
	}
}

export default async function register(pi: ExtensionAPI): Promise<void> {
	pi.on("tool_result", (event) => {
		const isError = takeResolvedToolError(event.toolCallId);
		return isError === undefined ? undefined : { isError };
	});
	const models = await initialModels();
	pi.registerProvider("cursor", {
		name: "Cursor",
		baseUrl: CURSOR_API_URL,
		api: "cursor-agent",
		models,
		streamSimple: streamNative,
		refreshModels: async (context) => {
			const { consolidateCursorModels, discoverCursorModels } = await loadCatalog();
			const cached = context.stored;
			const cachedModels = consolidateCursorModels(cached?.models.map(modelConfig) ?? []);
			if (!context.allowNetwork || context.credential?.type !== "oauth") {
				return cachedModels.length > 0 ? cachedModels : fallbackModels;
			}
			const models = await discoverCursorModels(context.credential.access, context.signal);
			if (!context.signal.aborted) {
				await context.publish({
					persist: { models: models.map(storedModel), checkedAt: Date.now() },
				});
			}
			return models;
		},
		oauth: {
			name: "Cursor",
			login: loginCursor,
			refreshToken: refreshCursorToken,
			getApiKey: (credentials) => credentials.access,
		},
	});
}
