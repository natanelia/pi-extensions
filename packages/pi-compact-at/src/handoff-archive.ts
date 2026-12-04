import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	buildContextEntries,
	parseSessionEntries,
	sessionEntryToContextMessages,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

export const HANDOFF_EPOCH_ENTRY_TYPE = "auto-handoff-epoch";
export const HANDOFF_CONTEXT_MESSAGE_TYPE = "auto-handoff-context";

const MAX_TOOL_ARG_PREVIEW_CHARS = 300;
const MAX_STORED_TURN_TEXT_CHARS = 12_000;
const DEFAULT_READ_LIMIT = 12;
const MAX_READ_LIMIT = 40;
const DEFAULT_MAX_CHARS_PER_TURN = 1200;
const MAX_CHARS_PER_TURN_CAP = 4000;
const MAX_TOTAL_OUTPUT_CHARS = 14_000;

export interface ArchivedToolCall {
	id: string;
	name: string;
	argumentsPreview: string;
}

export interface ArchivedTurn {
	index: number;
	entryId: string;
	role: string;
	timestamp: string;
	text: string;
	toolName?: string;
	isError?: boolean;
	toolCalls?: ArchivedToolCall[];
	hadImages?: boolean;
}

export interface HandoffEpochMeta {
	version: 1;
	epoch: number;
	sessionId: string;
	sessionFile?: string;
	parentSession?: string;
	archivePath: string;
	createdAt: string;
	tokensBefore: number;
	turnCount: number;
	userPromptCount: number;
	hadImages: boolean;
	preview: string;
	readFiles: string[];
	modifiedFiles: string[];
	reason?: string;
}

export interface ArchivedEpochFile {
	meta: HandoffEpochMeta;
	turns: ArchivedTurn[];
}

export interface EpochListItem {
	source: "epoch" | "parent";
	id: string;
	epoch?: number;
	archivePath: string;
	createdAt: string;
	tokensBefore?: number;
	turnCount: number;
	userPromptCount: number;
	hadImages: boolean;
	preview: string;
	readFiles: string[];
	modifiedFiles: string[];
}

function sanitizeSessionId(sessionId: string): string {
	const safe = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
	return safe || "ephemeral-session";
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const omitted = text.length - maxChars;
	return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

function formatContentBlocks(content: unknown): { text: string; toolCalls: ArchivedToolCall[]; hadImages: boolean } {
	if (typeof content === "string") {
		return { text: content, toolCalls: [], hadImages: false };
	}
	if (!Array.isArray(content)) {
		return { text: "", toolCalls: [], hadImages: false };
	}

	const parts: string[] = [];
	const toolCalls: ArchivedToolCall[] = [];
	let hadImages = false;

	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as Record<string, unknown>;
		const type = item.type;
		if (type === "text" && typeof item.text === "string") {
			if (item.text.length > 0) parts.push(item.text);
		} else if (type === "image") {
			hadImages = true;
			const mime = typeof item.mimeType === "string" ? item.mimeType : "image";
			parts.push(`[image omitted: ${mime}]`);
		} else if (type === "toolCall") {
			const id = typeof item.id === "string" ? item.id : "";
			const name = typeof item.name === "string" ? item.name : "tool";
			let preview = "";
			try {
				preview = truncateText(JSON.stringify(item.arguments ?? {}), MAX_TOOL_ARG_PREVIEW_CHARS);
			} catch {
				preview = "[unserializable arguments]";
			}
			toolCalls.push({ id, name, argumentsPreview: preview });
		}
	}

	return { text: parts.join("\n"), toolCalls, hadImages };
}

function messageToArchivedTurn(message: AgentMessage, entryId: string, entryTimestamp: string, index: number): ArchivedTurn | null {
	const msg = message as unknown as Record<string, unknown>;
	const role = typeof msg.role === "string" ? msg.role : "unknown";
	if (role === "system") return null;

	const tsValue = typeof msg.timestamp === "number" ? new Date(msg.timestamp).toISOString() : entryTimestamp;

	if (role === "bashExecution") {
		const command = typeof msg.command === "string" ? msg.command : "";
		const output = typeof msg.output === "string" ? msg.output : "";
		const combined = command ? `$ ${command}\n${output}` : output;
		return {
			index,
			entryId,
			role,
			timestamp: tsValue,
			text: truncateText(combined, MAX_STORED_TURN_TEXT_CHARS),
		};
	}

	if (role === "branchSummary" || role === "compactionSummary") {
		const summary = typeof msg.summary === "string" ? msg.summary : "";
		return {
			index,
			entryId,
			role,
			timestamp: tsValue,
			text: truncateText(summary, MAX_STORED_TURN_TEXT_CHARS),
		};
	}

	const { text, toolCalls, hadImages } = formatContentBlocks(msg.content);
	if (!text && toolCalls.length === 0 && !hadImages) return null;

	const turn: ArchivedTurn = {
		index,
		entryId,
		role,
		timestamp: tsValue,
		text: truncateText(text, MAX_STORED_TURN_TEXT_CHARS),
	};
	if (typeof msg.toolName === "string") turn.toolName = msg.toolName;
	if (typeof msg.isError === "boolean") turn.isError = msg.isError;
	if (toolCalls.length > 0) turn.toolCalls = toolCalls;
	if (hadImages) turn.hadImages = true;
	return turn;
}

/**
 * Collect the active entries belonging to the current agent epoch (excluding any
 * prior compaction summary entry itself, which is already carried as previousSummary).
 */
export function getActiveEpochEntries(branchEntries: SessionEntry[]): SessionEntry[] {
	const contextEntries = buildContextEntries(branchEntries);
	return contextEntries.filter((entry) => entry.type !== "compaction");
}

/**
 * Convert active epoch entries to LLM/runtime AgentMessages (excluding system messages).
 */
export function getActiveEpochMessages(branchEntries: SessionEntry[]): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (const entry of getActiveEpochEntries(branchEntries)) {
		for (const message of sessionEntryToContextMessages(entry)) {
			const role = (message as unknown as Record<string, unknown>).role;
			if (role === "system") continue;
			messages.push(message);
		}
	}
	return messages;
}

/**
 * Extract structured, image-stripped turns from session entries for durable readback.
 */
export function extractEpochTurns(entries: SessionEntry[]): ArchivedTurn[] {
	const turns: ArchivedTurn[] = [];
	let index = 1;
	for (const entry of entries) {
		if (entry.type === "compaction") continue;
		const messages = sessionEntryToContextMessages(entry);
		for (const message of messages) {
			const turn = messageToArchivedTurn(message, entry.id, entry.timestamp, index);
			if (turn) {
				turns.push(turn);
				index++;
			}
		}
	}
	return turns;
}

export interface SimpleFileOps {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export function collectFileOpsFromMessages(messages: AgentMessage[], fileOps: SimpleFileOps): { readFiles: string[]; modifiedFiles: string[] } {
	for (const message of messages) {
		const msg = message as unknown as Record<string, unknown>;
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (!block || typeof block !== "object") continue;
			const item = block as Record<string, unknown>;
			if (item.type !== "toolCall") continue;
			const args = item.arguments as Record<string, unknown> | undefined;
			const path = typeof args?.path === "string" ? args.path : undefined;
			if (!path) continue;
			if (item.name === "read") fileOps.read.add(path);
			else if (item.name === "write") fileOps.written.add(path);
			else if (item.name === "edit") fileOps.edited.add(path);
		}
	}
	const modified = new Set<string>([...fileOps.written, ...fileOps.edited]);
	const readOnly = [...fileOps.read].filter((path) => !modified.has(path)).sort();
	return { readFiles: readOnly, modifiedFiles: [...modified].sort() };
}

export function buildEpochPreview(turns: ArchivedTurn[]): string {
	const firstUser = turns.find((turn) => turn.role === "user" && turn.text.trim().length > 0);
	const fallback = turns.find((turn) => turn.text.trim().length > 0);
	const raw = (firstUser ?? fallback)?.text.replace(/\s+/g, " ").trim() ?? "No text preview";
	return raw.length <= 140 ? raw : `${raw.slice(0, 137)}...`;
}

export function getArchiveDirForSession(agentDir: string, sessionId: string): string {
	return join(agentDir, "handoff-archives", sanitizeSessionId(sessionId));
}

export function saveEpochArchive(
	agentDir: string,
	metaWithoutPath: Omit<HandoffEpochMeta, "archivePath">,
	turns: ArchivedTurn[],
): HandoffEpochMeta {
	const dir = getArchiveDirForSession(agentDir, metaWithoutPath.sessionId);
	mkdirSync(dir, { recursive: true });
	const fileName = `epoch-${String(metaWithoutPath.epoch).padStart(3, "0")}.json`;
	const archivePath = join(dir, fileName);
	const meta: HandoffEpochMeta = { ...metaWithoutPath, archivePath };
	const payload: ArchivedEpochFile = { meta, turns };
	const tempPath = `${archivePath}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
	renameSync(tempPath, archivePath);
	return meta;
}

function readArchivedEpochFile(archivePath: string): ArchivedEpochFile | null {
	if (!existsSync(archivePath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(archivePath, "utf-8")) as ArchivedEpochFile;
		if (!parsed || typeof parsed !== "object" || !parsed.meta || !Array.isArray(parsed.turns)) {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

function loadParentSessionTurns(parentSessionPath: string): { turns: ArchivedTurn[]; createdAt: string } | null {
	if (!existsSync(parentSessionPath)) return null;
	try {
		const raw = readFileSync(parentSessionPath, "utf-8");
		const parsed = parseSessionEntries(raw);
		const header = parsed.find((entry) => entry.type === "session");
		const entries = parsed.filter((entry): entry is SessionEntry => entry.type !== "session");
		const turns = extractEpochTurns(entries);
		return {
			turns,
			createdAt: header && "timestamp" in header && typeof header.timestamp === "string" ? header.timestamp : "",
		};
	} catch {
		return null;
	}
}

function isHandoffEpochMeta(value: unknown): value is HandoffEpochMeta {
	if (!value || typeof value !== "object") return false;
	const item = value as Record<string, unknown>;
	return (
		item.version === 1 &&
		typeof item.epoch === "number" &&
		typeof item.archivePath === "string" &&
		typeof item.createdAt === "string"
	);
}

/**
 * List all archived prior agent epochs for the current session (from branch entries
 * and archive directory), plus any linked parentSession JSONL file.
 */
export function listSessionArchives(
	agentDir: string,
	sessionId: string,
	branchEntries: SessionEntry[],
	parentSessionFile?: string,
): EpochListItem[] {
	const byEpoch = new Map<number, EpochListItem>();

	// 1. Committed epochs recorded in the current branch (entries followed by a compaction entry)
	let sawCompactionAfter = false;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i];
		if (entry.type === "compaction") {
			sawCompactionAfter = true;
			continue;
		}
		if (sawCompactionAfter && entry.type === "custom" && entry.customType === HANDOFF_EPOCH_ENTRY_TYPE && isHandoffEpochMeta(entry.data)) {
			const meta = entry.data;
			if (!byEpoch.has(meta.epoch) && existsSync(meta.archivePath)) {
				byEpoch.set(meta.epoch, {
					source: "epoch",
					id: String(meta.epoch),
					epoch: meta.epoch,
					archivePath: meta.archivePath,
					createdAt: meta.createdAt,
					tokensBefore: meta.tokensBefore,
					turnCount: meta.turnCount,
					userPromptCount: meta.userPromptCount,
					hadImages: meta.hadImages,
					preview: meta.preview,
					readFiles: meta.readFiles,
					modifiedFiles: meta.modifiedFiles,
				});
			}
		}
	}

	// 2. Fallback scan of the session archive folder (for archives saved before branch entry or after external reloads)
	const dir = getArchiveDirForSession(agentDir, sessionId);
	if (existsSync(dir)) {
		try {
			const files = readdirSync(dir)
				.filter((name) => /^epoch-\d+\.json$/.test(name))
				.sort();
			for (const name of files) {
				const loaded = readArchivedEpochFile(join(dir, name));
				if (!loaded) continue;
				const { meta } = loaded;
				if (!byEpoch.has(meta.epoch)) {
					byEpoch.set(meta.epoch, {
						source: "epoch",
						id: String(meta.epoch),
						epoch: meta.epoch,
						archivePath: meta.archivePath,
						createdAt: meta.createdAt,
						tokensBefore: meta.tokensBefore,
						turnCount: meta.turnCount,
						userPromptCount: meta.userPromptCount,
						hadImages: meta.hadImages,
						preview: meta.preview,
						readFiles: meta.readFiles,
						modifiedFiles: meta.modifiedFiles,
					});
				}
			}
		} catch {
			// Ignore unreadable archive directory.
		}
	}

	const items = [...byEpoch.values()].sort((a, b) => (a.epoch ?? 0) - (b.epoch ?? 0));

	// 3. Linked parentSession file (e.g. forked session or session started from another session)
	if (parentSessionFile && existsSync(parentSessionFile)) {
		const parent = loadParentSessionTurns(parentSessionFile);
		if (parent && parent.turns.length > 0) {
			items.unshift({
				source: "parent",
				id: "parent",
				archivePath: parentSessionFile,
				createdAt: parent.createdAt,
				turnCount: parent.turns.length,
				userPromptCount: parent.turns.filter((t) => t.role === "user").length,
				hadImages: parent.turns.some((t) => t.hadImages === true),
				preview: buildEpochPreview(parent.turns),
				readFiles: [],
				modifiedFiles: [],
			});
		}
	}

	return items;
}

function loadTurnsForItem(item: EpochListItem): ArchivedTurn[] {
	if (item.source === "parent") {
		return loadParentSessionTurns(item.archivePath)?.turns ?? [];
	}
	return readArchivedEpochFile(item.archivePath)?.turns ?? [];
}

export function resolveTargetItems(items: EpochListItem[], selector?: string): EpochListItem[] {
	if (items.length === 0) return [];
	const key = (selector ?? "latest").trim().toLowerCase();
	if (key === "all") return items;
	if (key === "parent") return items.filter((item) => item.source === "parent");
	if (key === "latest" || key === "") {
		const epochs = items.filter((item) => item.source === "epoch");
		if (epochs.length > 0) return [epochs[epochs.length - 1]];
		return [items[items.length - 1]];
	}
	const numMatch = key.replace(/^#/, "").replace(/^epoch[-_\s]?/, "");
	const exact = items.find((item) => item.id === numMatch || item.id === key);
	return exact ? [exact] : [];
}

export function formatEpochList(items: EpochListItem[]): string {
	if (items.length === 0) {
		return "No archived previous agent epochs or parent session found for this session yet.";
	}
	const lines = [`Found ${items.length} previous agent session archive(s):`, ""];
	for (const item of items) {
		const label = item.source === "parent" ? `parent (${basename(item.archivePath)})` : `Epoch #${item.epoch}`;
		const tokPart = item.tokensBefore !== undefined ? `, ~${item.tokensBefore.toLocaleString()} tok before handoff` : "";
		const imgPart = item.hadImages ? ", contained images (stripped in readback)" : "";
		lines.push(`- **${label}** (${item.createdAt || "unknown time"}): ${item.turnCount} messages (${item.userPromptCount} user prompts)${tokPart}${imgPart}`);
		lines.push(`  Preview: ${item.preview}`);
		if (item.modifiedFiles.length > 0) {
			lines.push(`  Modified files: ${item.modifiedFiles.slice(0, 8).join(", ")}${item.modifiedFiles.length > 8 ? ` (+${item.modifiedFiles.length - 8} more)` : ""}`);
		}
		lines.push(`  File: ${item.archivePath}`);
	}
	return lines.join("\n");
}

function formatTurnBlock(
	label: string,
	turn: ArchivedTurn,
	maxCharsPerTurn: number,
): string {
	const roleTag = turn.role === "toolResult"
		? `toolResult(${turn.toolName ?? "tool"}${turn.isError ? ", ERROR" : ""})`
		: turn.role;
	const header = `[${label} · turn #${turn.index} · ${roleTag} · ${turn.timestamp}]`;
	const bodyParts: string[] = [];
	if (turn.toolCalls && turn.toolCalls.length > 0) {
		const calls = turn.toolCalls.map((call) => `${call.name}(${call.argumentsPreview})`).join("; ");
		bodyParts.push(`Tool calls: ${calls}`);
	}
	if (turn.text) {
		bodyParts.push(truncateText(turn.text, maxCharsPerTurn));
	}
	return `${header}\n${bodyParts.join("\n")}`;
}

export function readSessionArchive(
	items: EpochListItem[],
	options: {
		epoch?: string;
		offset?: number;
		limit?: number;
		includeToolOutputs?: boolean;
		maxCharsPerTurn?: number;
	} = {},
): string {
	const targets = resolveTargetItems(items, options.epoch);
	if (targets.length === 0) {
		return `Archive "${options.epoch ?? "latest"}" not found. Available: ${items.map((i) => i.id).join(", ") || "none"}.`;
	}
	const item = targets[targets.length - 1];
	const allTurns = loadTurnsForItem(item);
	const includeTools = options.includeToolOutputs === true;
	const filtered = includeTools ? allTurns : allTurns.filter((turn) => turn.role !== "toolResult");
	const offset = Math.max(1, Math.floor(options.offset ?? 1));
	const limit = Math.min(MAX_READ_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_READ_LIMIT)));
	const maxChars = Math.min(MAX_CHARS_PER_TURN_CAP, Math.max(200, Math.floor(options.maxCharsPerTurn ?? DEFAULT_MAX_CHARS_PER_TURN)));

	const label = item.source === "parent" ? "parent" : `epoch #${item.epoch}`;
	const slice = filtered.slice(offset - 1, offset - 1 + limit);
	if (slice.length === 0) {
		return `No turns in ${label} starting at offset ${offset} (total ${filtered.length} ${includeTools ? "turns" : "non-tool turns"}; ${allTurns.length} total).`;
	}

	const header = `Reading ${label} (showing ${offset}-${offset + slice.length - 1} of ${filtered.length} ${includeTools ? "all turns" : "non-tool turns"}; ${allTurns.length} total; pass includeToolOutputs=true for tool results):`;
	const blocks: string[] = [header, ""];
	let totalChars = header.length;

	for (const turn of slice) {
		const block = formatTurnBlock(label, turn, maxChars);
		if (totalChars + block.length > MAX_TOTAL_OUTPUT_CHARS && blocks.length > 2) {
			blocks.push(`... [stopped at output cap; continue with offset=${turn.index}]`);
			break;
		}
		blocks.push(block, "");
		totalChars += block.length + 2;
	}

	return blocks.join("\n").trimEnd();
}

export function searchSessionArchives(
	items: EpochListItem[],
	options: {
		query: string;
		epoch?: string;
		regex?: boolean;
		limit?: number;
		maxCharsPerTurn?: number;
	},
): string {
	const rawQuery = options.query.trim();
	if (!rawQuery) {
		return "Provide a non-empty search query.";
	}
	const targets = resolveTargetItems(items, options.epoch ?? "all");
	if (targets.length === 0) {
		return `Archive "${options.epoch ?? "all"}" not found. Available: ${items.map((i) => i.id).join(", ") || "none"}.`;
	}

	let matcher: (text: string) => number;
	if (options.regex) {
		try {
			const re = new RegExp(rawQuery, "i");
			matcher = (text: string) => {
				const match = re.exec(text);
				return match ? match.index : -1;
			};
		} catch (error) {
			return `Invalid regex "${rawQuery}": ${error instanceof Error ? error.message : String(error)}`;
		}
	} else {
		const needle = rawQuery.toLowerCase();
		matcher = (text: string) => text.toLowerCase().indexOf(needle);
	}

	const limit = Math.min(MAX_READ_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_READ_LIMIT)));
	const maxChars = Math.min(MAX_CHARS_PER_TURN_CAP, Math.max(200, Math.floor(options.maxCharsPerTurn ?? 800)));
	const hits: string[] = [];
	let totalChars = 0;

	for (const item of targets) {
		const label = item.source === "parent" ? "parent" : `epoch #${item.epoch}`;
		const turns = loadTurnsForItem(item);
		for (const turn of turns) {
			const toolText = turn.toolCalls?.map((c) => `${c.name} ${c.argumentsPreview}`).join(" ") ?? "";
			const searchable = `${turn.toolName ?? ""} ${toolText} ${turn.text}`;
			const matchIdx = matcher(searchable);
			if (matchIdx < 0) continue;

			const roleTag = turn.role === "toolResult" ? `toolResult(${turn.toolName ?? "tool"})` : turn.role;
			const snippetStart = Math.max(0, matchIdx - Math.floor(maxChars / 3));
			const snippet = searchable.slice(snippetStart, snippetStart + maxChars).trim();
			const prefix = snippetStart > 0 ? "..." : "";
			const suffix = snippetStart + maxChars < searchable.length ? "..." : "";
			const entry = `[${label} · turn #${turn.index} · ${roleTag} · ${turn.timestamp}]\n${prefix}${snippet}${suffix}`;
			if (totalChars + entry.length > MAX_TOTAL_OUTPUT_CHARS && hits.length > 0) {
				break;
			}
			hits.push(entry);
			totalChars += entry.length;
			if (hits.length >= limit) break;
		}
		if (hits.length >= limit) break;
	}

	if (hits.length === 0) {
		return `No matches for "${rawQuery}" across ${targets.length} archived epoch(s).`;
	}

	return [`Found ${hits.length} match(es) for "${rawQuery}":`, "", ...hits].join("\n\n");
}
