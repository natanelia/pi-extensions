import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	hasCrossedCompactionThreshold,
	POST_COMPACTION_TOKEN_SENTINEL,
} from "./threshold.ts";

const DEFAULT_THRESHOLD_TOKENS = 128_000;
const CONFIG_FILE = "compact-at.json";
const CONTINUATION_MESSAGE =
	"Continue the task from the compacted summary. If it is already complete, do not repeat completed actions.";
const LOADED_KEY = Symbol.for("@nat/pi-compact-at.loaded");

interface CompactConfig {
	thresholdTokens: number;
}

function isCompactConfig(value: unknown): value is CompactConfig {
	if (typeof value !== "object" || value === null || !("thresholdTokens" in value)) {
		return false;
	}

	const thresholdTokens = value.thresholdTokens;
	return typeof thresholdTokens === "number" && Number.isSafeInteger(thresholdTokens) && thresholdTokens > 0;
}

function loadThreshold(configPath: string): number {
	if (!existsSync(configPath)) {
		return DEFAULT_THRESHOLD_TOKENS;
	}

	try {
		const value: unknown = JSON.parse(readFileSync(configPath, "utf-8"));
		if (isCompactConfig(value)) {
			return value.thresholdTokens;
		}
		console.error(`Invalid compaction threshold in ${configPath}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`Failed to load compaction threshold from ${configPath}: ${message}`);
	}

	return DEFAULT_THRESHOLD_TOKENS;
}

function saveThreshold(configPath: string, thresholdTokens: number): number {
	mkdirSync(getAgentDir(), { recursive: true });
	const config: CompactConfig = { thresholdTokens };
	writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
	return thresholdTokens;
}

function markLoaded(): boolean {
	const globals = globalThis as Record<symbol, unknown>;
	if (globals[LOADED_KEY]) {
		return false;
	}
	globals[LOADED_KEY] = true;
	return true;
}

export default function (pi: ExtensionAPI) {
	if (!markLoaded()) {
		return;
	}

	const configPath = join(getAgentDir(), CONFIG_FILE);
	let thresholdTokens = loadThreshold(configPath);
	let previousTokens: number | null | undefined;
	let compactionRequested = false;
	let continuationUsed = false;

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error") => {
		if (ctx.hasUI) {
			ctx.ui.notify(message, level);
		}
	};

	const triggerCompaction = (ctx: ExtensionContext) => {
		compactionRequested = true;
		ctx.compact({
			onError: (error) => {
				compactionRequested = false;
				console.error(`Compaction failed: ${error.message}`);
			},
		});
	};

	pi.on("before_agent_start", (event) => {
		if (event.prompt !== CONTINUATION_MESSAGE) {
			continuationUsed = false;
		}
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!ctx.sessionManager.getSessionFile()) {
			return;
		}

		const usage = ctx.getContextUsage();
		const currentTokens = usage?.tokens ?? null;
		if (currentTokens === null) {
			return;
		}

		const crossedThreshold = hasCrossedCompactionThreshold(
			currentTokens,
			thresholdTokens,
			previousTokens,
		);
		previousTokens = currentTokens;
		if (!crossedThreshold || compactionRequested) {
			return;
		}

		triggerCompaction(ctx);
	});

	pi.on("session_compact", (event, ctx) => {
		if (event.reason !== "manual" || !compactionRequested) {
			return;
		}

		compactionRequested = false;
		// Stay above the threshold until the next observed usage sample so a
		// still-large post-compact session does not immediately compact again.
		previousTokens = POST_COMPACTION_TOKEN_SENTINEL;
		if (continuationUsed) {
			return;
		}

		continuationUsed = true;
		const continuation = {
			customType: "compact-at-continuation",
			content: [{ type: "text" as const, text: CONTINUATION_MESSAGE }],
			display: false,
		};
		if (ctx.isIdle()) {
			pi.sendMessage(continuation, { triggerTurn: true });
		} else {
			pi.sendMessage(continuation, { deliverAs: "followUp" });
		}
	});

	pi.registerCommand("compact-at", {
		description: "Set or show the automatic compaction threshold in tokens",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (input.length === 0) {
				notify(ctx, `Automatic compaction threshold: ${thresholdTokens.toLocaleString()} tokens`, "info");
				return;
			}

			if (!/^\d+$/.test(input)) {
				notify(ctx, "Usage: /compact-at <positive integer tokens>", "warning");
				return;
			}

			const nextThreshold = Number(input);
			if (!Number.isSafeInteger(nextThreshold) || nextThreshold <= 0) {
				notify(ctx, "Threshold must be a positive safe integer", "warning");
				return;
			}

			try {
				thresholdTokens = saveThreshold(configPath, nextThreshold);
				previousTokens = undefined;
				notify(ctx, `Automatic compaction threshold set to ${nextThreshold.toLocaleString()} tokens`, "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notify(ctx, `Failed to save compaction threshold: ${message}`, "error");
			}
		},
	});
}

export { hasCrossedCompactionThreshold, POST_COMPACTION_TOKEN_SENTINEL } from "./threshold.ts";
