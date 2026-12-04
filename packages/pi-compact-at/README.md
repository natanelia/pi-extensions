# Automatic compaction & in-session handoff

The default threshold is 200000 tokens (configurable via `~/.pi/agent/compact-at.json` or `/compact-at <tokens>`). Default mode is `handoff` (`/compact-at mode handoff|compact`).

## In-session automated handoff

When context crosses the threshold (or when you run `/handoff [focus]`):

1. The full active agent segment ("epoch") is archived to `~/.pi/agent/handoff-archives/<sessionId>/epoch-NNN.json` with base64 images stripped.
2. A clean-slate handoff summary replaces the entire prior epoch (`firstKeptEntryId` points to a zero-token boundary metadata entry), dropping context back to a fresh window while staying in the exact same Pi session ID and scrollback.
3. Both the agent (`read_previous_session` tool: `list`, `search`, `read`) and the user (`/handoff-history [list | <epoch> [offset] | parent | search <query>]`) can read back previous epochs or a linked `parentSession` JSONL file at any time.
4. Unfinished tool batches automatically resume from the fresh handoff brief; completed answers do not restart; native overflow split-turn recovery runs untouched.

## Tests

From the repository root, run:

- `npm test -w @nat/pi-compact-at` for unit tests (threshold + handoff archive readback).
- `npm run test:integration -w @nat/pi-compact-at` for Pi-Bolt RPC integration tests.
