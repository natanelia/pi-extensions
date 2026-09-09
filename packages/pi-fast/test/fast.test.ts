import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveFastMode, supportsFast } from "../src/index.ts";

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

test("supportsFast identifies openai-codex responses API", () => {
	assert.equal(supportsFast({ provider: "openai-codex", api: "openai-codex-responses" }), true);
	assert.equal(supportsFast({ provider: "openai-codex", api: "other" }), false);
	assert.equal(supportsFast({ provider: "openai", api: "openai-codex-responses" }), false);
	assert.equal(supportsFast(undefined), false);
});
