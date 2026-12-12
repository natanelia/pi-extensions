import { checkpoints } from "./checkpoints.ts";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
	buildCompactionInstructions,
	collectRecoveryPointers,
	formatRecoveryHandoffFooter,
	RECOVERY_FOOTER_MARKER,
} from "./recovery.ts";
import {
	hasCrossedCompactionThreshold,
	POST_COMPACTION_TOKEN_SENTINEL,
	resolveSmartThresholds,
	type ResolvedSmartThresholds,
} from "./threshold.ts";

const DEFAULT_THRESHOLD_TOKENS = 200_000;
const DEFAULT_MODE: CompactMode = "handoff";
const DEFAULT_AUTO_CLEAN_SLATE = false;
const DEFAULT_RESPECT_COST_TIERS = true;
const DEFAULT_MIN_TURNS_BETWEEN_AUTO_COMPACTIONS = 6;
const DEFAULT_MAX_CONSECUTIVE_AUTO_COMPACTIONS = 2;
const CONFIG_FILE = "compact-at.json";
const CONTINUATION_MESSAGE =
	"Continue the task from the compacted context above. If you need exact details, wording, or tool outputs from an archived segment, call read_previous_session. If the task is already complete, do not repeat completed actions.";

function findLatestArchivedEpochMeta(branchEntries: readonly unknown[]): HandoffEpochMeta | undefined {
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i] as { type?: string; customType?: string; data?: unknown } | undefined;
		if (entry?.type === "custom" && entry.customType === HANDOFF_EPOCH_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
			const data = entry.data as Partial<HandoffEpochMeta>;
			if (typeof data.epoch === "number" && typeof data.archivePath === "string") {
				return data as HandoffEpochMeta;
			}
		}
	}
	return undefined;
}

export type CompactMode = "handoff" | "compact";

interface CompactConfig {
	thresholdTokens: number;
	idleThresholdTokens?: number;
	modelThresholds?: Record<string, number>;
	respectCostTiers: boolean;
	mode: CompactMode;
	autoCleanSlate: boolean;
	minTurnsBetweenAutoCompactions: number;
	maxConsecutiveAutoCompactions: number;
}

function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseMode(value: unknown): CompactMode | undefined {
	if (value === "handoff" || value === "compact") return value;
	return undefined;
}

function parseModelThresholds(value: unknown): Record<string, number> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const result: Record<string, number> = {};
	for (const [key, rawThreshold] of Object.entries(value as Record<string, unknown>)) {
		if (key.trim() && isPositiveSafeInt(rawThreshold)) {
			result[key] = rawThreshold;
		}
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function getDefaultConfig(): CompactConfig {
	return {
		thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
		respectCostTiers: DEFAULT_RESPECT_COST_TIERS,
		mode: DEFAULT_MODE,
		autoCleanSlate: DEFAULT_AUTO_CLEAN_SLATE,
		minTurnsBetweenAutoCompactions: DEFAULT_MIN_TURNS_BETWEEN_AUTO_COMPACTIONS,
		maxConsecutiveAutoCompactions: DEFAULT_MAX_CONSECUTIVE_AUTO_COMPACTIONS,
	};
}

function loadConfig(configPath: string): CompactConfig {
	const defaults = getDefaultConfig();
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
		const idleThresholdTokens = isPositiveSafeInt(record.idleThresholdTokens)
			? record.idleThresholdTokens
			: undefined;
		const mode = parseMode(record.mode) ?? DEFAULT_MODE;
		const modelThresholds = parseModelThresholds(record.modelThresholds);
		const respectCostTiers = typeof record.respectCostTiers === "boolean"
			? record.respectCostTiers
			: DEFAULT_RESPECT_COST_TIERS;
		const autoCleanSlate = typeof record.autoCleanSlate === "boolean"
			? record.autoCleanSlate
			: DEFAULT_AUTO_CLEAN_SLATE;
		const minTurnsBetweenAutoCompactions = isNonNegativeSafeInt(record.minTurnsBetweenAutoCompactions)
			? record.minTurnsBetweenAutoCompactions
			: DEFAULT_MIN_TURNS_BETWEEN_AUTO_COMPACTIONS;
		const maxConsecutiveAutoCompactions = isPositiveSafeInt(record.maxConsecutiveAutoCompactions)
			? record.maxConsecutiveAutoCompactions
			: DEFAULT_MAX_CONSECUTIVE_AUTO_COMPACTIONS;
		return {
			thresholdTokens,
			...(idleThresholdTokens !== undefined ? { idleThresholdTokens } : {}),
			...(modelThresholds ? { modelThresholds } : {}),
			respectCostTiers,
			mode,
			autoCleanSlate,
			minTurnsBetweenAutoCompactions,
			maxConsecutiveAutoCompactions,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`Failed to load compaction config from ${configPath}: ${message}`);
		return defaults;
	}
}

function saveConfig(configPath: string, config: CompactConfig): CompactConfig {
	mkdirSync(getAgentDir(), { recursive: true });
	const serialized: Record<string, unknown> = {
		thresholdTokens: config.thresholdTokens,
		...(config.idleThresholdTokens !== undefined ? { idleThresholdTokens: config.idleThresholdTokens } : {}),
		...(config.modelThresholds ? { modelThresholds: config.modelThresholds } : {}),
		respectCostTiers: config.respectCostTiers,
		mode: config.mode,
		autoCleanSlate: config.autoCleanSlate,
	};
	if (config.minTurnsBetweenAutoCompactions !== DEFAULT_MIN_TURNS_BETWEEN_AUTO_COMPACTIONS) {
		serialized.minTurnsBetweenAutoCompactions = config.minTurnsBetweenAutoCompactions;
	}
	if (config.maxConsecutiveAutoCompactions !== DEFAULT_MAX_CONSECUTIVE_AUTO_COMPACTIONS) {
		serialized.maxConsecutiveAutoCompactions = config.maxConsecutiveAutoCompactions;
	}
	writeFileSync(configPath, `${JSON.stringify(serialized, null, 2)}\n`, "utf-8");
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
	let configMtimeMs = existsSync(configPath) ? statSync(configPath).mtimeMs : -1;
	let previousTokens: number | null | undefined;
	let compactionRequested = false;
	let forceHandoffOnce = false;
	let pendingHandoff: (HandoffEpochMeta & { cleanSlate: boolean }) | undefined;
	let progress = checkpoints();
	let progressNotice: { content: string; timestamp: number } | undefined;
	let turnsSinceCompaction = Number.MAX_SAFE_INTEGER;
	let consecutiveAutoCompactions = 0;
	let pausedNotified = false;
	const terminatingToolCalls = new Set<string>();

	const refreshConfig = () => {
		if (!existsSync(configPath)) {
			if (configMtimeMs !== -1) {
				configMtimeMs = -1;
				config = getDefaultConfig();
			}
			return;
		}
		try {
			const nextMtime = statSync(configPath).mtimeMs;
			if (nextMtime !== configMtimeMs) {
				configMtimeMs = nextMtime;
				config = loadConfig(configPath);
			}
		} catch {
			// Ignore transient stat errors and keep last known config.
		}
	};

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

	const getThresholds = (ctx: ExtensionContext): ResolvedSmartThresholds =>
		resolveSmartThresholds({
			defaultThresholdTokens: config.thresholdTokens,
			idleThresholdTokens: config.idleThresholdTokens,
			modelThresholds: config.modelThresholds,
			respectCostTiers: config.respectCostTiers,
			model: ctx.model,
		});

	const runCompaction = (
		ctx: ExtensionContext,
		options: { continueTask: boolean; customInstructions?: string; focus?: string; forceHandoff?: boolean; isAutoTrigger?: boolean },
	) => {
		if (compactionRequested) {
			return;
		}
		compactionRequested = true;
		if (options.forceHandoff) {
			forceHandoffOnce = true;
		}
		const cleanSlate = options.forceHandoff === true || (config.mode === "handoff" && config.autoCleanSlate);
		const hasPreviousSummary = ctx.sessionManager.getBranch().some((entry) => entry.type === "compaction");
		const customInstructions =
			options.customInstructions ??
			buildCompactionInstructions({
				cleanSlate,
				archiveEnabled: options.forceHandoff === true || config.mode === "handoff",
				hasPreviousSummary,
				focus: options.focus,
			});

		ctx.compact({
			...(customInstructions ? { customInstructions } : {}),
			onComplete: (result) => {
				compactionRequested = false;
				forceHandoffOnce = false;
				turnsSinceCompaction = 0;
				if (options.isAutoTrigger) {
					consecutiveAutoCompactions++;
				} else {
					consecutiveAutoCompactions = 0;
					pausedNotified = false;
				}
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

	const checkCompaction = (ctx: ExtensionContext, continueTask: boolean, isIdleBoundary: boolean) => {
		refreshConfig();
		if (compactionRequested) {
			return;
		}

		const usage = ctx.getContextUsage();
		const currentTokens = usage?.tokens ?? null;
		if (currentTokens === null) {
			return;
		}

		const thresholds = getThresholds(ctx);
		const isDiscretionaryIdle =
			isIdleBoundary &&
			thresholds.idleTokens < thresholds.activeTokens &&
			currentTokens <= thresholds.activeTokens;
		// Never interrupt a pending follow-up/steering reply for discretionary idle cleanup;
		// hard active thresholds, price cliffs, explicit compaction, and overflow remain immediate.
		if (isDiscretionaryIdle && ctx.hasPendingMessages()) {
			return;
		}
		const targetThreshold = isIdleBoundary ? thresholds.idleTokens : thresholds.activeTokens;
		const crossedActive = hasCrossedCompactionThreshold(
			currentTokens,
			thresholds.activeTokens,
			previousTokens,
		);
		// At a natural idle boundary (stopReason === "stop"), compact if context is above
		// idleTokens even if it climbed past idleTokens during mid-task toolUse turns.
		const crossedIdle =
			isIdleBoundary &&
			currentTokens > thresholds.idleTokens &&
			previousTokens !== POST_COMPACTION_TOKEN_SENTINEL;
		const shouldTrigger = isIdleBoundary
			? (thresholds.idleTokens < thresholds.activeTokens ? crossedIdle : crossedActive)
			: hasCrossedCompactionThreshold(currentTokens, targetThreshold, previousTokens);

		previousTokens = currentTokens;
		if (!shouldTrigger) {
			return;
		}

		// Anti-thrash guard: never re-compact within a few turns of a prior compaction,
		// and pause auto-compaction after consecutive autonomous compactions without a
		// new user prompt (Pi-Bolt's native threshold/overflow compaction still guards the window).
		if (turnsSinceCompaction < config.minTurnsBetweenAutoCompactions) {
			return;
		}
		if (!isIdleBoundary && consecutiveAutoCompactions >= config.maxConsecutiveAutoCompactions) {
			if (!pausedNotified) {
				pausedNotified = true;
				notify(
					ctx,
					`Paused compact-at mid-task compaction after ${consecutiveAutoCompactions} consecutive compactions without a new user prompt to prevent a read/compact loop. Run /handoff manually or send a user message to resume.`,
					"warning",
				);
			}
			return;
		}

		// Native compaction aborts the loop. Resume so any pending reply can be answered.
		runCompaction(ctx, { continueTask: continueTask || ctx.hasPendingMessages(), isAutoTrigger: !isIdleBoundary });
	};

	pi.on("session_start", () => {
		progress = checkpoints();
		progressNotice = undefined;
		refreshConfig();
		previousTokens = undefined;
		compactionRequested = false;
		forceHandoffOnce = false;
		pendingHandoff = undefined;
		turnsSinceCompaction = Number.MAX_SAFE_INTEGER;
		consecutiveAutoCompactions = 0;
		pausedNotified = false;
		terminatingToolCalls.clear();
	});

	pi.on("before_agent_start", (event) => {
		if (event.prompt !== CONTINUATION_MESSAGE) {
			progress.newPrompt();
			progressNotice = undefined;
			consecutiveAutoCompactions = 0;
			pausedNotified = false;
		}
	});

	pi.on("session_before_compact", (event, ctx) => {
		refreshConfig();
		const archiveEnabled = forceHandoffOnce || config.mode === "handoff";
		if (!archiveEnabled || event.willRetry) {
			pendingHandoff = undefined;
			return undefined;
		}

		const cleanSlate = forceHandoffOnce || config.autoCleanSlate;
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

		// Only drop 100% of recent turns on explicit /handoff (or opt-in autoCleanSlate).
		// On automatic mid-task compactions, preserve Pi's keepRecentTokens cut point so
		// active file reads and edits stay in context instead of causing a re-read loop.
		if (cleanSlate) {
			pi.appendEntry(HANDOFF_EPOCH_ENTRY_TYPE, meta);
			const boundaryEntryId = ctx.sessionManager.getLeafId();
			if (!boundaryEntryId) {
				pendingHandoff = undefined;
				return undefined;
			}
			event.preparation.messagesToSummarize.splice(0, event.preparation.messagesToSummarize.length, ...activeMessages);
			event.preparation.turnPrefixMessages.splice(0, event.preparation.turnPrefixMessages.length);
			event.preparation.isSplitTurn = false;
			event.preparation.firstKeptEntryId = boundaryEntryId;
		}
		pendingHandoff = { ...meta, cleanSlate };
		return undefined;
	});

	pi.on("session_compact", (_event, ctx) => {
		progress = checkpoints();
		progressNotice = undefined;
		turnsSinceCompaction = 0;
		const tokensAfter = ctx.getContextUsage()?.tokens;
		previousTokens = typeof tokensAfter === "number" ? tokensAfter : POST_COMPACTION_TOKEN_SENTINEL;
		if (!pendingHandoff) {
			return;
		}
		const committed = pendingHandoff;
		pendingHandoff = undefined;
		if (!committed.cleanSlate) {
			const { cleanSlate: _cleanSlate, ...epochMeta } = committed;
			pi.appendEntry(HANDOFF_EPOCH_ENTRY_TYPE, epochMeta);
		}
		const afterText = typeof tokensAfter === "number" ? ` -> ~${tokensAfter.toLocaleString()} tok` : "";
		// Only emit a display custom_message when idle on an explicit clean-slate /handoff.
		// Calling pi.sendMessage(..., { triggerTurn: false }) while streaming defers the message
		// into _pendingCustomMessages until after the next toolResult, which creates a trailing
		// user message mid-run and forces Cursor SDK live runs to abandon/restart.
		// For mid-run and non-clean-slate compactions, the archive + anti-re-read reminder is
		// attached directly to the compactionSummary message in the context hook instead.
		if (committed.cleanSlate && ctx.isIdle()) {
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
		}

		notify(
			ctx,
			`${committed.cleanSlate ? "Handoff" : "Compaction"} complete: archived Epoch #${committed.epoch} (~${committed.tokensBefore.toLocaleString()} tok${afterText}). Use /handoff-history to read back.`,
			"info",
		);
	});

	pi.on("context", (event, ctx) => {
		const progressMessages = progressNotice
			? [...event.messages, { role: "custom" as const, customType: "progress-check", display: false, ...progressNotice }]
			: undefined;
		let summaryIndex = -1;
		for (let i = event.messages.length - 1; i >= 0; i--) {
			if (event.messages[i]?.role === "compactionSummary") {
				summaryIndex = i;
				break;
			}
		}
		if (summaryIndex === -1) {
			return progressMessages ? { messages: progressMessages } : undefined;
		}
		const target = event.messages[summaryIndex];
		if (!target || target.role !== "compactionSummary" || target.summary.includes(RECOVERY_FOOTER_MARKER)) {
			return progressMessages ? { messages: progressMessages } : undefined;
		}
		const hasExplicitHandoffMessage = event.messages.some(
			(message) => message.role === "custom" && message.customType === HANDOFF_CONTEXT_MESSAGE_TYPE,
		);
		const branchEntries = ctx.sessionManager.getBranch();
		const latestMeta = findLatestArchivedEpochMeta(branchEntries);
		const snapshot = collectRecoveryPointers(branchEntries, ctx.cwd);
		const footer = formatRecoveryHandoffFooter(snapshot, {
			meta: latestMeta,
			includeArchiveHeader: !hasExplicitHandoffMessage,
		});
		if (!footer) {
			return progressMessages ? { messages: progressMessages } : undefined;
		}
		const nextMessages = progressMessages ?? [...event.messages];
		nextMessages[summaryIndex] = {
			...target,
			summary: `${target.summary}\n\n---\n${footer}`,
		};
		return { messages: nextMessages };
	});

	pi.on("tool_execution_end", (event) => {
		const result: unknown = event.result;
		if (typeof result === "object" && result !== null && "terminate" in result && result.terminate === true) {
			terminatingToolCalls.add(event.toolCallId);
		}
	});

	pi.on("turn_end", (event, ctx) => {
		progressNotice = undefined;
		const continueTask = event.toolResults.some((result) => !terminatingToolCalls.has(result.toolCallId));
		terminatingToolCalls.clear();
		if (
			event.message.role !== "assistant" ||
			(event.message.stopReason !== "stop" && event.message.stopReason !== "toolUse")
		) {
			return;
		}
		if (turnsSinceCompaction < Number.MAX_SAFE_INTEGER) {
			turnsSinceCompaction++;
		}
		const isIdleBoundary = event.message.stopReason === "stop" && !continueTask;
		checkCompaction(ctx, continueTask, isIdleBoundary);
		if (continueTask && !compactionRequested) {
			const content = progress.advance(ctx.getContextUsage()?.tokens ?? null);
			if (content) progressNotice = { content, timestamp: Date.now() };
		}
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
		description: "Run an immediate clean-slate in-session handoff (archive + readback) in this Pi session",
		handler: async (args, ctx) => {
			const focus = args.trim() || undefined;
			runCompaction(ctx, { continueTask: false, focus, forceHandoff: true });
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
		description: "Set or show the automatic handoff/compaction thresholds and mode",
		handler: async (args, ctx) => {
			refreshConfig();
			const input = args.trim();
			if (input.length === 0) {
				const t = getThresholds(ctx);
				const cliffNote = t.priceCliffCap !== undefined && t.priceCliffCap <= t.activeTokens ? `, priceCliffCap: ${t.priceCliffCap.toLocaleString()}` : "";
				const idleNote = t.idleTokens !== t.activeTokens ? `, idle: ${t.idleTokens.toLocaleString()}` : "";
				notify(
					ctx,
					`Compact-at active: ${t.activeTokens.toLocaleString()} tok${idleNote}${cliffNote} (mode: ${config.mode}, autoCleanSlate: ${config.autoCleanSlate})`,
					"info",
				);
				return;
			}

			const modeMatch = /^mode\s+(handoff|compact)$/i.exec(input);
			if (modeMatch) {
				const nextMode = modeMatch[1].toLowerCase() as CompactMode;
				try {
					config = saveConfig(configPath, { ...config, mode: nextMode });
					configMtimeMs = statSync(configPath).mtimeMs;
					notify(ctx, `Automatic mode set to ${nextMode} (active: ${getThresholds(ctx).activeTokens.toLocaleString()} tok)`, "info");
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					notify(ctx, `Failed to save compaction config: ${message}`, "error");
				}
				return;
			}

			const idleMatch = /^idle\s+(\d+|off)$/i.exec(input);
			if (idleMatch) {
				const nextIdle = idleMatch[1].toLowerCase() === "off" ? undefined : Number(idleMatch[1]);
				try {
					config = saveConfig(configPath, { ...config, idleThresholdTokens: nextIdle });
					configMtimeMs = statSync(configPath).mtimeMs;
					notify(ctx, `Idle-boundary threshold set to ${nextIdle ? nextIdle.toLocaleString() + " tokens" : "off"}`, "info");
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					notify(ctx, `Failed to save compaction config: ${message}`, "error");
				}
				return;
			}

			const cleanSlateMatch = /^clean-slate\s+(on|off|true|false)$/i.exec(input);
			if (cleanSlateMatch) {
				const nextCleanSlate = cleanSlateMatch[1].toLowerCase() === "on" || cleanSlateMatch[1].toLowerCase() === "true";
				try {
					config = saveConfig(configPath, { ...config, autoCleanSlate: nextCleanSlate });
					configMtimeMs = statSync(configPath).mtimeMs;
					notify(ctx, `Auto clean-slate set to ${nextCleanSlate} (manual /handoff always uses clean-slate)`, "info");
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					notify(ctx, `Failed to save compaction config: ${message}`, "error");
				}
				return;
			}

			if (!/^\d+$/.test(input)) {
				notify(ctx, "Usage: /compact-at <tokens> | idle <tokens|off> | mode <handoff|compact> | clean-slate <on|off>", "warning");
				return;
			}

			const nextThreshold = Number(input);
			if (!Number.isSafeInteger(nextThreshold) || nextThreshold <= 0) {
				notify(ctx, "Threshold must be a positive safe integer", "warning");
				return;
			}

			try {
				config = saveConfig(configPath, { ...config, thresholdTokens: nextThreshold });
				configMtimeMs = statSync(configPath).mtimeMs;
				previousTokens = undefined;
				consecutiveAutoCompactions = 0;
				pausedNotified = false;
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

export {
	buildCompactionInstructions,
	collectRecoveryPointers,
	formatRecoveryHandoffFooter,
	RECOVERY_FOOTER_MARKER,
} from "./recovery.ts";
export {
	hasCrossedCompactionThreshold,
	POST_COMPACTION_TOKEN_SENTINEL,
	resolveModelThresholdTokens,
	resolvePriceCliffCap,
	resolveSmartThresholds,
} from "./threshold.ts";
export {
	extractEpochTurns,
	formatEpochList,
	listSessionArchives,
	readSessionArchive,
	saveEpochArchive,
	searchSessionArchives,
} from "./handoff-archive.ts";
