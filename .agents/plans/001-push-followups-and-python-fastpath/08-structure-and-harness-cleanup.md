# Issue 08 — Structural and harness cleanup

**Status:** open
**Depends on:** 01–07 (behavior-preserving; do last)

## Objective

Reduce monolith size/ownership ambiguity and make the simulator push emulation
event-driven, without changing user-visible behavior.

## Key decisions

- **Rust module split** (behavior-preserving, no wire changes):
  - Extract from `src/main.rs` (~2.3k lines) into focused modules:
    - `src/api_state.rs` (or `state_api.rs`): `api_state_payload`,
      `publish_api_state`, state route, listener-change publish hooks.
    - `src/ws.rs`: `/ws/midi`, `/ws/audio`, `/ws/events`, `/ws/vnc` route bodies
      (keep auth/route macro discovery working; verify with topcoat route
      discovery on `cargo check` and live smoke).
    - `src/zynthian_state.rs` or keep cache/read in `main`? Prefer move
      `ZSTATE_FILE`, cache, `read_zynthian_state_*`, `state_json` helpers into
      `src/zstate.rs`.
  - Keep `AppState`, startup wiring and route registration easy to find; do not
    move GPL-hosted code or change Cargo dependency boundaries.
  - Optional: split `src/seq_api.rs` pure view derivation vs RPC handlers only
    if low risk; do not split `launchpad.rs`/`mpk.rs` in this plan (large hardware
    state machines with existing tests).
- **TypeScript core split** (behavior-preserving; can be split into two smaller
  commits):
  - `web/core/update.ts` 4.8k → domain modules under `web/core/update/` (or
    sibling files) by reducer area (e.g. `bootstrap.ts`, `sound.ts`, `seq.ts`,
    `roll.ts`, `record.ts`, `arrangement.ts`, `decks.ts`, `routes.ts`,
    `snapshots.ts`, `session.ts`) with `update.ts` dispatching. Keep the exported
    `update`/`initialUpdate` contract and all tests passing unchanged.
  - `web/core/sequencer.ts` 2.4k → split note/geometry helpers, selection/clipboard,
    recording/quantize/client clock, playhead clock, scenes/arrangement adapters.
    Re-export names from `sequencer.ts` only if other modules/tests rely on path;
    preferable keep a thin barrel to limit churn, or update imports in a mechanical
    commit.
  - This is high-churn; do it only after functional issues land and verify tests
    byte-identical (same test count/expectations).
- **Simulator push sender** (`ops/integration/simulator/server.py`):
  - `ws_events_loop` sender currently recomputes all snapshots every 150 ms even
    when idle (test harness only). Make it condition-driven for idle state and
    use a timeout only while transport is playing/recording (clock/playhead
    needs periodic updates), keeping mutation latency immediate via existing
    `notify_events()` / `EVENTS_COND`.
  - Remove unused local variables (`ver`, `snapshots` etc.) and keep snapshots
    bounded/deterministic; ensure integration test timing stays reliable.
- **Docs/cleanup**: remove stale TODO/poll wording in touched modules, ensure
  headers describe current architecture; update integration docs if simulator
  timing changed.

## Files

| file | change |
|---|---|
| `src/main.rs` → `src/zstate.rs`, `src/api_state.rs`, `src/ws.rs` | move state helpers/WS routes; update `mod` declarations/imports |
| `web/core/update.ts` | split reducer domain modules + dispatcher |
| `web/core/sequencer.ts` | split pure sequencer helpers/clock/record/selection modules |
| `ops/integration/simulator/server.py` | event-driven push sender |
| `docs/ARCHITECTURE.md` / `docs/DEVELOPMENT.md` | reflect module map if files moved |

## Steps

1. Start with simulator sender cleanup (low risk): change wait strategy, remove
   dead locals, run full simulator suite + record push probes to confirm latency.
2. Rust module split: move code incrementally (one module per commit or one
   branch commit per module), `cargo check --tests` after each; build/deploy
   webui and run live smoke (services, `/api/state`, `/api/seq/*`, `/ws/events`,
   `/ws/audio`, `/ws/midi`).
3. TS split: one domain group at a time; after each, `npm run typecheck &&
   npm test && npm run bundle`; preserve all exports/behavior. Run simulator
   suite and live idle probe.
4. Finish with docs/module-map update, grep for stale references, STATUS evidence.

## Verification

- Behavior-preservation gates: test count and assertions unchanged (≥324 web,
  ≥20 integration), all pass; typecheck/bundle; root `cargo check --tests`;
  browser console clean; live push/audio/roll/record smoke pass.
- Simulator idle CPU/wake behavior improved (can inspect sender loop via log/test
  or measure that no snapshot recomputation happens during idle wait; mutation
  push latency remains ≤ one immediate condition wake).
- No wire protocol, API shape, UI markup, or runtime behavior changes introduced;
  document any file-map updates in ARCHITECTURE/DEVELOPMENT.
