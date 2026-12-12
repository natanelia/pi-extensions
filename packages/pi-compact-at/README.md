# Automatic compaction & in-session handoff

Smart, pricing- and phase-aware compaction with archived previous-session readback inside the same Pi session.

## How thresholds are resolved

`pi-compact-at` computes two thresholds automatically from `ctx.model`:

1. **Real price-cliff cap (`respectCostTiers: true`)**: reads `ctx.model.cost.tiers` for an actual rate jump (for example, `100k` on Haiku 5.5 -> `92k`, `272k` on GPT-6.1/6.2 -> `252k`, `200k` on legacy Claude 4 -> `184k`). Flat-priced 300k and 1M models (Gemini 4 Neon, Opus 5.5, Sonnet 5.5 on Cursor/Bedrock/Antigravity) get no artificial 200k cap.
2. **Active mid-task ceiling (`toolUse`)**: `min(thresholdTokens, priceCliffCap, floor(contextWindow * 0.88))` so active read/edit loops are never interrupted early, and Pi-Bolt's native 85% `prepareNextTurn` handles 272k/300k windows between turns without aborting.
3. **Idle-boundary threshold (`stopReason === "stop"`)**: when `idleThresholdTokens` is configured (for example `300000`), `min(activeTokens, idleThresholdTokens, floor(contextWindow * 0.75))` tidies up cleanly *after* the agent finishes its turn while the prompt cache is still warm.

## In-session handoff & readback

- **Automatic compaction**: archives earlier turns, keeps Pi's recent turns by default, and asks Pi's native summarizer to preserve the current goal, open questions, verified results, and next action. It does not make a separate model call.
- **Recovery handoff**: the [Recovery Handoff] footer in the summary identifies full, partial, failed, and changed reads on the active branch. It marks shell checks as time-sensitive. It does not replace an explicit read or save another copy of the tool output. File freshness uses modification times for up to 30 recent files, not a content comparison. It omits files it cannot check.
- **Idle cleanup**: waits for queued replies when compaction is discretionary. It does not defer hard limits or overflow recovery.
- **Manual `/handoff [focus]`**: archives the active epoch and resets to a 100% clean slate (`firstKeptEntryId` points to a zero-token boundary entry) in the same Pi session ID.
- **Native `/compact [focus]`**: keeps Pi's own instructions and adds the recovery footer to the resulting summary when available.
- **Readback**: `read_previous_session` tool (`list`, `search`, `read`) and `/handoff-history`.

## Progress checks

While tools are still running, Pi adds a short progress check at 15, 30 and 50 tool turns per user request. At 80k context tokens, it suggests a checkpoint. At 110k it suggests a phase handoff only if substantial work remains. Each context notice occurs once per in-memory epoch. Reloading or compacting starts a new epoch. These messages do not start a turn, write a file, or trigger compaction. Skip a handoff near completion or during stateful debugging. The 3,500-character brief is guidance, not a hard cut that could remove evidence.

## Tests

- `npm test -w @nat/pi-compact-at`
- `npm run test:integration -w @nat/pi-compact-at` (requires `pi-bolt` on PATH or `PI_BOLT_TEST_BIN`)
