import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { brief } from "./checkpoints.ts";
import type { HandoffEpochMeta } from "./handoff-archive.ts";

export const RECOVERY_FOOTER_MARKER = "[Recovery Handoff";

const MAX_SKILLS = 4;
const MAX_INSPECTED_FILES = 8;
const MAX_MODIFIED_FILES = 6;
const MAX_DISK_STATS = 30;
const MAX_FOOTER_CHARS = 1900;
const MTIME_TOLERANCE_MS = 50;

export interface CompactionInstructionOptions {
	cleanSlate: boolean;
	archiveEnabled?: boolean;
	hasPreviousSummary: boolean;
	focus?: string;
}

/**
 * Build concise, actionable compaction instructions passed to Pi's native summarizer
 * via ctx.compact({ customInstructions }). Adds zero extra model calls.
 */
export function buildCompactionInstructions(options: CompactionInstructionOptions): string {
	const lines: string[] = [
		options.cleanSlate
			? brief
			: "Produce an actionable resume checkpoint for continuing this task.",
		...(options.archiveEnabled ? ["If older turns are archived, exact text is available via read_previous_session."] : []),
		"Capture only high-signal state needed for the next correct action:",
		"1. Current goal and user corrections: state the latest active user goal; treat newer user corrections as authoritative and retire superseded requests.",
		"2. Constraints and pending asks: preserve hard constraints, invariants not to revert, and any unanswered user questions or pending asks.",
		"3. Active decision and failed approaches: state the current decision and list failed approaches/attempts with why they failed so dead ends are not retried.",
		"4. Verified results tied to inputs and locations: anchor findings and checks to exact repo-relative file paths, line ranges/symbols, or check inputs and outcomes. Distinguish observed evidence from user instructions and unverified guesses/hypotheses.",
		"5. Unresolved risks and next concrete action: note open risks/blockers and the exact immediate next concrete action.",
	];

	if (options.hasPreviousSummary) {
		lines.push(
			"6. Iterative carry-forward: merge recent changes with the prior summary, retire superseded conclusions and resolved failures, and drop obsolete noise only when demonstrably safe. Never hide an unresolved failure or drop an active constraint.",
		);
	}

	if (!options.cleanSlate) {
		lines.push(
			"Recent working messages and tool-call/result pairs remain verbatim below this summary; do not duplicate them verbatim.",
		);
	}

	lines.push("Never copy raw tool dumps or secret/credential values into the summary.");

	const focus = options.focus?.trim();
	if (focus) {
		lines.push("", "Focus for the next epoch:", focus, "(Prioritize this focus without dropping active constraints or unresolved failures.)");
	}

	return lines.join("\n");
}

type ReadCoverage = "full" | "partial" | "failed";
type FreshnessStatus = "unchanged" | "modified after read" | "changed on disk" | "missing on disk" | "modified in recent turns";

export interface FileEvidencePointer {
	displayPath: string;
	resolvedPath: string;
	coverage: ReadCoverage;
	ranges: string[];
	tsMs: number;
	isSkill: boolean;
	staleReason?: Exclude<FreshnessStatus, "unchanged">;
	order: number;
}

export interface ModifiedFilePointer {
	displayPath: string;
	resolvedPath: string;
	action: "edited" | "written";
	tsMs: number;
	staleReason?: "changed on disk" | "missing on disk" | "modified in recent turns";
	order: number;
}

export interface RecoveryPointerSnapshot {
	skills: FileEvidencePointer[];
	inspected: FileEvidencePointer[];
	modified: ModifiedFilePointer[];
	volatileChecks: number;
	failedChecks: number;
}

function normalizeToolPath(rawPath: string, cwd?: string): { displayPath: string; resolvedPath: string } {
	const cleaned = rawPath.trim().replace(/^@/, "");
	const expanded = cleaned === "~" ? homedir() : cleaned.startsWith("~/") || cleaned.startsWith("~" + sep) ? join(homedir(), cleaned.slice(2)) : cleaned;
	if (!cwd) {
		return { displayPath: cleaned, resolvedPath: expanded };
	}
	const resolvedPath = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	const rel = relative(cwd, resolvedPath);
	const insideCwd = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
	const displayPath = insideCwd ? rel.replace(/\\/g, "/") : cleaned;
	return { displayPath, resolvedPath };
}

function isSkillPath(path: string): boolean {
	return /(?:^|\/)SKILL\.md$/i.test(path) || /(?:^|\/)skills\/[^/]+\//i.test(path);
}

function parseEntryTimestampMs(entry: SessionEntry, msg?: Record<string, unknown>): number {
	if (msg && typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
		return msg.timestamp;
	}
	const parsed = Date.parse(entry.timestamp);
	return Number.isFinite(parsed) ? parsed : 0;
}

function extractResultMeta(content: unknown): { text: string; hasImage: boolean } {
	if (typeof content === "string") return { text: content, hasImage: false };
	if (!Array.isArray(content)) return { text: "", hasImage: false };
	const parts: string[] = [];
	let hasImage = false;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as { type?: unknown; text?: unknown };
		if (item.type === "text" && typeof item.text === "string") {
			parts.push(item.text);
		} else if (item.type === "image") {
			hasImage = true;
		}
	}
	return { text: parts.join("\n"), hasImage };
}

function inferReadCoverage(
	args: Record<string, unknown>,
	result: { isError: boolean; text: string; hasImage: boolean; firstLineExceedsLimit: boolean } | undefined,
): { coverage: ReadCoverage; range?: string } {
	if (!result || result.isError) {
		return { coverage: "failed" };
	}
	if (result.hasImage) {
		return { coverage: "partial", range: "image omitted" };
	}

	const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.floor(args.offset) : undefined;
	const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : undefined;

	// Inspect only structural truncation metadata from read output — never copy file text.
	const resultText = result.text;
	if (result.firstLineExceedsLimit || /^\[Line \d+ is [^\n]+, exceeds [^\n]+ limit\. Use bash:/i.test(resultText)) {
		return { coverage: "partial", range: "line exceeds read limit" };
	}
	const showingMatch = /\[Showing lines (\d+)-(\d+) of (\d+)/i.exec(resultText);
	if (showingMatch) {
		const start = Number(showingMatch[1]);
		const end = Number(showingMatch[2]);
		const total = Number(showingMatch[3]);
		if (start === 1 && end >= total) {
			return { coverage: "full" };
		}
		return { coverage: "partial", range: `L${start}-${end}/${total}` };
	}

	const hasMoreLines = /\[\d+ more lines in file/i.test(resultText) || /\[Output truncated/i.test(resultText);
	if ((offset !== undefined && offset > 1) || limit !== undefined || hasMoreLines) {
		const start = offset !== undefined && offset >= 1 ? offset : 1;
		const range = limit !== undefined && limit > 0 ? `L${start}-${start + limit - 1}` : `L${start}+`;
		return { coverage: "partial", range };
	}

	return { coverage: "full" };
}

function checkDiskFreshness(
	resolvedPath: string,
	tsMs: number,
	statFn: typeof statSync,
): "changed on disk" | "missing on disk" | undefined {
	if (!resolvedPath || tsMs <= 0) return undefined;
	try {
		const st = statFn(resolvedPath);
		if (st.mtimeMs > tsMs + MTIME_TOLERANCE_MS) {
			return "changed on disk";
		}
		return undefined;
	} catch {
		return "missing on disk";
	}
}

function collectOmittedEntryIds(branchEntries: readonly SessionEntry[]): Set<string> {
	const omitted = new Set<string>();
	for (const raw of branchEntries) {
		const entry = raw as unknown as { type?: string; targetId?: unknown; replacement?: unknown };
		if (entry.type !== "context_edit" || typeof entry.targetId !== "string") continue;
		if (entry.replacement === null) {
			omitted.add(entry.targetId);
		} else {
			omitted.delete(entry.targetId);
		}
	}
	return omitted;
}

/**
 * Derive branch-scoped, live-freshness recovery pointers strictly from active branch entries.
 * Copies zero raw tool output text and zero secret values, and persists nothing new to disk.
 */
export function collectRecoveryPointers(
	branchEntries: readonly SessionEntry[],
	cwd?: string,
	statFn: typeof statSync = statSync,
): RecoveryPointerSnapshot | undefined {
	let latestCompactionIdx = -1;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		if (branchEntries[i]?.type === "compaction") {
			latestCompactionIdx = i;
			break;
		}
	}
	if (latestCompactionIdx < 0) {
		return undefined;
	}

	const compaction = branchEntries[latestCompactionIdx] as SessionEntry & { firstKeptEntryId?: string };
	let cutIdx = latestCompactionIdx;
	if (typeof compaction.firstKeptEntryId === "string" && compaction.firstKeptEntryId.length > 0) {
		const found = branchEntries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
		if (found >= 0 && found < latestCompactionIdx) {
			cutIdx = found;
		}
	}

	const omittedIds = collectOmittedEntryIds(branchEntries);

	// Index toolResult metadata by toolCallId across the branch (structural metadata only).
	const toolResultsById = new Map<string, { isError: boolean; text: string; hasImage: boolean; firstLineExceedsLimit: boolean; tsMs: number }>();
	for (const entry of branchEntries) {
		if (entry.type !== "message" || omittedIds.has(entry.id)) continue;
		const msg = entry.message as unknown as Record<string, unknown>;
		if (msg.role !== "toolResult" || typeof msg.toolCallId !== "string") continue;
		const { text, hasImage } = extractResultMeta(msg.content);
		const details = msg.details as { truncation?: { firstLineExceedsLimit?: boolean } } | undefined;
		toolResultsById.set(msg.toolCallId, {
			isError: msg.isError === true,
			text,
			hasImage,
			firstLineExceedsLimit: details?.truncation?.firstLineExceedsLimit === true,
			tsMs: parseEntryTimestampMs(entry, msg),
		});
	}

	const inspectedByKey = new Map<string, FileEvidencePointer & { observedRanges?: { range: string; tsMs: number }[] }>();
	const modifiedByKey = new Map<string, ModifiedFilePointer>();
	let volatileChecks = 0;
	let failedChecks = 0;
	let seq = 0;

	// 1. Scan summarized span [0 .. cutIdx)
	for (let i = 0; i < cutIdx; i++) {
		const entry = branchEntries[i];
		if (entry.type !== "message" || omittedIds.has(entry.id)) continue;
		const msg = entry.message as unknown as Record<string, unknown>;
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const assistantTs = parseEntryTimestampMs(entry, msg);

		for (const block of msg.content) {
			if (!block || typeof block !== "object") continue;
			const item = block as Record<string, unknown>;
			if (item.type !== "toolCall") continue;
			const name = typeof item.name === "string" ? item.name : "";
			const id = typeof item.id === "string" ? item.id : "";
			const args = (item.arguments && typeof item.arguments === "object" ? item.arguments : {}) as Record<string, unknown>;
			const res = id ? toolResultsById.get(id) : undefined;
			const tsMs = res?.tsMs || assistantTs;

			if (name === "read" && typeof args.path === "string" && args.path.trim()) {
				const { displayPath, resolvedPath } = normalizeToolPath(args.path, cwd);
				const key = resolvedPath || displayPath;
				const { coverage, range } = inferReadCoverage(args, res);
				const prev = inspectedByKey.get(key);
				seq++;
				if (coverage === "failed") {
					if (!prev || prev.coverage === "failed") {
						inspectedByKey.set(key, {
							displayPath,
							resolvedPath,
							coverage: "failed",
							ranges: [],
							tsMs,
							isSkill: isSkillPath(displayPath),
							order: seq,
						});
					}
				} else if (coverage === "full") {
					inspectedByKey.set(key, {
						displayPath,
						resolvedPath,
						coverage: "full",
						ranges: [],
						tsMs,
						isSkill: isSkillPath(displayPath),
						order: seq,
					});
				} else {
					const previousRanges = prev?.coverage === "partial" && !prev.staleReason ? prev.observedRanges ?? [] : [];
					const observedRanges = range ? [...previousRanges.filter(value => value.range !== range).slice(-1), { range, tsMs }] : [];
					inspectedByKey.set(key, {
						displayPath,
						resolvedPath,
						coverage: "partial",
						ranges: observedRanges.map(value => value.range),
						observedRanges,
						tsMs: Math.min(tsMs, ...observedRanges.map(value => value.tsMs)),
						isSkill: isSkillPath(displayPath),
						order: seq,
					});
				}
			} else if ((name === "edit" || name === "write") && typeof args.path === "string" && args.path.trim()) {
				if (!res || res.isError) continue;
				const { displayPath, resolvedPath } = normalizeToolPath(args.path, cwd);
				const key = resolvedPath || displayPath;
				seq++;
				modifiedByKey.set(key, {
					displayPath,
					resolvedPath,
					action: name === "write" ? "written" : "edited",
					tsMs,
					order: seq,
				});
				const prevRead = inspectedByKey.get(key);
				if (prevRead && prevRead.coverage !== "failed") {
					prevRead.staleReason = "modified after read";
					prevRead.order = seq;
				}
			} else if (name === "bash") {
				volatileChecks++;
				if (res?.isError) failedChecks++;
			}
		}
	}

	// 2. Scan post-cut span [cutIdx .. end) ONLY to flag summarized pointers mutated in recent turns.
	for (let i = cutIdx; i < branchEntries.length; i++) {
		const entry = branchEntries[i];
		if (entry.type !== "message" || omittedIds.has(entry.id)) continue;
		const msg = entry.message as unknown as Record<string, unknown>;
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (!block || typeof block !== "object") continue;
			const item = block as Record<string, unknown>;
			if (item.type !== "toolCall") continue;
			const name = typeof item.name === "string" ? item.name : "";
			if (name !== "edit" && name !== "write") continue;
			const id = typeof item.id === "string" ? item.id : "";
			const res = id ? toolResultsById.get(id) : undefined;
			if (!res || res.isError) continue;
			const args = (item.arguments && typeof item.arguments === "object" ? item.arguments : {}) as Record<string, unknown>;
			if (typeof args.path !== "string" || !args.path.trim()) continue;
			const { displayPath, resolvedPath } = normalizeToolPath(args.path, cwd);
			const key = resolvedPath || displayPath;
			const prevRead = inspectedByKey.get(key);
			if (prevRead && prevRead.coverage !== "failed") {
				prevRead.staleReason = "modified in recent turns";
			}
			const prevMod = modifiedByKey.get(key);
			if (prevMod) {
				prevMod.staleReason = "modified in recent turns";
			}
		}
	}

	let statBudget = MAX_DISK_STATS;
	const checked = (pointer: FileEvidencePointer | ModifiedFilePointer): boolean => {
		if (pointer.staleReason || ("coverage" in pointer && pointer.coverage === "failed")) return true;
		if (statBudget <= 0 || pointer.tsMs <= 0 || (!cwd && !isAbsolute(pointer.resolvedPath))) return false;
		statBudget--;
		pointer.staleReason = checkDiskFreshness(pointer.resolvedPath, pointer.tsMs, statFn);
		return true;
	};
	const allInspected = [...inspectedByKey.values()].sort((a, b) => b.order - a.order).filter(checked);
	const allModified = [...modifiedByKey.values()].sort((a, b) => b.order - a.order).filter(checked);

	const prioritySort = (a: FileEvidencePointer, b: FileEvidencePointer) => {
		const rank = (p: FileEvidencePointer) =>
			p.staleReason ? 3 : p.coverage === "failed" ? 2 : p.coverage === "partial" ? 1 : 0;
		const diff = rank(b) - rank(a);
		return diff !== 0 ? diff : b.order - a.order;
	};

	allModified.sort((a, b) => {
		const rankDiff = (b.staleReason ? 1 : 0) - (a.staleReason ? 1 : 0);
		return rankDiff !== 0 ? rankDiff : b.order - a.order;
	});

	const skills = allInspected.filter((p) => p.isSkill).sort(prioritySort);
	const inspected = allInspected.filter((p) => !p.isSkill).sort(prioritySort);

	return {
		skills,
		inspected,
		modified: allModified,
		volatileChecks,
		failedChecks,
	};
}

function formatEvidenceLine(ptr: FileEvidencePointer): string {
	if (ptr.coverage === "failed") {
		return `- ${ptr.displayPath} [read FAILED -> no evidence]`;
	}
	const scope = ptr.coverage === "full" ? "full" : `partial${ptr.ranges.length > 0 ? " " + ptr.ranges.join(", ") : ""}`;
	if (ptr.staleReason) {
		return `- ${ptr.displayPath} [${scope}, STALE: ${ptr.staleReason} -> refresh before relying]`;
	}
	if (ptr.coverage === "partial") {
		return `- ${ptr.displayPath} [${scope}, unchanged -> refresh other ranges if needed]`;
	}
	return `- ${ptr.displayPath} [full, unchanged]`;
}

function formatModifiedLine(mod: ModifiedFilePointer): string {
	if (mod.staleReason) {
		return `- ${mod.displayPath} [${mod.action}, STALE: ${mod.staleReason} -> refresh before relying]`;
	}
	return `- ${mod.displayPath} [${mod.action}, unchanged since edit]`;
}

export interface RecoveryFooterOptions {
	meta?: HandoffEpochMeta;
	includeArchiveHeader: boolean;
}

/**
 * Format a strictly bounded, cache-stable recovery handoff block for attachment
 * to the compactionSummary message via the non-destructive context hook.
 */
export function formatRecoveryHandoffFooter(
	snapshot: RecoveryPointerSnapshot | undefined,
	options: RecoveryFooterOptions,
): string | undefined {
	const meta = options.meta;
	const hasPointers = Boolean(
		snapshot &&
			(snapshot.skills.length > 0 ||
				snapshot.inspected.length > 0 ||
				snapshot.modified.length > 0 ||
				snapshot.volatileChecks > 0),
	);
	if (!meta && !hasPointers) {
		return undefined;
	}

	const lines: string[] = [];
	if (meta && options.includeArchiveHeader) {
		const readCount = Array.isArray(meta.readFiles) ? meta.readFiles.length : 0;
		const modCount = Array.isArray(meta.modifiedFiles) ? meta.modifiedFiles.length : 0;
		lines.push(`[Archived Epoch #${meta.epoch} -> ${meta.archivePath} (${readCount} files already inspected, ${modCount} modified)]`);
	}
	lines.push(`${RECOVERY_FOOTER_MARKER}${meta ? ` · Epoch #${meta.epoch}` : ""}]`);
	lines.push(
		"Reuse rules: A listed path or prior read alone is not evidence. Do not bulk re-read files already listed above when summary/kept-tail facts are sufficient, scope matches, and status is unchanged; refresh only the needed range or check if partial, failed, changed/stale, missing from summary, or volatile (tests, git, runtime status). Call read_previous_session only if an exact archived snippet is needed.",
	);

	if (snapshot) {
		if (snapshot.skills.length > 0) {
			lines.push("Loaded skills:");
			for (const s of snapshot.skills.slice(0, MAX_SKILLS)) {
				lines.push(formatEvidenceLine(s));
			}
			if (snapshot.skills.length > MAX_SKILLS) {
				lines.push(`- (+${snapshot.skills.length - MAX_SKILLS} more skills omitted)`);
			}
		}

		if (snapshot.inspected.length > 0) {
			lines.push("Inspected files (summarized span):");
			for (const f of snapshot.inspected.slice(0, MAX_INSPECTED_FILES)) {
				lines.push(formatEvidenceLine(f));
			}
			if (snapshot.inspected.length > MAX_INSPECTED_FILES) {
				lines.push(`- (+${snapshot.inspected.length - MAX_INSPECTED_FILES} more inspected files omitted)`);
			}
		}

		if (snapshot.modified.length > 0) {
			lines.push("Modified files:");
			for (const m of snapshot.modified.slice(0, MAX_MODIFIED_FILES)) {
				lines.push(formatModifiedLine(m));
			}
			if (snapshot.modified.length > MAX_MODIFIED_FILES) {
				lines.push(`- (+${snapshot.modified.length - MAX_MODIFIED_FILES} more modified files omitted)`);
			}
		}

		if (snapshot.volatileChecks > 0) {
			const failPart = snapshot.failedChecks > 0 ? ` (${snapshot.failedChecks} failed)` : "";
			lines.push(
				`Volatile checks: ${snapshot.volatileChecks} command/status check(s) in summarized span${failPart} -> re-run to verify live state.`,
			);
		}
	}

	const joined = lines.join("\n");
	if (joined.length <= MAX_FOOTER_CHARS) {
		return joined;
	}
	const suffix = "\n... [recovery handoff capped]";
	return joined.slice(0, MAX_FOOTER_CHARS - suffix.length).trimEnd() + suffix;
}
