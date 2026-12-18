# Issue 07 — SPA push cleanup

**Status:** open
**Depends on:** 03, 04

## Objective

Remove poll-era naming and duplicated browser transport plumbing so the SPA
reflects the push architecture clearly without behavior changes.

## Key decisions

- Rename poll-era message tags/helpers to push/update names across
  `web/domain/messages.ts`, `web/core/update.ts`, `web/app.ts`, `web/tests`:
  - `StatePolled` → `StateUpdated`
  - `StatePollFailed` → `StateUnavailable` (or `StateUpdateFailed`; pick consistent)
  - `LpPolled` → `LpUpdated`
  - `MpkPolled` → `MpkUpdated`
  - `SeqStatePolled` → `SeqStateUpdated`
  - `SeqPlayheadPolled` → `SeqPlayheadUpdated`
  - `SeqArrangementPolled` → `SeqArrangementUpdated`
  - `SeqPollFailed` → `SeqUpdateFailed`
  - `SeqArrangementPollFailed` → `SeqArrangementUpdateFailed`
  - `seqPollState` / `seqPollPlayhead` / `seqPollFailed` helpers renamed
    (`applyPushedSeqState` / `applyPushedPlayhead` / `seqUpdateFailed` or
     similar) and imports updated.
  - Keep wire JSON field names and behavior identical; update tests and docs
    strings that refer to old tags so `grep -R "Polled"` is clean in web source/tests
    (except `mismatchPolls` internal optimistic-poll retry counter if retained;
    rename that too if practical to avoid misleading terminology).
- Extract a shared reconnecting WebSocket connection helper/utility used by
  `web/services/midi.ts` and `web/services/events.ts` (open/closed queues,
  socket Ref, close cleanup, reconnect loop, send/text helper). Keep
  `Events.watch(phrase)` resending watch on open after reconnect. Do not merge
  the two sockets yet; this is a focused dedupe.
- Centralize push frame decoding in `events.ts` if any helper duplication remains
  and test all frame types plus `resync` from issue 03/04. Ensure decode failures
  are ignored without killing the stream.
- Remove stale comments/docs referring to `/api/*` polling in SPA headers and
  `docs/UX.md`/`docs/ARCHITECTURE.md`/`docs/API.md` where outdated.

## Files

| file | change |
|---|---|
| `web/domain/messages.ts` | rename push message tags |
| `web/core/update.ts` | rename cases/helpers and imports |
| `web/core/sequencer.ts` | rename push apply/error helpers |
| `web/app.ts` | map push events to new messages |
| `web/services/events.ts` / `web/services/midi.ts` | shared reconnect helper, resync decode |
| `web/tests/*` | update message names; add helper/decoder tests; keep behavior coverage |
| `docs/*` | naming cleanup only where poll wording is stale |

## Steps

1. Do mechanical renames in one focused commit (message tags + helper functions),
   run `npm run typecheck && npm test && npm run bundle`; ensure no test logic
   changed except names/fixtures.
2. Implement shared WebSocket reconnect helper; refactor `Midi.layer` and
   `Events.layer` to use it; add tests where feasible (browser service layers
   are mostly tested via integration/simulator; keep runtime behavior identical
   — connection emitted on open/close, retry 1 s, watch resent on reconnect).
3. Update comments/docs and grep for `Polled`/`pollStream`/`poll-` remnants in
   `web/` and docs; ensure no obsolete references except legitimate internal
   terminology (e.g. optimistic mismatchPolls if kept; document).
4. Run simulator suite and live idle probe (still zero polling requests); verify
   reconnect/resync behavior after websocket/bridge interruption.

## Verification

- `npm run typecheck`, `npm test` (all 324+ pass), `npm run bundle`.
- Simulator integration suite ≥20 pass; live roll/record tests pass.
- `grep -R "Polled\|pollStream" web/ docs/` shows only intentional internal
  guards (or none), and no changed wire schema/behavior.
- Live browser idle probe still shows zero `/api/*` polling requests; reconnect
  emits resync correctly.
