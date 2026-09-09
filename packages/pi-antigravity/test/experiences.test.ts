import assert from "node:assert/strict";
import { test } from "node:test";

import { ENTERPRISE_EXPERIENCES, toEnterpriseExperience } from "../src/client/experiences.ts";

// The enterprise backend rejects the `-tiered` ids, so effort has to pick a concrete
// experience. Getting this wrong sends every Flash request to a 404.
test("maps tiered Flash ids onto an effort-specific experience", () => {
  assert.equal(toEnterpriseExperience("gemini-3.8-flash-tiered", "high"), "gemini-3.8-flash-high");
  assert.equal(toEnterpriseExperience("gemini-3.8-flash-tiered", "xhigh"), "gemini-3.8-flash-high");
  assert.equal(
    toEnterpriseExperience("gemini-3.8-flash-tiered", "medium"),
    "gemini-3.8-flash-medium",
  );
  assert.equal(toEnterpriseExperience("gemini-3.8-flash-tiered", "low"), "gemini-3.8-flash-low");
  assert.equal(toEnterpriseExperience("gemini-3.8-flash-tiered", "off"), "gemini-3.8-flash-low");
  assert.equal(toEnterpriseExperience("gemini-3.8-flash-tiered", undefined), "gemini-3.8-flash-low");
  assert.equal(toEnterpriseExperience("gemini-3.7-flash-tiered", "high"), "gemini-3.7-flash-high");
  assert.equal(toEnterpriseExperience("gemini-3.7-flash-tiered", "xhigh"), "gemini-3.7-flash-high");
  assert.equal(
    toEnterpriseExperience("gemini-3.7-flash-tiered", "medium"),
    "gemini-3.7-flash-medium",
  );
  assert.equal(toEnterpriseExperience("gemini-3.7-flash-tiered", "low"), "gemini-3.7-flash-low");
  assert.equal(toEnterpriseExperience("gemini-3.7-flash-tiered", "off"), "gemini-3.7-flash-low");
  assert.equal(toEnterpriseExperience("gemini-3.7-flash-tiered", undefined), "gemini-3.7-flash-low");
});

// `gemini-pro-agent` and `gemini-3-flash-agent` are cloudcode-pa names for models this
// backend exposes under their display-name ids.
test("resolves cloudcode-only aliases to their enterprise ids", () => {
  assert.equal(toEnterpriseExperience("gemini-pro-agent", "high"), "gemini-3.1-pro-high");
  assert.equal(toEnterpriseExperience("gemini-3-flash-agent", "high"), "gemini-3.5-flash-high");
});

test("passes through ids the backend already accepts", () => {
  for (const id of ENTERPRISE_EXPERIENCES) {
    assert.equal(toEnterpriseExperience(id, "high"), id);
  }
});

// Returning undefined is what keeps these models on cloudcode-pa. Claude and gpt-oss are
// not on the enterprise pool and 404 there.
test("rejects models the enterprise backend does not serve", () => {
  for (const id of [
    "claude-sonnet-4-6",
    "claude-opus-4-6-thinking",
    "gpt-oss-120b-medium",
    "gemini-3.5-flash-medium",
    "gemini-3.1-pro-medium",
    "gemini-3.7-flash",
    "gemini-3.8-flash",
  ]) {
    assert.equal(toEnterpriseExperience(id, "high"), undefined, id);
  }
});
