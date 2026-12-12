import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectOrcaStatus,
  formatTextSummary,
  parseArgs,
  resolveOrcaExecutable,
  sanitizeText,
} from "./orca-status.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./orca-status.mjs", import.meta.url));

function runCli(args, { cwd, env } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT_PATH, ...args],
      { cwd, env, encoding: "utf8", shell: false },
      (err, stdout, stderr) => {
        resolve({
          exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout,
          stderr,
        });
      }
    );
  });
}

function makeFixture(t, scriptBody) {
  const dir = mkdtempSync(join(tmpdir(), "orca status test "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, "bin with spaces");
  const cwdDir = join(dir, "cwd with spaces");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  mkdirSync(cwdDir, { recursive: true, mode: 0o700 });
  const binPath = join(binDir, "orca mock.cjs");
  writeFileSync(binPath, "#!/usr/bin/env node\n" + scriptBody + "\n", { mode: 0o700 });
  chmodSync(binPath, 0o700);
  return { dir, binPath, cwdDir };
}

test("resolveOrcaExecutable matches Orca CLI guidance without fallback", () => {
  assert.deepEqual(
    resolveOrcaExecutable({ ORCA_CLI_COMMAND: "/custom/path/orca cli", ORCA_DEV_REPO_ROOT: "/dev" }, "linux"),
    { command: "/custom/path/orca cli", source: "ORCA_CLI_COMMAND" }
  );
  assert.deepEqual(
    resolveOrcaExecutable({ ORCA_DEV_REPO_ROOT: "/repo" }, "darwin"),
    { command: "orca-dev", source: "ORCA_DEV_REPO_ROOT" }
  );
  assert.deepEqual(
    resolveOrcaExecutable({}, "linux"),
    { command: "orca-ide", source: "linux_default" }
  );
  assert.deepEqual(
    resolveOrcaExecutable({ ORCA_TERMINAL_HANDLE: "term-1" }, "linux"),
    { command: "orca", source: "default" }
  );
  assert.deepEqual(
    resolveOrcaExecutable({ ORCA_AGENT_SESSION_ID: "sess-1" }, "linux"),
    { command: "orca", source: "default" }
  );
  assert.deepEqual(
    resolveOrcaExecutable({}, "darwin"),
    { command: "orca", source: "default" }
  );
});

test("parseArgs validates bounds and rejects remote or write flags", () => {
  assert.equal(parseArgs(["--bot", "Demo", "--item", "42", "--limit", "25"]).limit, 25);
  assert.throws(() => parseArgs(["--environment", "remote-a"]), /strictly local/);
  assert.throws(() => parseArgs(["--pairing-code", "orca://pair?x=1"]), /strictly local/);
  assert.throws(() => parseArgs(["--on", "server-1"]), /strictly local/);
  assert.throws(() => parseArgs(["--after", "e5"]), /--after requires --item/);
  assert.throws(() => parseArgs(["--limit", "0"]), /integer between 1 and 100/);
  assert.throws(() => parseArgs(["--bot", "bad\nname"]), /control characters/);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown argument/);
});

test("sanitizeText redacts credentials and pairing links", () => {
  const clean = sanitizeText(
    "Bearer abc.123 glpat-SECRET999 ghp_1234567890abcd sk-TESTKEY12345 xoxb-1234567 AKIAIOSFODNN7EXAMPLE password=topsecret orca://pair?code=XYZ"
  );
  for (const leak of [
    "abc.123",
    "glpat-SECRET999",
    "ghp_1234567890abcd",
    "sk-TESTKEY12345",
    "xoxb-1234567",
    "AKIAIOSFODNN7EXAMPLE",
    "topsecret",
    "code=XYZ",
  ]) {
    assert.ok(!clean.includes(leak), `should redact ${leak}`);
  }
});

test("missing ORCA_CLI_COMMAND reports exact error and never falls back", async (t) => {
  const { dir, cwdDir } = makeFixture(t, "process.exit(0);");
  const missingBin = join(dir, "does-not-exist-orca");
  const res = await runCli(["--bot", "DemoBot"], {
    cwd: cwdDir,
    env: { ...process.env, ORCA_CLI_COMMAND: missingBin },
  });
  assert.equal(res.exitCode, 1);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, false);
  assert.equal(data.status, "error");
  assert.equal(data.executable.command, missingBin);
  assert.equal(data.executable.source, "ORCA_CLI_COMMAND");
  assert.equal(data.sources.items.error.code, "ENOENT");
  assert.equal(data.coverage.coveredHosts, null);
  assert.equal(data.attention.hasActiveWork, null);
});

test("parallel reads handle spaces, multiple workers, explicit item, redaction, and omit chat bloat", async (t) => {
  const { binPath, cwdDir } = makeFixture(
    t,
    `
const args = process.argv.slice(2);
const cmd = args.slice(0, 3).join(" ");
const cmd2 = args.slice(0, 2).join(" ");
if (!args.includes("--environment") || args[args.indexOf("--environment") + 1] !== "local") {
  process.stderr.write("missing --environment local");
  process.exit(9);
}
const ok = (result) => process.stdout.write(JSON.stringify({ id: "1", ok: true, result, _meta: { runtimeId: "rt-1" } }) + "\\n");
if (cmd === "bot item list") {
  const botIdx = args.indexOf("--bot");
  const botName = botIdx >= 0 ? args[botIdx + 1] : "ImplicitBot";
  ok({
    botId: "b1",
    botName,
    items: [
      {
        uid: "uid-42",
        number: 42,
        title: "Ship $(touch /tmp/should-not-run) Bearer TOK_SECRET_1",
        description: "password=RAW_DESC_SECRET",
        status: "needs_you",
        assignee: { kind: "owner", name: "Owner" },
        question: { eventId: "e42", text: "RAW_QUESTION_TEXT", gist: "Approve orca://pair?code=NOLEAK?", decisions: [{ question: "Go?", replies: ["yes", "no"] }] },
        links: [{ kind: "dispatch", ref: "ctx_1", state: "working", agent: "pi", report: { body: "RAW_REPORT_BODY_SECRET" } }],
        version: 3,
        lastEventId: "e42",
        updatedAt: 1700000042000,
      },
    ],
    counts: { needs_you: 1, in_progress: 2, done: 5 },
  });
} else if (cmd === "bot item show") {
  ok({
    item: { uid: "uid-42", number: 42, title: "Ship gate", status: "needs_you", doneMeans: "Green checks", version: 3, lastEventId: "e42", links: [] },
    events: [
      { id: "e41", kind: "status", actor: { kind: "bot" }, data: { from: "in_progress", to: "needs_you", cause: "owner_gate" }, at: 1700000041000 },
      { id: "e42", kind: "commented", actor: { kind: "bot" }, data: { text: "RAW_COMMENT_PROSE_DO_NOT_DUMP" }, at: 1700000042000 },
    ],
  });
} else if (cmd === "bot work list") {
  ok({
    botName: "DemoBot",
    items: [
      { id: "w1", dispatchId: "ctx_1", title: "Worker 1", agent: "pi", state: "working", workspace: "/tmp/ws/with spaces", server: null, pr: "https://example.test/pr/1", startedAt: 1700000001000, source: { source: "app" } },
      { id: "w2", dispatchId: "ctx_2", title: "Worker 2", agent: "codex", state: "failed", workspace: "/tmp/ws/fail", server: null, pr: null, startedAt: 1700000000500, source: { source: "app" } },
      ...Array.from({ length: 25 }, (_, i) => ({ id: "wc" + i, dispatchId: "ctx_c" + i, title: "Done " + i, agent: "pi", state: "completed", workspace: "/tmp/ws/c" + i, server: null, pr: null, startedAt: 1700000000000, source: { source: "app" } })),
    ],
  });
} else if (cmd2 === "worktree ps") {
  ok({
    worktrees: [
      {
        worktreeId: "wt-1", displayName: "space lane", workspaceKind: "git", hostId: "local", repo: "demo",
        path: "/tmp/ws/with spaces", branch: "feat/a", bot: "DemoBot", botHome: false,
        status: "working", workspaceStatus: "in-progress", sidebarStatus: "working", terminalVerdict: "ok",
        unread: false, liveTerminalCount: 1, unverifiableTerminalCount: 0, lastActivityAt: 1700000042000,
        preview: "RAW_PREVIEW_NOISE", comment: "RAW_COMMENT_NOISE",
        linkedItems: [{ provider: "orca", type: "item", number: 42 }],
        address: { environment: "local", worktree: "id:wt-1", line: "--environment local --worktree id:wt-1" },
        agents: [{ orcaSessionId: "s1", address: "orca_session_id:s1", paneKey: "t1:l1", agentType: "pi", state: "working", interrupted: false, prompt: "RAW_PROMPT_CHAT", lastAssistantMessage: "RAW_ASSISTANT_CHAT", updatedAt: 1700000042000 }],
      },
      {
        worktreeId: "wt-idle", displayName: "idle lane", workspaceKind: "git", hostId: "local", repo: "demo",
        path: "/tmp/ws/idle", branch: "main", bot: null, botHome: false,
        status: "inactive", workspaceStatus: "completed", sidebarStatus: "done", terminalVerdict: "idle",
        unread: false, liveTerminalCount: 0, unverifiableTerminalCount: 0, lastActivityAt: 1690000000000,
        preview: "OLD_PREVIEW", linkedItems: [],
        address: { environment: "local", worktree: "id:wt-idle", line: "--environment local --worktree id:wt-idle" },
        agents: [{ orcaSessionId: "s-idle", address: "orca_session_id:s-idle", paneKey: "t2:l1", agentType: "pi", state: "done", interrupted: false, prompt: "OLD", lastAssistantMessage: "OLD", updatedAt: 1690000000000 }],
      },
    ],
    hostScope: {
      hostIds: ["local"],
      omittedHostIds: ["runtime:r1"],
      omittedHostSelectors: [{ hostId: "runtime:r1", selector: "--environment remote-box" }],
    },
    totalCount: 2,
    truncated: false,
  });
}
`
  );

  // Also test shell metacharacters in --bot do not execute
  const trickyBot = 'Bot $(echo PWNED) "quoted"';
  const res = await runCli(["--bot", trickyBot, "--item", "42", "--after", "e40"], {
    cwd: cwdDir,
    env: { ...process.env, ORCA_CLI_COMMAND: binPath },
  });
  assert.equal(res.exitCode, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.status, "ok");
  assert.equal(data.live, true);
  assert.equal(data.cached, false);
  assert.equal(data.items.botName, trickyBot);
  assert.equal(data.work.active.length, 1);
  assert.equal(data.work.failed.length, 1);
  assert.equal(data.work.countsByState.completed, 25);
  assert.equal(data.worktrees.relevant.length, 1);
  assert.equal(data.worktrees.relevant[0].path, "/tmp/ws/with spaces");
  assert.equal(data.coverage.complete, false);
  assert.equal(data.coverage.omittedHosts[0].selector, "--environment remote-box");
  assert.equal(data.item.recentEvents[0].cause, "owner_gate");
  assert.equal(data.attention.hasActiveWork, true);
  assert.equal(data.attention.needsYou.length, 1);
  assert.equal(data.attention.failedWorkers.length, 1);

  for (const forbidden of [
    "TOK_SECRET_1",
    "RAW_DESC_SECRET",
    "RAW_QUESTION_TEXT",
    "NOLEAK",
    "RAW_REPORT_BODY_SECRET",
    "RAW_COMMENT_PROSE_DO_NOT_DUMP",
    "RAW_PREVIEW_NOISE",
    "RAW_COMMENT_NOISE",
    "RAW_PROMPT_CHAT",
    "RAW_ASSISTANT_CHAT",
  ]) {
    assert.ok(!res.stdout.includes(forbidden), `must omit/redact ${forbidden}`);
  }

  const textSummary = formatTextSummary(data);
  assert.match(textSummary, /orca-status \[ok\]/);
  assert.match(textSummary, /Decision needed on item #42/);
});

test("no-active-work, partial CLI failure, malformed JSON, wrong target, and live status change", async (t) => {
  const stateFilePath = join(tmpdir(), `orca-status-state-${process.pid}-${Date.now()}.txt`);
  t.after(() => rmSync(stateFilePath, { force: true }));
  writeFileSync(stateFilePath, "phase1");

  const { binPath, cwdDir } = makeFixture(
    t,
    `
const { readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const cmd = args.slice(0, 3).join(" ");
const cmd2 = args.slice(0, 2).join(" ");
const mode = process.env.TEST_MODE;
const ok = (result) => process.stdout.write(JSON.stringify({ id: "1", ok: true, result, _meta: { runtimeId: "rt-2" } }) + "\\n");
const fail = (code, message) => {
  process.stdout.write(JSON.stringify({ id: "1", ok: false, error: { code, message }, _meta: { runtimeId: null } }) + "\\n");
  process.exit(1);
};

if (mode === "no_active") {
  if (cmd === "bot item list") ok({ botId: "b1", botName: "IdleBot", items: [], counts: { done: 4 } });
  if (cmd === "bot work list") ok({ botName: "IdleBot", items: [{ id: "w1", state: "completed", dispatchId: "c1", title: "old", agent: "pi" }] });
  if (cmd2 === "worktree ps") ok({ worktrees: [], hostScope: { hostIds: ["local"], omittedHostIds: [], omittedHostSelectors: [] }, totalCount: 0, truncated: false });
} else if (mode === "partial_fail") {
  if (cmd === "bot item list") ok({ botId: "b1", botName: "B", items: [], counts: {} });
  if (cmd === "bot work list") fail("runtime_unavailable", "restarting");
  if (cmd2 === "worktree ps") ok({ worktrees: [], hostScope: { hostIds: ["local"], omittedHostIds: [], omittedHostSelectors: [] }, totalCount: 0, truncated: false });
} else if (mode === "malformed") {
  if (cmd === "bot item list") ok({ botId: "b1", botName: "B", items: [], counts: {} });
  if (cmd === "bot work list") ok({ botName: "B", items: [] });
  if (cmd2 === "worktree ps") process.stdout.write("{broken json");
} else if (mode === "wrong_target") {
  if (cmd === "bot item list" || cmd === "bot work list") fail("invalid_argument", "No bot named GhostBot");
  if (cmd2 === "worktree ps") ok({ worktrees: [], hostScope: { hostIds: ["local"], omittedHostIds: [], omittedHostSelectors: [] }, totalCount: 0, truncated: false });
} else if (mode === "changed_status") {
  const phase = readFileSync(process.env.STATE_FILE, "utf8").trim();
  if (cmd === "bot item list") ok({ botId: "b1", botName: "B", items: [{ uid: "u9", number: 9, title: "Live", status: phase === "phase1" ? "in_progress" : "needs_you", links: [] }], counts: {} });
  if (cmd === "bot work list") ok({ botName: "B", items: [{ id: "w9", dispatchId: "ctx_9", title: "Live", agent: "pi", state: phase === "phase1" ? "working" : "failed" }] });
  if (cmd2 === "worktree ps") ok({ worktrees: [], hostScope: { hostIds: ["local"], omittedHostIds: [], omittedHostSelectors: [] }, totalCount: 0, truncated: false });
}
`
  );

  // 1. No active work
  const rIdle = await runCli(["--bot", "IdleBot"], { cwd: cwdDir, env: { ...process.env, ORCA_CLI_COMMAND: binPath, TEST_MODE: "no_active" } });
  assert.equal(rIdle.exitCode, 0);
  const dIdle = JSON.parse(rIdle.stdout);
  assert.equal(dIdle.coverage.complete, true);
  assert.equal(dIdle.attention.hasActiveWork, false);
  assert.equal(dIdle.work.countsByState.completed, 1);

  // 2. Partial CLI failure -> exit 1, status partial, successful sections intact
  const rPart = await runCli(["--bot", "B"], { cwd: cwdDir, env: { ...process.env, ORCA_CLI_COMMAND: binPath, TEST_MODE: "partial_fail" } });
  assert.equal(rPart.exitCode, 1);
  const dPart = JSON.parse(rPart.stdout);
  assert.equal(dPart.ok, false);
  assert.equal(dPart.status, "partial");
  assert.equal(dPart.work, null);
  assert.equal(dPart.sources.work.error.code, "runtime_unavailable");
  assert.ok(dPart.items !== null && dPart.worktrees !== null);
  assert.deepEqual(dPart.coverage.missingSources, ["work"]);

  // 3. Malformed JSON -> exit 1, status partial, malformed_json error
  const rBad = await runCli(["--bot", "B"], { cwd: cwdDir, env: { ...process.env, ORCA_CLI_COMMAND: binPath, TEST_MODE: "malformed" } });
  assert.equal(rBad.exitCode, 1);
  const dBad = JSON.parse(rBad.stdout);
  assert.equal(dBad.status, "partial");
  assert.equal(dBad.worktrees, null);
  assert.equal(dBad.sources.worktrees.error.code, "malformed_json");
  assert.equal(dBad.coverage.coveredHosts, null);

  // 4. Wrong target -> preserves invalid_argument, exit 1
  const rWrong = await runCli(["--bot", "GhostBot"], { cwd: cwdDir, env: { ...process.env, ORCA_CLI_COMMAND: binPath, TEST_MODE: "wrong_target" } });
  assert.equal(rWrong.exitCode, 1);
  const dWrong = JSON.parse(rWrong.stdout);
  assert.equal(dWrong.sources.items.error.code, "invalid_argument");
  assert.match(dWrong.sources.items.error.message, /No bot named GhostBot/);

  // 5. Changed status across two consecutive calls -> never stale/cached
  const rP1 = await runCli(["--bot", "B"], { cwd: cwdDir, env: { ...process.env, ORCA_CLI_COMMAND: binPath, TEST_MODE: "changed_status", STATE_FILE: stateFilePath } });
  writeFileSync(stateFilePath, "phase2");
  const rP2 = await runCli(["--bot", "B"], { cwd: cwdDir, env: { ...process.env, ORCA_CLI_COMMAND: binPath, TEST_MODE: "changed_status", STATE_FILE: stateFilePath } });
  assert.equal(JSON.parse(rP1.stdout).items.list[0].status, "in_progress");
  assert.equal(JSON.parse(rP1.stdout).work.active.length, 1);
  assert.equal(JSON.parse(rP2.stdout).items.list[0].status, "needs_you");
  assert.equal(JSON.parse(rP2.stdout).work.failed.length, 1);
});

test("a nonzero Orca exit is a failure even with an ok JSON payload", async (t) => {
  const { binPath, cwdDir } = makeFixture(t, `
process.stdout.write(JSON.stringify({ ok: true, result: { items: [], worktrees: [] } }));
if (process.argv.slice(2, 5).join(" ") === "bot work list") process.exitCode = 7;
`);
  const res = await runCli(["--bot", "ExampleBot"], {
    cwd: cwdDir,
    env: { ...process.env, ORCA_CLI_COMMAND: binPath },
  });
  assert.equal(res.exitCode, 1);
  const data = JSON.parse(res.stdout);
  assert.equal(data.status, "partial");
  assert.equal(data.work, null);
  assert.equal(data.sources.work.error.exitCode, 7);
});

test("large input stays compact while preserving actionable state and pagination gaps", async () => {
  const opts = parseArgs(["--bot", "BigBot"]);
  const bigStr = "X".repeat(20_000);
  const fakeRunner = async (_cmd, args) => {
    const joined = args.join(" ");
    if (joined.startsWith("bot item list")) {
      return {
        ok: true,
        durationMs: 10,
        runtimeId: "rt-big",
        result: {
          botId: "b",
          botName: "BigBot",
          nextCursor: "cursor-page-2",
          counts: { needs_you: 1, in_progress: 49, done: 100 },
          items: Array.from({ length: 50 }, (_, i) => ({
            uid: `u-${i}`,
            number: i + 1,
            title: `Task ${i + 1}`,
            description: bigStr,
            status: i === 0 ? "needs_you" : "in_progress",
            question: i === 0 ? { eventId: "e1", text: bigStr, gist: "Need sign-off" } : null,
            links: [{ kind: "dispatch", ref: `ctx_${i}`, state: "working", report: { body: bigStr } }],
          })),
        },
      };
    }
    if (joined.startsWith("bot work list")) {
      return {
        ok: true,
        durationMs: 12,
        runtimeId: "rt-big",
        result: {
          botName: "BigBot",
          items: Array.from({ length: 200 }, (_, i) => ({
            id: `w-${i}`,
            dispatchId: `ctx_w_${i}`,
            title: `Worker ${i}`,
            agent: "pi",
            state: i === 0 ? "working" : i === 1 ? "failed" : "completed",
            workspace: `/tmp/ws/${i}`,
          })),
        },
      };
    }
    return {
      ok: true,
      durationMs: 15,
      runtimeId: "rt-big",
      result: {
        worktrees: Array.from({ length: 100 }, (_, i) => ({
          worktreeId: `wt-${i}`,
          displayName: `lane-${i}`,
          status: i === 0 ? "working" : "inactive",
          workspaceStatus: i === 0 ? "in-progress" : "completed",
          preview: bigStr,
          agents: [{ orcaSessionId: `s-${i}`, state: i === 0 ? "working" : "done", prompt: bigStr, lastAssistantMessage: bigStr }],
        })),
        hostScope: { hostIds: ["local"], omittedHostIds: [], omittedHostSelectors: [] },
        totalCount: 150,
        truncated: true,
      },
    };
  };

  const { exitCode, payload } = await collectOrcaStatus(opts, { runner: fakeRunner });
  assert.equal(exitCode, 0);
  const serialized = JSON.stringify(payload);
  assert.ok(serialized.length < 30_000, `expected compact output, got ${serialized.length} chars`);
  assert.equal(payload.coverage.complete, false);
  assert.equal(payload.coverage.itemsHasMore, true);
  assert.equal(payload.coverage.worktreesTruncated, true);
  assert.equal(payload.attention.needsYou[0].gist, "Need sign-off");
  assert.equal(payload.attention.failedWorkers[0].dispatchId, "ctx_w_1");
});

test("question falls back to sanitized text when gist is absent", async () => {
  const opts = parseArgs(["--bot", "B"]);
  const fakeRunner = async (_cmd, args) => {
    const joined = args.join(" ");
    if (joined.startsWith("bot item list")) {
      return {
        ok: true,
        durationMs: 5,
        runtimeId: "rt-q",
        result: {
          botId: "b",
          botName: "B",
          counts: { needs_you: 1 },
          items: [{ uid: "u1", number: 1, title: "Gate", status: "needs_you", question: { eventId: "e1", gist: null, text: "Approve deploy with Bearer SECRET_XYZ?" }, links: [] }],
        },
      };
    }
    if (joined.startsWith("bot work list")) {
      return { ok: true, durationMs: 5, runtimeId: "rt-q", result: { botName: "B", items: [] } };
    }
    return { ok: true, durationMs: 5, runtimeId: "rt-q", result: { worktrees: [], hostScope: { hostIds: ["local"], omittedHostIds: [], omittedHostSelectors: [] }, totalCount: 0, truncated: false } };
  };
  const { exitCode, payload } = await collectOrcaStatus(opts, { runner: fakeRunner });
  assert.equal(exitCode, 0);
  assert.equal(payload.attention.needsYou[0].gist, "Approve deploy with Bearer [REDACTED]?");
});

test("rejects missing flag values before starting the CLI", async () => {
  const res = await runCli(["--bot", "--text"], { env: { ...process.env, ORCA_CLI_COMMAND: "/nonexistent-orca" } });
  assert.equal(res.exitCode, 2);
  assert.match(res.stderr, /Missing value for --bot/);
  assert.equal(parseArgs(["--bot=--text"]).bot, "--text");
});

test("redacts quoted assignments, including spaces and escaped quotes", () => {
  const result = sanitizeText(String.raw`password="two \"words" token='other words'`);
  assert.equal(result, "password=[REDACTED] token=[REDACTED]");
});

test("enforces the command deadline despite a child ignoring SIGTERM", async (t) => {
  const { binPath, cwdDir } = makeFixture(t, `
process.on("SIGTERM", () => {});
setTimeout(() => process.stdout.write(JSON.stringify({ok:true,result:{items:[],worktrees:[]}})), 1500);
`);
  const res = await runCli(["--bot", "ExampleBot", "--timeout-ms", "500"], {
    cwd: cwdDir,
    env: { ...process.env, ORCA_CLI_COMMAND: binPath },
  });
  assert.equal(JSON.parse(res.stdout).sources.work.error.code, "timeout");
  assert.ok(JSON.parse(res.stdout).sources.work.durationMs < 1250);
});

test("rejects a null worktree inventory without rejecting empty arrays", async (t) => {
  const { binPath, cwdDir } = makeFixture(t, `
const result = process.argv[2] === "worktree" ? null : {items: []};
process.stdout.write(JSON.stringify({ ok: true, result }));
`);
  const res = await runCli(["--bot", "ExampleBot"], {cwd: cwdDir, env: {...process.env, ORCA_CLI_COMMAND: binPath}});
  const data = JSON.parse(res.stdout);
  assert.equal(res.exitCode, 1);
  assert.equal(data.status, "partial");
  assert.equal(data.sources.worktrees.error.code, "unexpected_payload");
  assert.equal(data.coverage.complete, false);
});

test("qualifies idle results when inventory is paginated", async () => {
  const runner = async (_command, args) => ({ok: true, result: args[0] === "worktree" ? {worktrees: []} : args[1] === "item" ? {items: [], nextCursor: "next"} : {items: []}});
  const {payload} = await collectOrcaStatus(parseArgs(["--bot", "ExampleBot"]), {runner});
  assert.equal(payload.attention.hasActiveWork, null);
  assert.doesNotMatch(formatTextSummary(payload), /No active local items/);
});

test("includes an explicit decision item and shows item and failure totals in text", async () => {
  const opts = parseArgs(["--bot", "ExampleBot", "--status", "done", "--item", "42"]);
  const item = {uid: "item-42", number: 42, title: "Review the result", status: "needs_you", question: {gist: "Choose a result"}};
  const runner = (list) => async (_command, args) => ({ok: true, result: args[0] === "worktree" ? {worktrees: []} : args[2] === "show" ? {item} : args[1] === "item" ? {items: list} : {items: Array.from({length: 21}, (_, i) => ({id: String(i), state: "failed"}))}});
  for (const list of [[], [{...item, status: "done", question: null}]]) {
    const {payload} = await collectOrcaStatus(opts, {runner: runner(list)});
    assert.deepEqual(payload.attention.needsYou.map(it => it.number), [42]);
    assert.match(formatTextSummary(payload), /failed=21\b/);
  }
  item.status = "in_progress";
  item.question = null;
  const {payload} = await collectOrcaStatus(opts, {runner: runner([])});
  assert.match(formatTextSummary(payload), /item #42.*in_progress/);
});
