# Issue 04 — Push payload and record hygiene

**Status:** open
**Depends on:** 03

## Objective

Stop chatty/duplicated push traffic and make recording, scenes and handshake
snapshots efficient without regressing live previews or resync.

## Key decisions

- **Record preview coalescing**: `seq_record::RecordHandle::publish_status` is
  currently called on every captured note event/drain tick. Introduce a dirty
  flag + coalescing publisher:
  - structural transitions (start/stop/cancel, note added/finalized, held-note
    add/remove) mark dirty;
  - a recorder task (existing `spawn` loop, already event-driven when idle)
    publishes at most every ~50 ms (20 Hz) while recording/contains held notes,
    flushing immediately for start/stop/cancel (or within 50 ms for notes);
  - `elapsedSecs` and held-note preview durations update at that cadence, so
    UI gets smooth live previews without per-event bursts;
  - no timer runs while idle/not recording.
  `SeqRecordPushed` pending guard stays as is.
- **Scenes push with view**: instead of `{"type":"scenes"}` causing every SPA
  client to GET `/api/seq/scenes` (which does another `getState`), the server
  should compute `scenes_view` once on metadata change and push
  `{"type":"scenes","view":...}`; SPA normalizes/applies directly (hydrate
  active/names), or falls back to fetch only if shape absent. Keep restart/watch
  resync fetching `/api/seq/scenes` via HTTP once.
- **Handshake bootstrap dedupe**: `/ws/events` currently sends initial
  state/lp/mpk/scenes/arrangement/record while SPA Bootstrap fetches the same
  resources. Simplify handshake to one explicit `ready`/snapshot frame or remove
  initial snapshots and rely on `EventsReconnected` HTTP resync + explicit watch.
  Requirement: no lost updates between SPA startup and WS connect (server must
  send current snapshots after watch or SPA must fetch once after watch ack; pick
  one deterministic order and test).
- **Action echo suppression**: add a lightweight `rev`/last-event check so an
  action reply followed by an identical push does not re-render the same state
  twice where cheap to do (e.g. skip `seq` frame if last published payload equals
  new payload per connection; or include action revision). Measure first; do not
  add fragile content hashing if it risks suppressing real changes.

## Files

| file | change |
|---|---|
| `src/seq_record.rs` | dirty/coalesced publish path, recorder task cadence, flush on structural transitions; tests for publish interval/dirty state |
| `src/seq_scenes.rs` / `src/main.rs` | metadata watcher → compute & push scenes view; avoid browser refetch roundtrip |
| `src/main.rs` (`ws_events`) | handshake simplification/initial snapshot semantics; per-connection seq dedupe if adopted |
| `web/services/events.ts` | decode `scenes` view / ready / changed handshake frames |
| `web/core/update.ts` | apply scenes view directly (or fetch fallback); update tests |
| `web/tests/*`, simulator `server.py` | mirror shapes and tests; assert record burst coalescing |

## Steps

1. Baseline live/simulator record push frame rate during a 3-second key/MIDI burst
   (raw `/ws/events` socket) and record size. Use after-change comparison in
   evidence.
2. Implement record dirty/coalescing in `seq_record.rs` with unit-testable pure
   scheduling helpers; wake task on dirty; flush structural start/stop/cancel
   immediately; verify idle has no timer.
3. Push scenes view from server on metadata changes (compute once, publish
   `view`), update SPA to apply it without extra GET; keep resync GET path.
4. Decide and implement handshake/bootstrap ordering. Preferred: server sends one
   coherent `bootstrap` push frame once a `watch` is received (state/lp/mpk/
   scenes/arrangement/record + initial seq/playhead), and SPA accepts either that
   frame or existing REST bootstrap idempotently; remove redundant initial
   frames that duplicate REST. Test startup, reconnect, slow/fast WS connection
   order.
5. Optional echo dedupe: measure duplicate seq jobs/replies in a mutation burst;
   implement minimal safe dedupe (equal serialized payload per connection or
   skip-known `rev <= last`) with unit test; skip if complexity outweighs readout.
6. Mirror new event shapes in simulator; update `web/tests/events.test.ts`,
   `api.test.ts`/`ui.test.ts` assertions; run full suite; deploy and live probe.

## Verification

- Raw socket burst probe: record push frames coalesced to ≤20 Hz while recording
  and elapsed/held preview updates present; structural start/stop/cancel still
  arrive promptly; no frames while idle.
- Scenes rename/add/remove external API action: browser updates via one pushed
  scenes view, no extra `/api/seq/scenes` GET (verify request log); resync still
  works.
- Startup/reconnect traces show no duplicate/ordering regressions; stale rev
  guards remain covered.
- `npm run typecheck && npm test && npm run bundle`; simulator 20+; live
  roll/record and idle no-polling probes.
