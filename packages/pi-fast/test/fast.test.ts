import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveFastMode } from "../src/index.ts";

test("selecting /fast without an argument toggles fast mode", () => {
	assert.equal(resolveFastMode(false, ""), true);
	assert.equal(resolveFastMode(true, ""), false);
});

test("explicit on and off arguments remain idempotent", () => {
	assert.equal(resolveFastMode(false, "on"), true);
	assert.equal(resolveFastMode(true, "on"), true);
	assert.equal(resolveFastMode(false, "off"), false);
	assert.equal(resolveFastMode(true, "off"), false);
});

test("invalid arguments do not change fast mode", () => {
	assert.equal(resolveFastMode(false, "status"), undefined);
	assert.equal(resolveFastMode(true, "status"), undefined);
});
