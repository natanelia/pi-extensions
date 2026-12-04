# Automatic compaction & in-session handoff

Smart, pricing- and phase-aware compaction with archived previous-session readback inside the same Pi session.

## How thresholds are resolved

`pi-compact-at` computes two thresholds automatically from `ctx.model`:

1. **Real price-cliff cap (`respectCostTiers: true`)**: reads `ctx.model.cost.tiers` for an actual rate jump (for example, `100k` on Haiku 5.5 -> `92k`, `272k` on GPT-6.1/6.2 -> `252k`, `200k` on legacy Claude 4 -> `184k`). Flat-priced 300k and 1M models (Gemini 4 Neon, Opus 5.5, Sonnet 5.5 on Cursor/Bedrock/Antigravity) get no artificial 200k cap.
2. **Active mid-task ceiling (`toolUse`)**: `min(thresholdTokens, priceCliffCap, floor(contextWindow * 0.88))` so active read/edit loops are never interrupted early, and Pi-Bolt's native 85% `prepareNextTurn` handles 272k/300k windows between turns without aborting.
3. **Idle-boundary threshold (`stopReason === "stop"`)**: when `idleThresholdTokens` is configured (for example `300000`), `min(activeTokens, idleThresholdTokens, floor(contextWindow * 0.75))` tidies up cleanly *after* the agent finishes its turn while the prompt cache is still warm.

## In-session handoff & readback

- **Automatic compaction**: archives the active epoch to `~/.pi/agent/handoff-archives/<sessionId>/epoch-NNN.json` (base64 images stripped), keeps Pi's `keepRecentTokens` cut point intact (`autoCleanSlate: false`), attaches a cache-stable archive and anti-re-read footer directly inside the `compactionSummary` via the `context` hook (never emitting a deferred `custom_message` after a `toolResult`), and enforces a 6-turn cooldown plus a 2-compaction consecutive mid-task cap.
- **Manual `/handoff [focus]`**: archives the active epoch and resets to a 100% clean slate (`firstKeptEntryId` points to a zero-token boundary entry) in the same Pi session ID.
- **Readback**: `read_previous_session` tool (`list`, `search`, `read`) and `/handoff-history`.

## Tests

- `npm test -w @nat/pi-compact-at`
- `npm run test:integration -w @nat/pi-compact-at`
