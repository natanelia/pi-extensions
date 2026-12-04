import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	buildEpochPreview,
	collectFileOpsFromMessages,
	extractEpochTurns,
	formatEpochList,
	getActiveEpochEntries,
	getActiveEpochMessages,
	HANDOFF_CONTEXT_MESSAGE_TYPE,
	HANDOFF_EPOCH_ENTRY_TYPE,
	listSessionArchives,
	readSessionArchive,
	saveEpochArchive,
	searchSessionArchives,
	type HandoffEpochMeta,
} from "./handoff-archive.ts";
import {
	hasCrossedCompactionThreshold,
	POST_COMPACTION_TOKEN_SENTINEL,
} from "./threshold.ts";

const DEFAULT_THRESHOLD_TOKENS = 200_000;
const DEFAULT_MODE: CompactMode = "handoff";
const CONFIG_FILE = "compact-at.json";
const CONTINUATION_MESSAGE =
	"Continue the task from the handoff summary above. If you need exact details, wording, or tool outputs from the previous agent segment, call read_previous_session. If the task is already complete, do not repeat completed actions.";
const HANDOFF_BRIEF_INSTRUCTIONS = [
	"Write a crisp, high-signal handoff brief for a clean-slate continuation inside the same Pi session.",
	"Older verbatim turns and images are archived and readable via the read_previous_session tool, so omit fluff and capture:",
	"1. Goal and user requirements",
	"2. Completed work (with exact repo-relative file paths and checks run)",
	"3. Current state and exact output of the latest edits or tool results",
	"4. Key decisions, constraints, and invariants not to revert",
	"5. Exact immediate next step",
].join("\n");

export type CompactMode = "handoff" | "compact";

interface CompactConfig {
	thresholdTokens: number;
	mode: CompactMode;
}

function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseMode(value: unknown): CompactMode | undefined {
	if (value === "handoff" || value === "compact") return value;
	return undefined;
}

function loadConfig(configPath: string): CompactConfig {
	const defaults: CompactConfig = {
		thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
		mode: DEFAULT_MODE,
	};
	if (!existsSync(configPath)) {
		return defaults;
	}

	try {
		const raw: unknown = JSON.parse(readFileSync(configPath, "utf-8"));
		if (typeof raw !== "object" || raw === null) {
			console.error(`Invalid compaction config in ${configPath}`);
			return defaults;
		}
		const record = raw as Record<string, unknown>;
		const thresholdTokens = isPositiveSafeInt(record.thresholdTokens)
			? record.thresholdTokens
			: DEFAULT_THRESHOLD_TOKENS;
		if (!isPositiveSafeInt(record.thresholdTokens)) {
			console.error(`Invalid compaction threshold in ${configPath}`);
		}
		const mode = parseMode(record.mode) ?? DEFAULT_MODE;
		return { thresholdTokens, mode };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`Failed to load compaction config from ${configPath}: ${message}`);
		return defaults;
	}
}

function saveConfig(configPath: string, config: CompactConfig): CompactConfig {
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
	return config;
}

const READ_PREVIOUS_SESSION_PARAMS = Type.Object({
	action: Type.Union([
		Type.Literal("list"),
		Type.Literal("read"),
		Type.Literal("search"),
	], {
		description: "list: show archived prior epochs and parent session; read: read a turn slice; search: search prior epochs.",
	}),
	epoch: Type.Optional(Type.String({
		description: 'Target archive: "latest" (default for read), "all" (default for search), "parent", or epoch number like "1".',
	})),
	query: Type.Optional(Type.String({
		description: "Search string or regex pattern (required when action is search).",
	})),
	regex: Type.Optional(Type.Boolean({
		description: "Treat query as a case-insensitive regular expression (default false).",
	})),
	offset: Type.Optional(Type.Integer({
		minimum: 1,
		description: "1-based starting turn index when action is read (default 1).",
	})),
	limit: Type.Optional(Type.Integer({
		minimum: 1,
		maximum: 40,
		description: "Maximum turns or search matches to return (default 12, max 40).",
	})),
	includeToolOutputs: Type.Optional(Type.Boolean({
		description: "Include toolResult turns when action is read (default false for concise readback).",
	})),
	maxCharsPerTurn: Type.Optional(Type.Integer({
		minimum: 200,
		maximum: 4000,
		description: "Maximum characters per returned turn/snippet (default 1200, max 4000).",
	})),
});

export default function (pi: ExtensionAPI) {
	const configPath = join(getAgentDir(), CONFIG_FILE);
	let config = loadConfig(configPath);
	let previousTokens: number | null | undefined;
	let compactionRequested = false;
	let forceHandoffOnce = false;
	let pendingHandoff: HandoffEpochMeta | undefined;
	const terminatingToolCalls = new Set<string>();

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error") => {
		if (ctx.hasUI) {
			ctx.ui.notify(message, level);
		}
	};

	const getArchives = (ctx: ExtensionContext) =>
		listSessionArchives(
			getAgentDir(),
			ctx.sessionManager.getSessionId(),
			ctx.sessionManager.getBranch(),
			ctx.sessionManager.getHeader()?.parentSession,
		);

	const runCompaction = (
		ctx: ExtensionContext,
		options: { continueTask: boolean; customInstructions?: string; forceHandoff?: boolean },
	) => {
		if (compactionRequested) {
			return;
		}
		compactionRequested = true;
		if (options.forceHandoff) {
			forceHandoffOnce = true;
		}
		const useHandoff = options.forceHandoff || config.mode === "handoff";
		const customInstructions = options.customInstructions ?? (useHandoff ? HANDOFF_BRIEF_INSTRUCTIONS : undefined);

		// Manual compaction stops the run. Request it only after all tool results
		// are saved, and resume unfinished work after compaction has completed.
		ctx.compact({
			...(customInstructions ? { customInstructions } : {}),
			onComplete: (result) => {
				compactionRequested = false;
				forceHandoffOnce = false;
				previousTokens = result.estimatedTokensAfter ?? POST_COMPACTION_TOKEN_SENTINEL;
				if (options.continueTask) {
					pi.sendMessage({
						customType: "compact-at-continuation",
						content: [{ type: "text", text: CONTINUATION_MESSAGE }],
						display: false,
					}, { triggerTurn: true, deliverAs: "followUp" });
				}
			},
			onError: (error) => {
				compactionRequested = false;
				forceHandoffOnce = false;
				pendingHandoff = undefined;
				previousTokens = undefined;
				notify(ctx, `Compaction failed: ${error.message}`, "error");
				console.error(`Compaction failed: ${error.message}`);
			},
		});
	};

	const checkCompaction = (ctx: ExtensionContext, continueTask: boolean) => {
		if (compactionRequested) {
			return;
		}

		const usage = ctx.getContextUsage();
		const currentTokens = usage?.tokens ?? null;
		if (currentTokens === null) {
			return;
		}

		const crossedThreshold = hasCrossedCompactionThreshold(
			currentTokens,
			config.thresholdTokens,
			previousTokens,
		);
		previousTokens = currentTokens;
		if (!crossedThreshold) {
			return;
		}

		runCompaction(ctx, { continueTask });
	};

	pi.on("session_start", () => {
		previousTokens = undefined;
		compactionRequested = false;
		forceHandoffOnce = false;
		pendingHandoff = undefined;
		terminatingToolCalls.clear();
	});

	pi.on("session_before_compact", (event, ctx) => {
		const useHandoff = forceHandoffOnce || config.mode === "handoff";
		if (!useHandoff || event.willRetry) {
			pendingHandoff = undefined;
			return undefined;
		}

		const activeEntries = getActiveEpochEntries(event.branchEntries);
		const activeMessages = getActiveEpochMessages(event.branchEntries);
		if (activeMessages.length === 0) {
			pendingHandoff = undefined;
			return undefined;
		}

		const epoch = event.branchEntries.filter((entry) => entry.type === "compaction").length + 1;
		const { readFiles, modifiedFiles } = collectFileOpsFromMessages(activeMessages, event.preparation.fileOps);
		const turns = extractEpochTurns(activeEntries);
		const sessionId = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		const parentSession = ctx.sessionManager.getHeader()?.parentSession;

		const meta = saveEpochArchive(
			getAgentDir(),
			{
				version: 1,
				epoch,
				sessionId,
				...(sessionFile ? { sessionFile } : {}),
				...(parentSession ? { parentSession } : {}),
				createdAt: new Date().toISOString(),
				tokensBefore: event.preparation.tokensBefore,
				turnCount: turns.length,
				userPromptCount: turns.filter((turn) => turn.role === "user").length,
				hadImages: turns.some((turn) => turn.hadImages === true),
				preview: buildEpochPreview(turns),
				readFiles,
				modifiedFiles,
				reason: event.reason,
			},
			turns,
		);

		pi.appendEntry(HANDOFF_EPOCH_ENTRY_TYPE, meta);
		const boundaryEntryId = ctx.sessionManager.getLeafId();
		if (!boundaryEntryId) {
			pendingHandoff = undefined;
			return undefined;
		}

		// Mutate preparation in place so native AgentSession summarization and any later
		// provider hooks (such as cursor-sdk compaction prep) run in normal order while
		// dropping all prior turns/images behind the clean-slate boundary entry.
		event.preparation.messagesToSummarize.splice(0, event.preparation.messagesToSummarize.length, ...activeMessages);
		event.preparation.turnPrefixMessages.splice(0, event.preparation.turnPrefixMessages.length);
		event.preparation.isSplitTurn = false;
		event.preparation.firstKeptEntryId = boundaryEntryId;
		pendingHandoff = meta;
		return undefined;
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!pendingHandoff) {
			return;
		}
		const committed = pendingHandoff;
		pendingHandoff = undefined;
		const tokensAfter = ctx.getContextUsage()?.tokens;
		const afterText = typeof tokensAfter === "number" ? ` -> ~${tokensAfter.toLocaleString()} tok` : "";
		const notice = [
			`Automated in-session handoff complete (Epoch #${committed.epoch} -> Epoch #${committed.epoch + 1}).`,
			`Archived ${committed.turnCount} prior messages (~${committed.tokensBefore.toLocaleString()} tok${afterText}) to ${committed.archivePath}.`,
			`You are continuing in the same Pi session with a clean context window. Call read_previous_session (action: "list" | "search" | "read") if you need exact wording, tool outputs, or earlier decisions from the previous agent session.`,
		].join("\n");

		pi.sendMessage({
			customType: HANDOFF_CONTEXT_MESSAGE_TYPE,
			content: [{ type: "text", text: notice }],
			display: true,
			details: committed,
		}, { triggerTurn: false });

		notify(
			ctx,
			`Handoff complete: archived Epoch #${committed.epoch} (~${committed.tokensBefore.toLocaleString()} tok${afterText}). Use /handoff-history to read back.`,
			"info",
		);
	});

	pi.on("tool_execution_end", (event) => {
		const result: unknown = event.result;
		if (typeof result === "object" && result !== null && "terminate" in result && result.terminate === true) {
			terminatingToolCalls.add(event.toolCallId);
		}
	});

	pi.on("turn_end", (event, ctx) => {
		const continueTask = event.toolResults.some((result) => !terminatingToolCalls.has(result.toolCallId));
		terminatingToolCalls.clear();
		if (
			event.message.role !== "assistant" ||
			(event.message.stopReason !== "stop" && event.message.stopReason !== "toolUse")
		) {
			return;
		}
		checkCompaction(ctx, continueTask);
	});

	pi.registerTool({
		name: "read_previous_session",
		label: "Read previous session",
		description:
			"List, search, or read archived turns from earlier automated in-session handoff epochs or a linked parent session without re-loading images into context.",
		promptSnippet: "List, search, or read archived turns from earlier handoff epochs or a linked parent session",
		parameters: READ_PREVIOUS_SESSION_PARAMS,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const items = getArchives(ctx);
			let output: string;
			if (params.action === "list") {
				output = formatEpochList(items);
			} else if (params.action === "search") {
				output = searchSessionArchives(items, {
					query: params.query ?? "",
					epoch: params.epoch,
					regex: params.regex,
					limit: params.limit,
					maxCharsPerTurn: params.maxCharsPerTurn,
				});
			} else {
				output = readSessionArchive(items, {
					epoch: params.epoch,
					offset: params.offset,
					limit: params.limit,
					includeToolOutputs: params.includeToolOutputs,
					maxCharsPerTurn: params.maxCharsPerTurn,
				});
			}
			return {
				content: [{ type: "text", text: output }],
				details: { action: params.action, archiveCount: items.length },
			};
		},
	});

	pi.registerCommand("handoff", {
		description: "Run an immediate in-session handoff (clean context + archived readback) in this Pi session",
		handler: async (args, ctx) => {
			const focus = args.trim();
			const customInstructions = focus
				? `${HANDOFF_BRIEF_INSTRUCTIONS}\n\nFocus for the next epoch:\n${focus}`
				: HANDOFF_BRIEF_INSTRUCTIONS;
			runCompaction(ctx, { continueTask: false, customInstructions, forceHandoff: true });
		},
	});

	pi.registerCommand("handoff-history", {
		description: "List, read, or search archived previous agent epochs in this Pi session",
		handler: async (args, ctx) => {
			const items = getArchives(ctx);
			const input = args.trim();
			let output: string;
			if (!input || input === "list") {
				output = formatEpochList(items);
			} else if (input.toLowerCase().startsWith("search ")) {
				output = searchSessionArchives(items, { query: input.slice(7).trim(), epoch: "all", limit: 8 });
			} else {
				const parts = input.split(/\s+/);
				const epoch = parts[0];
				const offset = parts[1] && /^\d+$/.test(parts[1]) ? Number(parts[1]) : 1;
				output = readSessionArchive(items, { epoch, offset, limit: 8, includeToolOutputs: false });
			}
			notify(ctx, output, "info");
		},
	});

	pi.registerCommand("compact-at", {
		description: "Set or show the automatic handoff/compaction threshold and mode",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (input.length === 0) {
				notify(
					ctx,
					`Automatic threshold: ${config.thresholdTokens.toLocaleString()} tokens (mode: ${config.mode})`,
					"info",
				);
				return;
			}

			const modeMatch = /^mode\s+(handoff|compact)$/i.exec(input);
			if (modeMatch) {
				const nextMode = modeMatch[1].toLowerCase() as CompactMode;
				try {
					config = saveConfig(configPath, { ...config, mode: nextMode });
					notify(ctx, `Automatic mode set to ${nextMode} (threshold: ${config.thresholdTokens.toLocaleString()} tokens)`, "info");
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					notify(ctx, `Failed to save compaction config: ${message}`, "error");
				}
				return;
			}

			if (!/^\d+$/.test(input)) {
				notify(ctx, "Usage: /compact-at <positive integer tokens> | /compact-at mode <handoff|compact>", "warning");
				return;
			}

			const nextThreshold = Number(input);
			if (!Number.isSafeInteger(nextThreshold) || nextThreshold <= 0) {
				notify(ctx, "Threshold must be a positive safe integer", "warning");
				return;
			}

			try {
				config = saveConfig(configPath, { ...config, thresholdTokens: nextThreshold });
				previousTokens = undefined;
				notify(
					ctx,
					`Automatic ${config.mode} threshold set to ${nextThreshold.toLocaleString()} tokens`,
					"info",
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notify(ctx, `Failed to save compaction config: ${message}`, "error");
			}
		},
	});
}

export { hasCrossedCompactionThreshold, POST_COMPACTION_TOKEN_SENTINEL } from "./threshold.ts";
export {
	extractEpochTurns,
	formatEpochList,
	listSessionArchives,
	readSessionArchive,
	saveEpochArchive,
	searchSessionArchives,
} from "./handoff-archive.ts";
