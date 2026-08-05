import { createHash } from "node:crypto";
import {
	parseJsonWithRepair,
	parseStreamingJson,
	type Tool,
} from "@earendil-works/pi-ai";

export { parseJsonWithRepair, parseStreamingJson };

export const $env = {
	get DEBUG_CURSOR(): string | undefined {
		return process.env.DEBUG_CURSOR;
	},
	get DEBUG_CURSOR_LOG(): string | undefined {
		return process.env.DEBUG_CURSOR_LOG;
	},
};

export function parseStreamingJsonThrottled<T = Record<string, unknown>>(
	partialJson: string | undefined,
	lastParsedLen: number,
	minGrowthBytes = 256,
): { value: T; parsedLen: number } | null {
	const length = partialJson?.length ?? 0;
	if (length === 0 || (lastParsedLen > 0 && length - lastParsedLen < minGrowthBytes)) return null;
	return { value: parseStreamingJson<T>(partialJson), parsedLen: length };
}

const CONTROL_PATTERN = /[\x00-\x08\x0B-\x1F\x7F-\x9F]/g;
const ANSI_PATTERN = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function sanitizeText(text: string): string {
	return text.toWellFormed().replace(ANSI_PATTERN, "").replace(CONTROL_PATTERN, "");
}

export function deterministicUuid(seed: string): `${string}-${string}-${string}-${string}-${string}` {
	const hex = createHash("sha256").update(seed).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function normalizeSystemPrompts(systemPrompt: string | readonly string[] | undefined): string[] {
	if (typeof systemPrompt === "string") return systemPrompt.trim() ? [systemPrompt] : [];
	return systemPrompt?.filter((prompt) => prompt.trim().length > 0) ?? [];
}

export function isKimiK3ModelId(modelId: string): boolean {
	return /(?:^|[/_-])(?:kimi[-_])?k3(?:$|[/_-])/i.test(modelId);
}

function isSchema(value: object): value is Record<string, unknown> {
	return !Array.isArray(value);
}

export function toolWireSchema(tool: Tool): Record<string, unknown> {
	const parameters: object = tool.parameters;
	if (!isSchema(parameters)) return { type: "object", properties: {} };
	return parameters;
}
