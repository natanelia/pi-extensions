# @nat/pi-extensions

A collection of Pi extensions.

## Included extensions

- `@nat/pi-cursor-omp` — native Cursor provider for Pi (no `omp` binary required).
- `@nat/pi-compact-at` — automatic compaction at a configurable token threshold.
- `@nat/pi-fast` — OpenAI Codex priority-service toggle via `/fast on|off`.
- `@nat/pi-model-tps` — inline model throughput display in tokens per second.
- `@nat/pi-prevent-sleep` — keep macOS awake with `caffeinate` while the agent is working.

## Install

Install all extensions globally:

```bash
pi install git:github.com/natanelia/pi-extensions
```

Install project-locally instead:

```bash
pi install -l git:github.com/natanelia/pi-extensions
```

Reload Pi with `/reload` after installation.

## Usage

- `/login cursor` authenticates the native Cursor provider when needed.
- `/compact-at` shows the automatic compaction threshold.
- `/compact-at <tokens>` changes it. The setting is stored in `~/.pi/agent/compact-at.json`.
- `/fast on` and `/fast off` toggle OpenAI Codex priority service.
- Set `MODEL_TPS_WINDOW_SIZE` to control the number of completions used for the throughput window.
- `prevent-sleep` starts automatically on `agent_start` and stops when the agent is idle.

Cursor models use exact IDs such as `cursor/gpt-5.6-sol-medium` or `cursor/cursor-grok-4.5-medium`.

## Development

```bash
npm install
npm run typecheck
npm test
```

## Attribution

`@nat/pi-cursor-omp` adapts Cursor protocol code from [Oh My Pi](https://github.com/can1357/oh-my-pi) 17.2.5 under the MIT License. See [`packages/pi-cursor-omp/LICENSE.oh-my-pi`](./packages/pi-cursor-omp/LICENSE.oh-my-pi).
