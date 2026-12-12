import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { brief } from "../src/checkpoints.ts";
import {
	buildCompactionInstructions,
	collectRecoveryPointers,
	formatRecoveryHandoffFooter,
	RECOVERY_FOOTER_MARKER,
} from "../src/recovery.ts";

function makeMsgEntry(id: string, parentId: string | null, timestamp: string, message: Record<string, unknown>): SessionEntry {
	return { type: "message", id, parentId, timestamp, message } as unknown as SessionEntry;
}

test("buildCompactionInstructions requests actionable resume state, carry-forward, and explicit focus", () => {
	const autoFirst = buildCompactionInstructions({ cleanSlate: false, hasPreviousSummary: false });
	assert.match(autoFirst, /user corrections/i);
	assert.match(autoFirst, /pending asks/i);
	assert.match(autoFirst, /failed approaches/i);
	assert.match(autoFirst, /distinguish observed evidence from user instructions and unverified guesses/i);
	assert.match(autoFirst, /unresolved risks/i);
	assert.match(autoFirst, /next concrete action/i);
	assert.match(autoFirst, /never copy raw tool dumps or secret/i);
	assert.match(autoFirst, /remain verbatim below this summary/i);
	assert.ok(!autoFirst.includes("Iterative carry-forward"));

	const autoRepeat = buildCompactionInstructions({ cleanSlate: false, hasPreviousSummary: true });
	assert.match(autoRepeat, /Iterative carry-forward/i);
	assert.match(autoRepeat, /retire superseded conclusions/i);
	assert.match(autoRepeat, /Never hide an unresolved failure or drop an active constraint/i);

	const handoffWithFocus = buildCompactionInstructions({
		cleanSlate: true,
		hasPreviousSummary: true,
		focus: "Keep migration rollback invariants",
	});
	assert.ok(handoffWithFocus.startsWith(brief));
	assert.ok(handoffWithFocus.includes("Focus for the next epoch:\nKeep migration rollback invariants"));
	assert.ok(!handoffWithFocus.includes("remain verbatim below this summary"));
});

test("collectRecoveryPointers distinguishes full, partial, failed, missing-result, image, stale, and volatile state without leaking secrets", () => {
	const cwd = "/repo";
	const t1 = 1_765_000_000_000;
	const t2 = t1 + 1000;
	const t3 = t1 + 2000;
	const SECRET = "sk-live-secret-9999-DO-NOT-COPY";
	const RAW_TEXT = "RAW_TOOL_OUTPUT_MUST_NOT_APPEAR";

	const entries: SessionEntry[] = [
		makeMsgEntry("a1", null, new Date(t1).toISOString(), {
			role: "assistant",
			timestamp: t1,
			content: [
				{ type: "toolCall", id: "r-skill", name: "read", arguments: { path: "skills/perf/SKILL.md" } },
				{ type: "toolCall", id: "r-full", name: "read", arguments: { path: "src/fresh.ts" } },
				{ type: "toolCall", id: "r-changed", name: "read", arguments: { path: "src/changed.ts" } },
				{ type: "toolCall", id: "r-partial", name: "read", arguments: { path: "src/big.ts", offset: 1, limit: 25 } },
				{ type: "toolCall", id: "r-failed", name: "read", arguments: { path: "src/missing.ts" } },
				{ type: "toolCall", id: "r-nores", name: "read", arguments: { path: "src/aborted.ts" } },
				{ type: "toolCall", id: "r-img", name: "read", arguments: { path: "docs/ui.png" } },
				{ type: "toolCall", id: "r-mod-after", name: "read", arguments: { path: "src/edited.ts" } },
				{ type: "toolCall", id: "e-mod-after", name: "edit", arguments: { path: "src/edited.ts", oldText: "a", newText: "b" } },
				{ type: "toolCall", id: "b-fail", name: "bash", arguments: { command: "API_KEY=" + SECRET + " npm test" } },
				{ type: "toolCall", id: "r-omitted", name: "read", arguments: { path: "src/omitted.ts" } },
			],
		}),
		makeMsgEntry("tr1", "a1", new Date(t1 + 100).toISOString(), { role: "toolResult", toolCallId: "r-skill", toolName: "read", isError: false, timestamp: t1 + 100, content: [{ type: "text", text: RAW_TEXT }] }),
		makeMsgEntry("tr2", "tr1", new Date(t1 + 100).toISOString(), { role: "toolResult", toolCallId: "r-full", toolName: "read", isError: false, timestamp: t1 + 100, content: [{ type: "text", text: RAW_TEXT + SECRET }] }),
		makeMsgEntry("tr3", "tr2", new Date(t1 + 100).toISOString(), { role: "toolResult", toolCallId: "r-changed", toolName: "read", isError: false, timestamp: t1 + 100, content: [{ type: "text", text: "v1" }] }),
		makeMsgEntry("tr4", "tr3", new Date(t1 + 100).toISOString(), { role: "toolResult", toolCallId: "r-partial", toolName: "read", isError: false, timestamp: t1 + 100, content: [{ type: "text", text: "lines\n[95 more lines in file. Use offset=26 to continue.]" }] }),
		makeMsgEntry("tr5", "tr4", new Date(t1 + 100).toISOString(), { role: "toolResult", toolCallId: "r-failed", toolName: "read", isError: true, timestamp: t1 + 100, content: [{ type: "text", text: "ENOENT" }] }),
		makeMsgEntry("tr6", "tr5", new Date(t1 + 100).toISOString(), { role: "toolResult", toolCallId: "r-img", toolName: "read", isError: false, timestamp: t1 + 100, content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }),
		makeMsgEntry("tr7", "tr6", new Date(t1 + 100).toISOString(), { role: "toolResult", toolCallId: "r-mod-after", toolName: "read", isError: false, timestamp: t1 + 100, content: [{ type: "text", text: "a" }] }),
		makeMsgEntry("tr8", "tr7", new Date(t1 + 150).toISOString(), { role: "toolResult", toolCallId: "e-mod-after", toolName: "edit", isError: false, timestamp: t1 + 150, content: [{ type: "text", text: "ok" }] }),
		makeMsgEntry("tr9", "tr8", new Date(t1 + 160).toISOString(), { role: "toolResult", toolCallId: "b-fail", toolName: "bash", isError: true, timestamp: t1 + 160, content: [{ type: "text", text: SECRET + RAW_TEXT }] }),
		makeMsgEntry("tr-omit", "tr9", new Date(t1 + 170).toISOString(), { role: "toolResult", toolCallId: "r-omitted", toolName: "read", isError: false, timestamp: t1 + 170, content: [{ type: "text", text: "secret" }] }),
		{ type: "context_edit", id: "ce1", parentId: "tr-omit", timestamp: new Date(t1 + 180).toISOString(), targetId: "tr-omit", replacement: null } as unknown as SessionEntry,
		// Kept tail starts at u2 and edits src/fresh.ts
		makeMsgEntry("u2", "ce1", new Date(t2).toISOString(), { role: "user", timestamp: t2, content: "Edit fresh.ts" }),
		makeMsgEntry("a2", "u2", new Date(t3).toISOString(), {
			role: "assistant",
			timestamp: t3,
			content: [{ type: "toolCall", id: "e-tail", name: "edit", arguments: { path: "src/fresh.ts", oldText: "1", newText: "2" } }],
		}),
		makeMsgEntry("tr-tail", "a2", new Date(t3 + 50).toISOString(), { role: "toolResult", toolCallId: "e-tail", toolName: "edit", isError: false, timestamp: t3 + 50, content: [{ type: "text", text: "ok" }] }),
		{
			type: "compaction",
			id: "cmp1",
			parentId: "tr-tail",
			timestamp: new Date(t3 + 100).toISOString(),
			summary: "Summary",
			firstKeptEntryId: "u2",
			tokensBefore: 120000,
		} as unknown as SessionEntry,
	];

	const fakeStat = ((path: string) => {
		if (path.endsWith("/src/changed.ts")) return { mtimeMs: t1 + 60_000 };
		if (path.endsWith("/src/missing.ts")) throw new Error("ENOENT");
		return { mtimeMs: t1 - 5_000 };
	}) as unknown as typeof import("node:fs").statSync;

	const snapshot = collectRecoveryPointers(entries, cwd, fakeStat);
	assert.ok(snapshot);
	assert.equal(snapshot.skills.length, 1);
	assert.equal(snapshot.skills[0].displayPath, "skills/perf/SKILL.md");
	assert.equal(snapshot.skills[0].coverage, "full");
	assert.equal(snapshot.skills[0].staleReason, undefined);

	const byPath = new Map(snapshot.inspected.map((p) => [p.displayPath, p]));
	assert.equal(byPath.get("src/fresh.ts")?.staleReason, "modified in recent turns");
	assert.equal(byPath.get("src/changed.ts")?.staleReason, "changed on disk");
	assert.equal(byPath.get("src/big.ts")?.coverage, "partial");
	assert.deepEqual(byPath.get("src/big.ts")?.ranges, ["L1-25"]);
	assert.equal(byPath.get("src/missing.ts")?.coverage, "failed");
	assert.equal(byPath.get("src/aborted.ts")?.coverage, "failed");
	assert.equal(byPath.get("src/omitted.ts")?.coverage, "failed");
	assert.equal(byPath.get("docs/ui.png")?.coverage, "partial");
	assert.deepEqual(byPath.get("docs/ui.png")?.ranges, ["image omitted"]);
	assert.equal(byPath.get("src/edited.ts")?.staleReason, "modified after read");
	assert.equal(snapshot.volatileChecks, 1);
	assert.equal(snapshot.failedChecks, 1);

	const footer = formatRecoveryHandoffFooter(snapshot, { includeArchiveHeader: false });
	assert.ok(footer);
	assert.ok(footer.includes(RECOVERY_FOOTER_MARKER));
	assert.ok(!footer.includes(SECRET), "footer must never contain secrets");
	assert.ok(!footer.includes(RAW_TEXT), "footer must never contain raw tool text");
	assert.ok(footer.includes("skills/perf/SKILL.md [full, unchanged]"));
	assert.ok(footer.includes("src/changed.ts [full, STALE: changed on disk -> refresh before relying]"));
	assert.ok(footer.includes("src/big.ts [partial L1-25, unchanged -> refresh other ranges if needed]"));
	assert.ok(footer.includes("src/missing.ts [read FAILED -> no evidence]"));
	assert.ok(footer.includes("src/aborted.ts [read FAILED -> no evidence]"));
	assert.ok(footer.includes("Volatile checks: 1 command/status check(s) in summarized span (1 failed)"));
});

test("formatRecoveryHandoffFooter stays strictly bounded and branch-isolated with many files", () => {
	const t1 = 1_765_000_000_000;
	const toolCalls = Array.from({ length: 35 }, (_, i) => ({
		type: "toolCall",
		id: "r-" + i,
		name: "read",
		arguments: { path: "packages/service/src/module-with-long-name-" + i + ".ts" },
	}));
	const branchA: SessionEntry[] = [
		makeMsgEntry("a1", null, new Date(t1).toISOString(), { role: "assistant", timestamp: t1, content: toolCalls }),
		...toolCalls.map((tc, i) =>
			makeMsgEntry("tr-" + i, "a1", new Date(t1 + 10).toISOString(), {
				role: "toolResult",
				toolCallId: tc.id,
				toolName: "read",
				isError: false,
				timestamp: t1 + 10,
				content: [{ type: "text", text: "ok" }],
			}),
		),
		{ type: "compaction", id: "cmpA", parentId: "tr-34", timestamp: new Date(t1 + 100).toISOString(), summary: "A", firstKeptEntryId: "cmpA", tokensBefore: 100000 } as unknown as SessionEntry,
	];

	const branchB: SessionEntry[] = [
		makeMsgEntry("b1", null, new Date(t1).toISOString(), {
			role: "assistant",
			timestamp: t1,
			content: [{ type: "toolCall", id: "rb-1", name: "read", arguments: { path: "src/only-on-branch-b.ts" } }],
		}),
		makeMsgEntry("trb-1", "b1", new Date(t1 + 10).toISOString(), {
			role: "toolResult",
			toolCallId: "rb-1",
			toolName: "read",
			isError: false,
			timestamp: t1 + 10,
			content: [{ type: "text", text: "ok" }],
		}),
		{ type: "compaction", id: "cmpB", parentId: "trb-1", timestamp: new Date(t1 + 100).toISOString(), summary: "B", firstKeptEntryId: "cmpB", tokensBefore: 100000 } as unknown as SessionEntry,
	];

	const fakeStat = (() => ({ mtimeMs: t1 - 1000 })) as unknown as typeof import("node:fs").statSync;
	const snapA = collectRecoveryPointers(branchA, "/repo-a", fakeStat);
	const snapB = collectRecoveryPointers(branchB, "/repo-b", fakeStat);
	assert.equal(snapA?.inspected.length, 30, "omit unchecked reads rather than reporting them unchanged");
	const footerA = formatRecoveryHandoffFooter(snapA, { includeArchiveHeader: false })!;
	const footerB = formatRecoveryHandoffFooter(snapB, { includeArchiveHeader: false })!;

	assert.ok(footerA.length <= 1900, "expected footer <= 1900 chars, got " + footerA.length);
	assert.match(footerA, /\(\+\d+ more inspected files omitted\)/);
	assert.ok(footerB.includes("src/only-on-branch-b.ts"));
	assert.ok(!footerB.includes("module-with-long-name"), "separate branch/cwd must not inherit pointers");
});

function snapshotReads(reads: { path: string; text: string; offset?: number; limit?: number }[], statFn: typeof import("node:fs").statSync) {
	const entries = reads.flatMap(({text, ...args}, i) => {
		const timestamp = 10_000 + i * 2000;
		return [
			makeMsgEntry("a" + i, null, new Date(timestamp).toISOString(), { role: "assistant", timestamp, content: [{ type: "toolCall", id: "r" + i, name: "read", arguments: args }] }),
			makeMsgEntry("t" + i, "a" + i, new Date(timestamp).toISOString(), { role: "toolResult", toolCallId: "r" + i, content: [{ type: "text", text }] }),
		];
	});
	entries.push({ type: "compaction", id: "cmp", parentId: entries.at(-1)!.id, timestamp: new Date(20_000).toISOString(), summary: "test", firstKeptEntryId: "cmp", tokensBefore: 200_000 });
	return collectRecoveryPointers(entries, process.cwd(), statFn)!.inspected[0];
}

test("does not promise archived reads in compact-only mode", () => {
	assert.doesNotMatch(buildCompactionInstructions({ cleanSlate: false, hasPreviousSummary: false }), /read_previous_session/);
	assert.match(buildCompactionInstructions({ cleanSlate: false, hasPreviousSummary: false, archiveEnabled: true }), /read_previous_session/);
});

test("checks a home-relative read at the home path", () => {
	const observed: string[] = [];
	const stat = ((path: string) => { observed.push(path); return { mtimeMs: 9000 }; }) as unknown as typeof import("node:fs").statSync;
	snapshotReads([{path: "~/fixture.txt", text: "fixture"}], stat);
	assert.deepEqual(observed, [join(homedir(), "fixture.txt")]);
});

test("does not mark a native overlong-line result as a full read", async () => {
	const p = import.meta.filename;
	const tool = createReadTool(process.cwd(), {operations: {access: async () => {}, readFile: async () => Buffer.from("a".repeat(52_000))}});
	const native = await tool.execute("fixture", {path: p});
	assert.equal(native.details?.truncation?.firstLineExceedsLimit, true);
	const output = native.content[0];
	assert.ok(output?.type === "text");
	const stat = (() => ({ mtimeMs: 9000 })) as unknown as typeof import("node:fs").statSync;
	assert.equal(snapshotReads([{path: p, text: output.text}], stat).coverage, "partial");
});

test("a later partial read does not refresh a retained earlier range", () => {
	const reads = [1, 11].map(offset => ({path: "fixture.txt", text: "fixture", offset, limit: 10}));
	const stat = (() => ({ mtimeMs: 11_000 })) as unknown as typeof import("node:fs").statSync;
	assert.equal(snapshotReads(reads, stat).staleReason, "changed on disk");
	const latest = snapshotReads([...reads, { ...reads[0], offset: 21 }], stat);
	assert.deepEqual(latest.ranges, ["L11-20", "L21-30"]);
	assert.equal(latest.staleReason, undefined);
});

test("truncates the entire footer at the documented length", () => {
	const meta = { epoch: 1, archivePath: "a".repeat(2000) } as Parameters<typeof formatRecoveryHandoffFooter>[1]["meta"];
	const footer = formatRecoveryHandoffFooter(undefined, { meta, includeArchiveHeader: true })!;
	assert.match(footer, /recovery handoff capped/);
	assert.ok(footer.length <= 1900, "footer length: " + footer.length);
});
