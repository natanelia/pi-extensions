# @nat/pi-extensions

A collection of Pi extensions.

## Included extensions

- `@nat/pi-cursor-omp` — Cursor provider through the OMP harness.
- `@nat/pi-compact-at` — automatic compaction at a configurable token threshold.
- `@nat/pi-fast` — OpenAI Codex priority-service toggle via `/fast on|off`.
- `@nat/pi-model-tps` — inline model throughput display in tokens per second.

## Install

Install all four extensions globally:

```bash
pi install git:github.com/natanelia/pi-extensions
```

Install project-locally instead:

```bash
pi install -l git:github.com/natanelia/pi-extensions
```

Reload Pi with `/reload` after installation.

## Usage

- `/compact-at` shows the automatic compaction threshold.
- `/compact-at <tokens>` changes it. The setting is stored in `~/.pi/agent/compact-at.json`.
- `/fast on` and `/fast off` toggle OpenAI Codex priority service.
- Set `MODEL_TPS_WINDOW_SIZE` to control the number of completions used for the throughput window.

Cursor models additionally require `omp` on `PATH` and Cursor authentication.

## Development

```bash
npm install
npm run typecheck
npm test
```
