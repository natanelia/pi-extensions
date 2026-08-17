import assert from "node:assert/strict";
import { test } from "node:test";

import {
	hasCrossedCompactionThreshold,
	POST_COMPACTION_TOKEN_SENTINEL,
} from "../src/threshold.ts";

test("treats the first sample over the threshold as a crossing", () => {
	assert.equal(hasCrossedCompactionThreshold(128_001, 128_000, undefined), true);
	assert.equal(hasCrossedCompactionThreshold(128_001, 128_000, null), true);
});

test("does not compact while remaining above the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(150_000, 128_000, 200_000), false);
	assert.equal(hasCrossedCompactionThreshold(150_000, 128_000, 128_001), false);
	assert.equal(
		hasCrossedCompactionThreshold(150_000, 128_000, POST_COMPACTION_TOKEN_SENTINEL),
		false,
	);
});

test("compacts again only after dropping to or below the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(100_000, 128_000, POST_COMPACTION_TOKEN_SENTINEL), false);
	assert.equal(hasCrossedCompactionThreshold(128_001, 128_000, 100_000), true);
	assert.equal(hasCrossedCompactionThreshold(128_001, 128_000, 128_000), true);
});

test("ignores samples that stay at or below the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(128_000, 128_000, undefined), false);
	assert.equal(hasCrossedCompactionThreshold(1, 128_000, undefined), false);
});
