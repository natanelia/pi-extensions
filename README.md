# @nat/pi-extensions

A collection of Pi extensions.

> [!CAUTION]
> **`@nat/pi-antigravity` can put your Google account at risk.** It is an unofficial integration, and Google may suspend or permanently ban the account you use with it. Install or use it only if you accept the risk of losing that account. See its [package warning](./packages/pi-antigravity/README.md) before signing in.

## Included extensions

- `@nat/pi-antigravity` — unofficial Google Antigravity provider with a risk of account suspension or ban.
- `@nat/pi-cursor-omp` — native Cursor provider for Pi (no `omp` binary required).
- `@nat/pi-compact-at` — automatic compaction at a configurable token threshold.
- `@nat/pi-fast` — OpenAI Codex priority-service toggle via `/fast` or `/fast on|off`.
- `@nat/pi-subagent` — lean `explore`, `implement`, and `audit` delegation.
- `@nat/pi-model-tps` — inline model throughput display in tokens per second.
- `@nat/pi-prevent-sleep` — keep macOS awake with `caffeinate` while the agent is working.
- `@nat/pi-compact-tool-paths` — shorten workspace paths in tool-call history.
- [`@nat/pi-output`](./packages/pi-output/README.md) folds repeated progress lines on request and keeps a private copy of the original.

## Install

Requires Pi 0.84.0 or newer.

Install all extensions globally:

```bash
pi install git:github.com/natanelia/pi-extensions
```

Install project-locally instead:

```bash
pi install -l git:github.com/natanelia/pi-extensions
```

Reload Pi with `/reload` after installation.

### Subagent delegation

Ask the root model naturally, for example:

```text
Use the explore subagent to trace the authentication flow. Do not edit files.
```

The available roles are `explore` (read-only investigation), `implement`
(bounded implementation; runs alone), and `audit` (independent review). Up to
three independent read-only tasks may run in parallel. See
[`packages/pi-subagent/README.md`](./packages/pi-subagent/README.md) for the
full task contract.

## Usage

- `/login cursor` authenticates the native Cursor provider when needed.
- `/compact-at` shows the automatic compaction threshold.
- `/compact-at <tokens>` changes it. The setting is stored in `~/.pi/agent/compact-at.json`.
- `/fast` toggles OpenAI Codex priority service; `/fast on` and `/fast off` set it explicitly.
- Set `MODEL_TPS_WINDOW_SIZE` to control the number of completions used for the throughput window.
- `prevent-sleep` starts automatically on `agent_start` and stops when the agent is idle.

Cursor models use exact IDs such as `cursor/gpt-5.6-sol-medium` or `cursor/cursor-grok-4.5-medium`.

## Orca status helper

Use this optional command to check local Orca work. From this repository, run:

```bash
npm run orca:status -- --bot "ExampleBot" --item 42 --text
```

The helper runs `bot item list`, `bot work list` and `worktree ps` in parallel.
Add `--item` to include one item. Omit `--text` for JSON. The package also exposes
an `orca-status` executable when installed as a Node package.

- The helper makes fresh, local, read-only requests. It reports errors and gaps in coverage.
- It omits terminal previews and redacts common credential formats in summaries. It can still include local paths and other private status details. Review output before sharing it.
- If the helper is not available, use the native Orca CLI. Use that CLI for writes and remote hosts too.

## Development

```bash
npm install
npm run typecheck
npm test
```

## Attribution

`@nat/pi-cursor-omp` adapts Cursor protocol code from [Oh My Pi](https://github.com/can1357/oh-my-pi) 17.2.5 under the MIT License. See [`packages/pi-cursor-omp/LICENSE.oh-my-pi`](./packages/pi-cursor-omp/LICENSE.oh-my-pi).
