#!/usr/bin/env node
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_FAILED_WORKERS_DEFAULT = 20;
const MAX_EVENTS_DEFAULT = 10;

const BLOCKED_FLAGS = new Set([
  "--environment",
  "--pairing-code",
  "--on",
  "--host",
  "--remote",
  "--write",
]);

const TERMINAL_WORK_STATES = new Set(["completed", "done", "canceled", "cancelled"]);
const FAILED_WORK_STATES = new Set(["failed", "error", "errored", "timed_out", "timeout"]);

const SECRET_RULES = [
  [/\b(password|passwd|secret|token|api[_-]?key)\s*([:=])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;'"\]]+)/gi, "$1$2[REDACTED]"],
  [/orca:\/\/pair\?[^\s"'<>]+/gi, "[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]"],
  [/\b(?:glpat|glptt|gldt)-[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, "[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{6,}\b/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
];

export function resolveOrcaExecutable(env = process.env, platform = process.platform) {
  const cliCommand = typeof env.ORCA_CLI_COMMAND === "string" ? env.ORCA_CLI_COMMAND.trim() : "";
  if (cliCommand) {
    return { command: cliCommand, source: "ORCA_CLI_COMMAND" };
  }
  const devRoot = typeof env.ORCA_DEV_REPO_ROOT === "string" ? env.ORCA_DEV_REPO_ROOT.trim() : "";
  if (devRoot) {
    return { command: "orca-dev", source: "ORCA_DEV_REPO_ROOT" };
  }
  const inOrcaTerminal = Boolean(
    (typeof env.ORCA_TERMINAL_HANDLE === "string" && env.ORCA_TERMINAL_HANDLE.trim()) ||
    (typeof env.ORCA_AGENT_SESSION_ID === "string" && env.ORCA_AGENT_SESSION_ID.trim())
  );
  if (platform === "linux" && !inOrcaTerminal) {
    return { command: "orca-ide", source: "linux_default" };
  }
  return { command: "orca", source: "default" };
}

export function sanitizeText(value, maxLen = 160) {
  if (value === null || value === undefined) return null;
  let str = String(value).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!str) return "";
  for (const [pattern, replacement] of SECRET_RULES) {
    str = str.replace(pattern, replacement);
  }
  if (str.length > maxLen) {
    return str.slice(0, Math.max(0, maxLen - 1)) + "…";
  }
  return str;
}

function validateSafeString(value, flagName) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${flagName} requires a non-empty value`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${flagName} contains unsupported control characters`);
  }
  return value.trim();
}

function parseBoundedInt(raw, flagName, min, max) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new Error(`${flagName} must be an integer between ${min} and ${max}`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flagName} must be an integer between ${min} and ${max}`);
  }
  return n;
}

export function parseArgs(argv) {
  const opts = {
    bot: null,
    item: null,
    after: null,
    status: null,
    all: false,
    limit: null,
    worktreeLimit: null,
    since: null,
    includeIdle: false,
    format: "json",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  };

  const nextValue = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--") || argv[i + 1] === "-h") throw new Error(`Missing value for ${flag}`);
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx > 0 && arg.startsWith("--") ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx > 0 && arg.startsWith("--") ? arg.slice(eqIdx + 1) : null;

    if (BLOCKED_FLAGS.has(flag)) {
      throw new Error(`${flag} is not allowed: orca-status is strictly local and read-only`);
    }

    const consumeVal = () => (inlineVal !== null ? inlineVal : argv[++i]);

    switch (flag) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--bot":
        if (inlineVal === null) nextValue(i, flag);
        opts.bot = validateSafeString(consumeVal(), flag);
        break;
      case "--item":
      case "--item-id":
        if (inlineVal === null) nextValue(i, flag);
        opts.item = validateSafeString(consumeVal(), flag);
        break;
      case "--after":
        if (inlineVal === null) nextValue(i, flag);
        opts.after = validateSafeString(consumeVal(), flag);
        break;
      case "--status":
        if (inlineVal === null) nextValue(i, flag);
        opts.status = validateSafeString(consumeVal(), flag);
        break;
      case "--all":
        opts.all = true;
        break;
      case "--limit":
        if (inlineVal === null) nextValue(i, flag);
        opts.limit = parseBoundedInt(consumeVal(), flag, 1, 100);
        break;
      case "--worktree-limit":
        if (inlineVal === null) nextValue(i, flag);
        opts.worktreeLimit = parseBoundedInt(consumeVal(), flag, 1, 1000);
        break;
      case "--since":
        if (inlineVal === null) nextValue(i, flag);
        opts.since = validateSafeString(consumeVal(), flag);
        break;
      case "--include-idle":
        opts.includeIdle = true;
        break;
      case "--json":
        opts.format = "json";
        break;
      case "--text":
        opts.format = "text";
        break;
      case "--format": {
        if (inlineVal === null) nextValue(i, flag);
        const fmt = validateSafeString(consumeVal(), flag);
        if (fmt !== "json" && fmt !== "text") {
          throw new Error(`--format must be "json" or "text"`);
        }
        opts.format = fmt;
        break;
      }
      case "--timeout-ms":
        if (inlineVal === null) nextValue(i, flag);
        opts.timeoutMs = parseBoundedInt(consumeVal(), flag, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.after && !opts.item) {
    throw new Error("--after requires --item <id>");
  }

  return opts;
}

export function usageText() {
  return [
    "Usage: orca-status [options]",
    "",
    "Run local read-only Orca coordination checks in parallel:",
    "  - bot item list",
    "  - bot work list",
    "  - worktree ps",
    "  - optional bot item show (--item <id>)",
    "",
    "Options:",
    "  --bot <name>            Target bot name (omit inside a bot chat)",
    "  --item <id>             Also fetch one explicit item (number or uid)",
    "  --after <eventId>       Limit --item events to those after eventId",
    "  --status <s[,s]>        Pass exact status filter to bot item list",
    "  --all                   Include closed items in bot item list",
    "  --limit <n>             Limit bot item list rows (1-100)",
    "  --worktree-limit <n>    Limit worktree ps rows (1-1000)",
    "  --since <age>           Pass --since filter to worktree ps",
    "  --include-idle          Include completed workers and idle worktrees",
    "  --json | --text         Output format (default: json)",
    "  --timeout-ms <ms>       Per-command timeout (100-60000, default: 15000)",
    "  -h, --help              Show this help text",
    "",
    "Strictly local (--environment local) and read-only. No remote flags or writes.",
  ].join("\n");
}

function runOrcaJson(command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const start = performance.now();
    let timedOut = false;
    const child = execFile(
      command,
      args,
      {
        cwd,
        env,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: "utf8",
        shell: false,
      },
      (err, stdout, stderr) => {
        clearTimeout(deadline);
        if (timedOut) return;
        const durationMs = Math.round((performance.now() - start) * 10) / 10;
        const rawOut = typeof stdout === "string" ? stdout.trim() : "";
        const rawErr = typeof stderr === "string" ? stderr.trim() : "";

        let parsed = null;
        let parseFailed = false;
        if (rawOut) {
          try {
            parsed = JSON.parse(rawOut);
          } catch {
            parseFailed = true;
          }
        }

        if (parsed && typeof parsed === "object" && (!err || parsed.ok === false)) {
          const runtimeId = parsed._meta?.runtimeId ?? null;
          if (parsed.ok === true && parsed.result !== undefined) {
            return resolve({
              ok: true,
              durationMs,
              runtimeId,
              result: parsed.result,
            });
          }
          if (parsed.ok === false) {
            return resolve({
              ok: false,
              durationMs,
              runtimeId,
              error: {
                code: typeof parsed.error?.code === "string" ? parsed.error.code : "orca_error",
                message: sanitizeText(parsed.error?.message || "Orca command failed", 240),
                exitCode: typeof err?.code === "number" ? err.code : err ? 1 : 0,
              },
            });
          }
          return resolve({
            ok: false,
            durationMs,
            runtimeId,
            error: {
              code: "unexpected_payload",
              message: "Orca JSON response did not include ok/result fields",
              exitCode: typeof err?.code === "number" ? err.code : 0,
            },
          });
        }

        if (err) {
          const code = typeof err.code === "string" ? err.code : "cli_error";
          const detail = rawErr || err.message || "Orca command failed";
          return resolve({
            ok: false,
            durationMs,
            runtimeId: null,
            error: {
              code,
              message: sanitizeText(detail, 240),
              ...(typeof err.code === "number" ? { exitCode: err.code } : {}),
              ...(err.signal ? { signal: err.signal } : {}),
            },
          });
        }

        return resolve({
          ok: false,
          durationMs,
          runtimeId: null,
          error: {
            code: parseFailed ? "malformed_json" : "empty_output",
            message: parseFailed
              ? "Orca returned malformed JSON"
              : "Orca returned empty output",
            exitCode: 0,
          },
        });
      }
    );
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        ok: false,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        runtimeId: null,
        error: { code: "timeout", message: "Orca command timed out", signal: "SIGKILL" },
      });
    }, timeoutMs);
  });
}

function summarizeQuestion(q) {
  if (!q || typeof q !== "object") return null;
  const decisions = Array.isArray(q.decisions)
    ? q.decisions.slice(0, 6).map((d) => ({
        question: sanitizeText(d?.question, 160),
        replies: Array.isArray(d?.replies)
          ? d.replies.slice(0, 8).map((r) => sanitizeText(typeof r === "object" && r !== null ? r.label ?? r.text ?? r.value ?? JSON.stringify(r) : r, 80))
          : [],
      }))
    : [];
  const gist = sanitizeText(q.gist, 200) || sanitizeText(q.text, 160) || null;
  return {
    eventId: q.eventId ?? null,
    gist,
    decisions,
  };
}

function summarizeWait(w) {
  if (w === null || w === undefined) return null;
  if (typeof w === "string") return sanitizeText(w, 160);
  if (typeof w === "object") {
    const out = {};
    for (const key of ["kind", "reason", "until", "for", "ref", "status"]) {
      if (w[key] !== undefined && w[key] !== null) {
        out[key] = typeof w[key] === "string" ? sanitizeText(w[key], 120) : w[key];
      }
    }
    return Object.keys(out).length ? out : { present: true };
  }
  return sanitizeText(String(w), 120);
}

function summarizeLink(link) {
  if (!link || typeof link !== "object") return null;
  const out = {
    kind: link.kind ?? null,
    ref: sanitizeText(link.ref, 200),
  };
  if (link.state !== undefined) out.state = link.state;
  if (link.agent !== undefined) out.agent = link.agent;
  if (link.pr !== undefined && link.pr !== null) out.pr = sanitizeText(link.pr, 200);
  if (link.host !== undefined && link.host !== null) out.host = sanitizeText(link.host, 120);
  return out;
}

function summarizeItem(item, { includeDoneMeans = false } = {}) {
  const out = {
    number: item?.number ?? null,
    uid: item?.uid ?? null,
    title: sanitizeText(item?.title, 160),
    status: item?.status ?? null,
    assignee: item?.assignee
      ? {
          kind: item.assignee.kind ?? null,
          name: sanitizeText(item.assignee.name, 80),
        }
      : null,
    version: item?.version ?? null,
    lastEventId: item?.lastEventId ?? null,
    updatedAt: item?.updatedAt ?? null,
    lastActivityAt: item?.lastActivityAt ?? null,
    snoozedUntil: item?.snoozedUntil ?? null,
    question: summarizeQuestion(item?.question),
    wait: summarizeWait(item?.wait),
    links: Array.isArray(item?.links) ? item.links.map(summarizeLink).filter(Boolean) : [],
  };
  if (includeDoneMeans && item?.doneMeans) {
    out.doneMeans = sanitizeText(item.doneMeans, 200);
  }
  return out;
}

function summarizeItemsResult(result) {
  const rawItems = Array.isArray(result?.items) ? result.items : [];
  return {
    botId: result?.botId ?? null,
    botName: result?.botName ?? null,
    counts: result?.counts && typeof result.counts === "object" ? result.counts : null,
    returnedCount: rawItems.length,
    nextCursor: result?.nextCursor ?? null,
    list: rawItems.map((it) => summarizeItem(it)),
  };
}

function summarizeItemShowResult(result) {
  const item = result?.item ? summarizeItem(result.item, { includeDoneMeans: true }) : null;
  const rawEvents = Array.isArray(result?.events) ? result.events : [];
  const recentEvents = rawEvents.slice(-MAX_EVENTS_DEFAULT).map((ev) => {
    const out = {
      id: ev?.id ?? null,
      kind: ev?.kind ?? null,
      at: ev?.at ?? null,
      actorKind: ev?.actor?.kind ?? null,
    };
    const data = ev?.data;
    if (data && typeof data === "object") {
      if (data.from !== undefined) out.from = data.from;
      if (data.to !== undefined) out.to = data.to;
      if (data.cause !== undefined) out.cause = sanitizeText(data.cause, 120);
      if (data.status !== undefined) out.status = data.status;
      if (Array.isArray(data.links)) out.links = data.links.slice(0, 10).map((l) => sanitizeText(l, 160));
    }
    return out;
  });
  return {
    item,
    eventsCount: rawEvents.length,
    recentEvents,
  };
}

function summarizeWorker(w) {
  return {
    id: w?.id ?? null,
    dispatchId: w?.dispatchId ?? null,
    title: sanitizeText(w?.title, 160),
    agent: w?.agent ?? null,
    state: w?.state ?? null,
    workspace: w?.workspace ?? null,
    server: w?.server ?? null,
    pr: w?.pr ? sanitizeText(w.pr, 200) : null,
    startedAt: w?.startedAt ?? null,
    source: w?.source?.source ?? null,
  };
}

function summarizeWorkResult(result, { includeIdle }) {
  const rawItems = Array.isArray(result?.items) ? result.items : [];
  const countsByState = {};
  const active = [];
  const failed = [];
  const completed = [];

  for (const w of rawItems) {
    const state = typeof w?.state === "string" && w.state ? w.state : "unknown";
    countsByState[state] = (countsByState[state] || 0) + 1;
    if (FAILED_WORK_STATES.has(state)) {
      failed.push(summarizeWorker(w));
    } else if (TERMINAL_WORK_STATES.has(state)) {
      if (includeIdle) completed.push(summarizeWorker(w));
    } else {
      active.push(summarizeWorker(w));
    }
  }

  const totalFailed = failed.length;
  const shownFailed = includeIdle ? failed : failed.slice(0, MAX_FAILED_WORKERS_DEFAULT);

  return {
    botName: result?.botName ?? null,
    totalCount: rawItems.length,
    countsByState,
    active,
    failed: shownFailed,
    failedCount: totalFailed,
    failedTruncated: shownFailed.length < totalFailed,
    ...(includeIdle ? { completed } : {}),
  };
}

function isRelevantWorktree(w, targetBot) {
  const agents = Array.isArray(w?.agents) ? w.agents : [];
  const hasActiveOrBlockedAgent = agents.some(
    (a) => a?.interrupted || (typeof a?.state === "string" && a.state !== "done" && a.state !== "idle")
  );
  if (hasActiveOrBlockedAgent) return true;
  if (w?.status === "working" || w?.sidebarStatus === "working") return true;
  if (w?.unread) return true;
  if (typeof w?.unverifiableTerminalCount === "number" && w.unverifiableTerminalCount > 0) return true;
  if (targetBot && w?.bot === targetBot) return true;
  const hasLinkedWork =
    (Array.isArray(w?.linkedItems) && w.linkedItems.length > 0) ||
    Boolean(w?.linkedPR || w?.linkedGitLabMR || w?.linkedIssue || w?.linkedGitLabIssue || w?.linkedLinearIssue);
  if (hasLinkedWork && w?.status !== "inactive" && w?.workspaceStatus !== "completed") return true;
  return false;
}

function summarizeWorktree(w) {
  const agents = Array.isArray(w?.agents)
    ? w.agents.map((a) => ({
        orcaSessionId: a?.orcaSessionId ?? null,
        address: a?.address ?? null,
        paneKey: a?.paneKey ?? null,
        agentType: a?.agentType ?? null,
        state: a?.state ?? null,
        interrupted: Boolean(a?.interrupted),
        updatedAt: a?.updatedAt ?? null,
      }))
    : [];

  return {
    worktreeId: w?.worktreeId ?? null,
    displayName: sanitizeText(w?.displayName, 120),
    workspaceKind: w?.workspaceKind ?? null,
    hostId: w?.hostId ?? null,
    repo: sanitizeText(w?.repo, 120),
    path: w?.path ?? null,
    branch: sanitizeText(w?.branch, 120),
    bot: w?.bot ?? null,
    botHome: Boolean(w?.botHome),
    status: w?.status ?? null,
    workspaceStatus: w?.workspaceStatus ?? null,
    sidebarStatus: w?.sidebarStatus ?? null,
    terminalVerdict: w?.terminalVerdict ?? null,
    unread: Boolean(w?.unread),
    liveTerminalCount: w?.liveTerminalCount ?? 0,
    unverifiableTerminalCount: w?.unverifiableTerminalCount ?? 0,
    lastActivityAt: w?.lastActivityAt ?? null,
    address: w?.address
      ? {
          environment: w.address.environment ?? null,
          worktree: w.address.worktree ?? null,
          line: w.address.line ?? null,
        }
      : null,
    ...(w?.address ? {} : { addressUnavailable: w?.addressUnavailable ?? null }),
    linkedItems: Array.isArray(w?.linkedItems) ? w.linkedItems : [],
    linkedPR: w?.linkedPR ?? null,
    linkedGitLabMR: w?.linkedGitLabMR ?? null,
    linkedIssue: w?.linkedIssue ?? null,
    linkedGitLabIssue: w?.linkedGitLabIssue ?? null,
    linkedLinearIssue: w?.linkedLinearIssue ?? null,
    agents,
  };
}

function summarizeWorktreesResult(result, { targetBot, includeIdle }) {
  const raw = Array.isArray(result?.worktrees) ? result.worktrees : [];
  const countsByStatus = {};
  const countsByWorkspaceStatus = {};
  const countsByAgentState = {};
  const relevant = [];

  for (const w of raw) {
    const st = typeof w?.status === "string" && w.status ? w.status : "unknown";
    countsByStatus[st] = (countsByStatus[st] || 0) + 1;
    const wst = typeof w?.workspaceStatus === "string" && w.workspaceStatus ? w.workspaceStatus : "unknown";
    countsByWorkspaceStatus[wst] = (countsByWorkspaceStatus[wst] || 0) + 1;
    for (const a of Array.isArray(w?.agents) ? w.agents : []) {
      const ast = typeof a?.state === "string" && a.state ? a.state : "unknown";
      countsByAgentState[ast] = (countsByAgentState[ast] || 0) + 1;
    }
    if (includeIdle || isRelevantWorktree(w, targetBot)) {
      relevant.push(summarizeWorktree(w));
    }
  }

  const hostScope = result?.hostScope && typeof result.hostScope === "object" ? result.hostScope : null;
  const coveredHosts = Array.isArray(hostScope?.hostIds) ? hostScope.hostIds : null;
  const omittedHosts = Array.isArray(hostScope?.omittedHostSelectors)
    ? hostScope.omittedHostSelectors.map((h) => ({
        hostId: h?.hostId ?? null,
        selector: h?.selector ?? null,
      }))
    : Array.isArray(hostScope?.omittedHostIds)
      ? hostScope.omittedHostIds.map((id) => ({ hostId: id, selector: null }))
      : [];

  return {
    totalCount: typeof result?.totalCount === "number" ? result.totalCount : raw.length,
    returnedCount: raw.length,
    truncated: Boolean(result?.truncated),
    countsByStatus,
    countsByWorkspaceStatus,
    countsByAgentState,
    coveredHosts,
    omittedHosts,
    relevant,
  };
}

function buildAttention({ items, item, work, worktrees, sources, coverage, itemStatusFilter }) {
  const detail = item?.item;
  const listedItems = items?.list ?? [];
  const attentionItems = detail
    ? [detail, ...listedItems.filter(it => detail.uid && it.uid ? detail.uid !== it.uid : detail.number == null || detail.number !== it.number)]
    : listedItems;
  const needsYou = [];
  for (const it of attentionItems) {
    if (it.status === "needs_you" || it.question) {
      needsYou.push({
        number: it.number,
        uid: it.uid,
        title: it.title,
        status: it.status,
        eventId: it.question?.eventId ?? it.lastEventId,
        gist: it.question?.gist ?? null,
        decisions: it.question?.decisions ?? [],
      });
    }
  }

  const failedWorkers = work
    ? work.failed.map((w) => ({
        id: w.id,
        dispatchId: w.dispatchId,
        agent: w.agent,
        state: w.state,
        title: w.title,
        pr: w.pr,
      }))
    : [];
  const blockedWorktrees = [];
  if (worktrees) {
    for (const wt of worktrees.relevant) {
      const reasons = [];
      for (const ag of wt.agents) {
        if (ag.interrupted) reasons.push(`agent ${ag.orcaSessionId ?? "unknown"} interrupted`);
        if (ag.state === "error" || ag.state === "failed") reasons.push(`agent ${ag.orcaSessionId ?? "unknown"} ${ag.state}`);
      }
      if (wt.unverifiableTerminalCount > 0) {
        reasons.push(`${wt.unverifiableTerminalCount} unverifiable terminal(s)`);
      }
      if (reasons.length) {
        blockedWorktrees.push({
          worktreeId: wt.worktreeId,
          displayName: wt.displayName,
          addressLine: wt.address?.line ?? null,
          reasons,
        });
      }
    }
  }

  const sourceFailures = [];
  for (const [name, src] of Object.entries(sources)) {
    if (!src.ok) {
      sourceFailures.push({
        source: name,
        code: src.error?.code ?? "unknown",
        message: src.error?.message ?? "Command failed",
      });
    }
  }

  const coverageGaps = [];
  if (coverage.itemsHasMore) {
    coverageGaps.push("bot item list has more pages (nextCursor present)");
  }
  if (coverage.worktreesTruncated) {
    coverageGaps.push("worktree ps output truncated (increase --worktree-limit for full local list)");
  }
  if (Array.isArray(coverage.omittedHosts) && coverage.omittedHosts.length > 0) {
    const names = coverage.omittedHosts.map((h) => h.selector || h.hostId || "unknown").join(", ");
    coverageGaps.push(`hosts not covered on local check: ${names}`);
  }

  const openItems = attentionItems.some(it => it.status !== "done" && it.status !== "canceled");
  const activeWorkers = (work?.active.length ?? 0) > 0;
  const workingAgents = worktrees?.relevant.some(wt => wt.status === "working" || wt.agents.some(a => a.state === "working"));
  const hasActiveWork = openItems || activeWorkers || workingAgents ? true : coverage.complete && !itemStatusFilter ? false : null;

  const nextActions = [];
  for (const ny of needsYou) {
    nextActions.push(
      `Decision needed on item #${ny.number ?? ny.uid}: ${ny.gist || ny.title || "needs_you"}${ny.eventId ? ` (event ${ny.eventId})` : ""}`
    );
  }
  for (const fw of failedWorkers.slice(0, 5)) {
    nextActions.push(`Check failed worker ${fw.dispatchId || fw.id}: ${fw.title || fw.state}`);
  }
  for (const bw of blockedWorktrees.slice(0, 5)) {
    nextActions.push(`Inspect worktree ${bw.displayName || bw.worktreeId}: ${bw.reasons.join("; ")}`);
  }
  for (const sf of sourceFailures) {
    nextActions.push(`Source ${sf.source} failed (${sf.code}): ${sf.message}`);
  }
  if (!nextActions.length && hasActiveWork === false) {
    nextActions.push("No active local items or running workers.");
  }

  return {
    hasActiveWork,
    needsYou,
    failedWorkers,
    blockedWorktrees,
    sourceFailures,
    coverageGaps,
    nextActions,
  };
}

export async function collectOrcaStatus(opts, { cwd = process.cwd(), env = process.env, platform = process.platform, runner = runOrcaJson } = {}) {
  const executable = resolveOrcaExecutable(env, platform);
  const collectedAt = new Date().toISOString();

  const itemListArgs = ["bot", "item", "list", "--environment", "local", "--json"];
  if (opts.bot) itemListArgs.push("--bot", opts.bot);
  if (opts.status) itemListArgs.push("--status", opts.status);
  if (opts.all) itemListArgs.push("--all");
  if (opts.limit !== null) itemListArgs.push("--limit", String(opts.limit));

  const workListArgs = ["bot", "work", "list", "--environment", "local", "--json"];
  if (opts.bot) workListArgs.push("--bot", opts.bot);

  const worktreePsArgs = ["worktree", "ps", "--environment", "local", "--json"];
  if (opts.since) worktreePsArgs.push("--since", opts.since);
  if (opts.worktreeLimit !== null) worktreePsArgs.push("--limit", String(opts.worktreeLimit));

  const runOpts = { cwd, env, timeoutMs: opts.timeoutMs };
  const tasks = [
    ["items", runner(executable.command, itemListArgs, runOpts)],
    ["work", runner(executable.command, workListArgs, runOpts)],
    ["worktrees", runner(executable.command, worktreePsArgs, runOpts)],
  ];

  if (opts.item) {
    const itemShowArgs = ["bot", "item", "show", "--id", opts.item, "--environment", "local", "--json"];
    if (opts.after) itemShowArgs.push("--after", opts.after);
    tasks.push(["item", runner(executable.command, itemShowArgs, runOpts)]);
  }

  const resolved = await Promise.all(tasks.map(async ([name, promise]) => {
    const res = await promise;
    if (!res.ok) return [name, res];
    const result = res.result;
    const valid = name === "item"
      ? result?.item && typeof result.item === "object" && !Array.isArray(result.item)
      : Array.isArray(result?.[name === "worktrees" ? "worktrees" : "items"]);
    if (valid) return [name, res];
    return [name, { ...res, ok: false, error: { code: "unexpected_payload", message: "Orca returned an invalid status result" } }];
  }));
  const rawByName = Object.fromEntries(resolved);

  const sources = {};
  for (const [name, res] of resolved) {
    sources[name] = {
      ok: res.ok,
      durationMs: res.durationMs,
      runtimeId: res.runtimeId ?? null,
      ...(res.ok ? {} : { error: res.error }),
    };
  }

  const items = rawByName.items.ok ? summarizeItemsResult(rawByName.items.result) : null;
  const work = rawByName.work.ok ? summarizeWorkResult(rawByName.work.result, { includeIdle: opts.includeIdle }) : null;
  const targetBot = opts.bot || items?.botName || work?.botName || null;
  const worktrees = rawByName.worktrees.ok
    ? summarizeWorktreesResult(rawByName.worktrees.result, { targetBot, includeIdle: opts.includeIdle })
    : null;
  const item = rawByName.item
    ? rawByName.item.ok
      ? summarizeItemShowResult(rawByName.item.result)
      : null
    : undefined;

  const missingSources = resolved.filter(([, res]) => !res.ok).map(([name]) => name);
  const okCount = resolved.length - missingSources.length;
  const status = okCount === resolved.length ? "ok" : okCount > 0 ? "partial" : "error";

  const coverage = {
    complete:
      status === "ok" &&
      !items?.nextCursor &&
      !worktrees?.truncated &&
      (worktrees?.omittedHosts?.length ?? 0) === 0,
    coveredHosts: worktrees ? worktrees.coveredHosts : null,
    omittedHosts: worktrees ? worktrees.omittedHosts : null,
    itemsHasMore: items ? Boolean(items.nextCursor) : null,
    worktreesTruncated: worktrees ? worktrees.truncated : null,
    missingSources,
  };

  const attention = buildAttention({ items, item, work, worktrees, sources, coverage, itemStatusFilter: opts.status });

  const payload = {
    ok: status === "ok",
    status,
    collectedAt,
    live: true,
    cached: false,
    environment: "local",
    executable,
    target: {
      bot: targetBot,
      ...(opts.item ? { item: opts.item } : {}),
    },
    coverage,
    sources,
    attention,
    items,
    work,
    worktrees,
    ...(opts.item ? { item } : {}),
  };

  return {
    exitCode: status === "ok" ? 0 : 1,
    payload,
  };
}

export function formatTextSummary(payload) {
  const lines = [];
  lines.push(
    `orca-status [${payload.status}] env=${payload.environment} bin=${payload.executable.command} (${payload.executable.source}) at=${payload.collectedAt}`
  );
  if (payload.target.bot) lines.push(`bot: ${payload.target.bot}`);
  if (payload.items) {
    lines.push(`items: returned=${payload.items.returnedCount} counts=${JSON.stringify(payload.items.counts)}`);
  } else {
    lines.push(`items: FAILED (${payload.sources.items?.error?.code}: ${payload.sources.items?.error?.message})`);
  }
  if (payload.work) {
    lines.push(`work: total=${payload.work.totalCount} active=${payload.work.active.length} failed=${payload.work.failedCount} byState=${JSON.stringify(payload.work.countsByState)}`);
  } else {
    lines.push(`work: FAILED (${payload.sources.work?.error?.code}: ${payload.sources.work?.error?.message})`);
  }
  if (payload.worktrees) {
    lines.push(
      `worktrees: relevant=${payload.worktrees.relevant.length}/${payload.worktrees.totalCount} truncated=${payload.worktrees.truncated} hosts=${JSON.stringify(payload.worktrees.coveredHosts)}`
    );
  } else {
    lines.push(`worktrees: FAILED (${payload.sources.worktrees?.error?.code}: ${payload.sources.worktrees?.error?.message})`);
  }
  if (payload.item?.item) {
    const { number, uid, status, title } = payload.item.item;
    lines.push(`item #${number ?? uid ?? payload.target.item}: ${sanitizeText(status, 80) || "unknown"}${title ? " " + title : ""}`);
  }
  if (payload.attention.coverageGaps.length) {
    for (const gap of payload.attention.coverageGaps) lines.push(`coverage-gap: ${gap}`);
  }
  if (payload.attention.nextActions.length) {
    lines.push("next:");
    for (const action of payload.attention.nextActions) lines.push(`  - ${action}`);
  }
  return lines.join("\n");
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`orca-status: ${message}\n`);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    process.stdout.write(usageText() + "\n");
    process.exitCode = 0;
    return;
  }

  const { exitCode, payload } = await collectOrcaStatus(opts);
  const out = opts.format === "text" ? formatTextSummary(payload) : JSON.stringify(payload);
  process.stdout.write(out + "\n");
  process.exitCode = exitCode;
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainEntry()) {
  await main();
}
