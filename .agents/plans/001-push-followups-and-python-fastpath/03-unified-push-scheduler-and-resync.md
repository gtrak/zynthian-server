# Issue 03 — Unified push scheduler + resync/revision hardening

**Status:** open
**Depends on:** 01

## Objective

Replace the two independent `seq`/`playhead` refresh tasks and per-connection
lag-skip behavior with one deterministic push coordinator and coherent resync,
so a trigger computes state then playhead in order and event loss is recoverable.

## Key decisions

- One `seq_events` refresh loop handles both streams. `events::EventBus` keeps
  two refresh flags (`seq_dirty`, `playhead_due`) behind a single `Notify`:
  - `change` event → `seq_dirty = true`, `playhead_due = true`
  - `playhead` tick → `playhead_due = true`
  - new watched phrase / reconnect → both true
  The loop swaps flags once, then:
  1. if `seq_dirty`: fetch one `getState_rev` snapshot (now cheap via issue 01
     cache), compute `SeqStateView` for all watched phrases, publish `seq`
     frames;
  2. if `playhead_due` (or always after a changed state if playing/transport
     changed): compute and publish `playhead` frames for watched phrases after
     the seq frames, so the same trigger never produces a playhead rev lower than
     the just-published seq rev.
  - If no watched phrases change and only playhead is due, skip seq fetch.
- Event revision/order:
  - Keep monotonic `SeqStateView.rev` / `SeqPlayheadView.rev` behavior.
  - Add a per-connection monotonically increasing `seq` field to all server
    push frames (or envelope) only if needed for SPA ordering; at minimum ensure
    `resync` has explicit semantics. Audit LP/record/arrangement/scenes pushes
    for action-reply races; add a monotonic view `rev` to LP (MPK already has
    `rev`) or document why each stream is safe. Do not break simulator shapes.
  - Make `ws_events` on broadcast `RecvError::Lagged` send a coherent `resync`
    frame (or close with resync on reconnect) rather than silently dropping
    events; SPA treats `resync` like reconnect (requests refresh + server
    triggers fresh watch/seq/playhead snapshots).
- Keep the bridge `subscribe` protocol unchanged (`change`/`playhead` events);
  scheduling lives in webui.

## Files

| file | change |
|---|---|
| `src/events.rs` | single refresh flags/notify API; tests for coalescing; optional event sequence helper |
| `src/seq_events.rs` | merge two tasks into one sequential coordinator; deterministic seq→playhead publishing; retry/resync on watch changes |
| `src/main.rs` | `ws_events` Lagged handling/resync frame; watch triggers request combined refresh; close/ping handling if needed |
| `web/services/events.ts` | decode `resync` (or reconnect event) and expose reconnect/resync stream behavior |
| `web/app.ts` / `web/domain/messages.ts` | handle resync event if distinct; ensure no duplicate refresh storms |
| `src/launchpad.rs` / `src/mpk.rs` / `src/seq_record.rs` / `src/seq_arrangement.rs` | add LP view rev if adopted; verify pushed views are monotonic/deduped |
| `docs/API.md`, `docs/ARCHITECTURE.md` | document single coordinator, resync semantics and revision rules |

## Steps

1. Add tests for the refresh flag coalescing (multiple triggers while one
   refresh is running produce exactly one follow-up; both flags preserved).
2. Refactor `seq_events::spawn` into one task:
   - setup/logic extracted into testable functions where possible
     (`refresh_once` processing order);
   - watchers added/removed while computing trigger a follow-up without losing
     phrases; snapshot phrase list per cycle and re-check after cycle.
3. Add `ws_events` Lagged → `{"type":"resync"}` frame (or close + reconnect) and
   ensure the connection's watched phrases remain registered; request seq/playhead
   refresh for that connection phrase set. Update `Events` service decode and
   SPA `EventsReconnected`-style handler (avoid double RefreshAll if initial state
   frame also arrives; test).
4. Audit all push streams for stale action-reply vs push ordering. Add LP `rev`
   if an action reply/push race is possible (e.g. LP action returns view then
   push event arrives older; compare rev like MPK); add tests for each new rev.
5. Run unit tests, simulator suite, build/deploy webui; live probe: trigger
   mutations during playback, assert seq/playhead rev ordering per trigger (from
   a subscribed raw socket), plus force/reason about Lagged path via unit test
   (cannot easily flood broadcast live without a slow client; can add bounded
   test using a deliberately paused receiver in Rust/pure test and loopback
   probe).
6. Update docs and STATUS evidence.

## Verification

- Web unit tests cover refresh coalescing and resync handling; simulator tests
  pass; live push probe shows seq before playhead with increasing revs and no
  dropped anchor on change triggers.
- Raw socket test: subscribe/watch, mutate + play, collect frames for several
  triggers; every trigger that publishes both has `playhead.rev > seq.rev` and
  no stale lower-rev frame overwrites newer model state.
- Browser idle probe shows no new polling requests; reconnect still resyncs.
- `cargo check --tests` root; web typecheck/test/bundle; live roll/record tests.
