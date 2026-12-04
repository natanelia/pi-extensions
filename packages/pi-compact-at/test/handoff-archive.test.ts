import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	buildEpochPreview,
	extractEpochTurns,
	formatEpochList,
	HANDOFF_EPOCH_ENTRY_TYPE,
	listSessionArchives,
	readSessionArchive,
	saveEpochArchive,
	searchSessionArchives,
} from "../src/handoff-archive.ts";

test("archives epoch turns with base64 images stripped and supports list, read, and search", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-handoff-archive-"));
	t.after(async () => { await rm(dir, { recursive: true, force: true }); });

	const entries = [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-04T10:00:00.000Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Fix the billing parser for Gemini 4 Neon" },
					{ type: "image", mimeType: "image/png", data: "AAAA_SECRET_BASE64_IMAGE_BLOB" },
				],
				timestamp: 1764842400000,
			},
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-12-04T10:00:05.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Checking pricing table in src/cursor-model-pricing.ts." },
					{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/cursor-model-pricing.ts" } },
				],
				timestamp: 1764842405000,
			},
		},
		{
			type: "message",
			id: "t1",
			parentId: "a1",
			timestamp: "2026-12-04T10:00:06.000Z",
			message: {
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "DEFAULT_CURSOR_TOKEN_RATE_PER_MILLION = 0.25" }],
				timestamp: 1764842406000,
			},
		},
	] as unknown as SessionEntry[];

	const turns = extractEpochTurns(entries);
	assert.equal(turns.length, 3);
	assert.equal(turns[0].hadImages, true);
	assert.ok(!turns[0].text.includes("AAAA_SECRET_BASE64_IMAGE_BLOB"));
	assert.ok(turns[0].text.includes("[image omitted: image/png]"));
	assert.equal(turns[1].toolCalls?.[0]?.name, "read");

	const meta = saveEpochArchive(
		dir,
		{
			version: 1,
			epoch: 1,
			sessionId: "sess-123",
			createdAt: "2026-12-04T10:01:00.000Z",
			tokensBefore: 162_500,
			turnCount: turns.length,
			userPromptCount: 1,
			hadImages: true,
			preview: buildEpochPreview(turns),
			readFiles: ["src/cursor-model-pricing.ts"],
			modifiedFiles: ["src/model-discovery.ts"],
		},
		turns,
	);

	// Also create a linked parent session JSONL file
	const parentPath = join(dir, "parent-session.jsonl");
	await writeFile(
		parentPath,
		[
			JSON.stringify({ type: "session", version: 3, id: "parent-001", timestamp: "2026-12-04T09:00:00.000Z", cwd: dir }),
			JSON.stringify({
				type: "message",
				id: "p1",
				parentId: null,
				timestamp: "2026-12-04T09:00:10.000Z",
				message: { role: "user", content: "Parent session agreed on sentinel key ALPHA_42", timestamp: 1764838810000 },
			}),
		].join("\n") + "\n",
	);

	const branchWithBoundary = [
		...entries,
		{ type: "custom", id: "b1", parentId: "t1", timestamp: "2026-12-04T10:01:00.000Z", customType: HANDOFF_EPOCH_ENTRY_TYPE, data: meta },
		{ type: "compaction", id: "c1", parentId: "b1", timestamp: "2026-12-04T10:01:01.000Z", summary: "Handoff", firstKeptEntryId: "b1", tokensBefore: 162_500 },
	] as unknown as SessionEntry[];

	const items = listSessionArchives(dir, "sess-123", branchWithBoundary, parentPath);
	assert.equal(items.length, 2);
	assert.equal(items[0].source, "parent");
	assert.equal(items[1].source, "epoch");
	assert.equal(items[1].epoch, 1);

	const listed = formatEpochList(items);
	assert.ok(listed.includes("Epoch #1"));
	assert.ok(listed.includes("parent (parent-session.jsonl)"));

	// Read excludes toolResult by default, includes when requested
	const readConcise = readSessionArchive(items, { epoch: "1" });
	assert.ok(readConcise.includes("Fix the billing parser"));
	assert.ok(!readConcise.includes("DEFAULT_CURSOR_TOKEN_RATE_PER_MILLION"));

	const readWithTools = readSessionArchive(items, { epoch: "1", includeToolOutputs: true });
	assert.ok(readWithTools.includes("DEFAULT_CURSOR_TOKEN_RATE_PER_MILLION"));

	// Search across all epochs + parent session
	const searchEpoch = searchSessionArchives(items, { query: "TOKEN_RATE_PER_MILLION", epoch: "all" });
	assert.ok(searchEpoch.includes("epoch #1"));
	const searchParent = searchSessionArchives(items, { query: "ALPHA_42", epoch: "all" });
	assert.ok(searchParent.includes("parent"));
});
