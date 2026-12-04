import assert from "node:assert/strict";
import { test } from "node:test";

import {
	hasCrossedCompactionThreshold,
	POST_COMPACTION_TOKEN_SENTINEL,
} from "../src/threshold.ts";

test("treats the first sample over the threshold as a crossing", () => {
	assert.equal(hasCrossedCompactionThreshold(200_001, 200_000, undefined), true);
	assert.equal(hasCrossedCompactionThreshold(200_001, 200_000, null), true);
});

test("does not compact while remaining above the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(220_000, 200_000, 250_000), false);
	assert.equal(hasCrossedCompactionThreshold(220_000, 200_000, 200_001), false);
	assert.equal(
		hasCrossedCompactionThreshold(220_000, 200_000, POST_COMPACTION_TOKEN_SENTINEL),
		false,
	);
});

test("compacts again only after dropping to or below the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(150_000, 200_000, POST_COMPACTION_TOKEN_SENTINEL), false);
	assert.equal(hasCrossedCompactionThreshold(200_001, 200_000, 150_000), true);
	assert.equal(hasCrossedCompactionThreshold(200_001, 200_000, 200_000), true);
});

test("ignores samples that stay at or below the threshold", () => {
	assert.equal(hasCrossedCompactionThreshold(200_000, 200_000, undefined), false);
	assert.equal(hasCrossedCompactionThreshold(1, 200_000, undefined), false);
});
