import assert from "node:assert/strict";
import { test } from "node:test";
import { checkpoints } from "../src/checkpoints.ts";

test("progress checks are sparse and restart on a new task", () => {
	const progress = checkpoints();
	const turns = () => Array.from({ length: 75 }, (_, i) => progress.advance(null) && i + 1).filter(Boolean);
	assert.deepEqual(turns(), [15, 30, 50]);
	progress.newPrompt();
	assert.deepEqual(turns(), [15, 30, 50]);
});

test("context milestones fire once per epoch, including jumps and coincident turns", () => {
	const progress = checkpoints();
	for (let i = 0; i < 14; i++) assert.equal(progress.advance(79_999), undefined);
	const coincident = progress.advance(80_000)!;
	assert.match(coincident, /checkpoint/);
	assert.match(coincident, /Turn 15:/);
	progress.newPrompt();
	assert.equal(progress.advance(109_999), undefined);
	assert.match(progress.advance(110_000)!, /handoff/);
	assert.equal(progress.advance(90_000), undefined);
	assert.equal(progress.advance(120_000), undefined);
	const next = checkpoints();
	assert.match(next.advance(125_000)!, /handoff/);
	assert.equal(next.advance(82_000), undefined);
});
