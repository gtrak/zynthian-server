# Issue 06 — Bridge upgrade automation + Rust push verification

**Status:** open
**Depends on:** 01, 03 (and can be used to deploy them if ordered first)

## Objective

Make bridge upgrades repeatable and state-safe, and add executable/compiled
verification for the new push/event code paths.

## Key decisions

- Add `ops/upgrade-bridge.sh` that preserves live engine state across a
  bridge-only binary replacement:
  1. Preconditions: `zynthian-bridge` active and socket exists; build/upload new
     binary path (accept `--binary <path>`; default `addons/.../target/.../zynthian-bridge`
     if present; optionally build with `cargo zigbuild` when missing — follow
     existing ops script conventions).
  2. Save current engine state raw JSON via bridge `getState` to
     `/root/backups/zwui-engine-state-<ts>.json` (keep until success; retain on
     failure for recovery); capture current `jack_lsp -c`/zynseq port connections.
  3. Locate native UI Python PID safely (`ps -eo pid,args | awk` matching
     `zynthian_main.py`, not pkill/pgrep -f); `trap` always `SIGCONT`s it and
     restores on error.
  4. `kill -STOP` UI Python; `systemctl stop zynthian-bridge` bounded; install
     new binary atomically; `systemctl start zynthian-bridge`; wait up to **45 s**
     for active service + socket (observed JACK init can take ~13 s while UI is
     paused; do not use the old 10 s timeout).
  5. Restore state via `setState` blob; verify returned JSON/pattern count/hash
     equals saved state (ignoring non-state differences; state JSON should match).
     Call `enableChannel(chan, true)` for every live deck MIDI channel from
     `/api/state` or `/tmp/zynthian-webui/state.json` chains (raw `setState` does
     not restore `m_bEnabled`; newly added phrases get `repeat=0` and won't play
     otherwise). Ensure channel list comes from state/current decks, not all 16
     blindly.
  6. Restore missing `zynseq` JACK connections via `jack_connect`:
     `zynseq:output → ZynMidiRouter:step_in`,
     `ZynMidiRouter:step_out → zynseq:input`,
     `zynseq:metronome → zynmixer_bus:input_01a` and `input_01b` (only add if
     missing; verify with `jack_lsp -c`).
  7. `SIGCONT` UI; wait briefly; verify services active, state view/scene count,
     `/api/seq/state` rev/notes intact, `/api/health` ok, journal no new
     tracebacks. On any failure leave service recoverable and print exact saved
     state path/recovery commands; exit nonzero.
  - No reboot; safe service ordering; supports `--dry-run`/`--help` ideally;
    never runs if transport is playing (abort unless stopped) or refuses without
    explicit `--force`? Prefer require stopped transport and monitor off; stop
    transport gracefully if needed only via API with explicit message.
- Add a host-runnable/compiled Rust verification strategy given the known link
  constraint:
  - keep pure unit tests in `events.rs` / `file_watch.rs` / new pure coordinator
    helpers;
  - add bridge `server.rs` unit tests for cache invalidation and
    `getTransportSnapshot`/dispatch classification as compile-checked;
  - add a **box-side or simulator-side protocol probe script** (e.g.
    `ops/integration/probes/push_probe.py` or Bun test helper runnable against
    live/sim) that opens `/ws/events` + bridge Unix socket, watches phrase 0,
    verifies initial/seq/playhead/record/lag-resync frames and rev ordering. Keep
    it deterministic and bounded (timeout, no infinite loop).
  - Document in the issue report which tests executed vs compile-checked only;
    do not call `cargo check` a runtime test.

## Files

| file | change |
|---|---|
| `ops/upgrade-bridge.sh` (new) | state-safe bridge-only upgrade automation + docs |
| `docs/DEPLOYMENT.md` | replace manual bridge-only upgrade note with script usage/rollback/recovery |
| `docs/DEVELOPMENT.md` / `README.md` | mention script |
| `src/events.rs`, `src/file_watch.rs`, `addons/zynthian-bridge/src/server.rs` | pure/unit tests for cache/watcher/flags |
| `src/seq_events.rs` / new testable coordinator helpers | ordering tests |
| `ops/integration/tests/` + `ops/integration/simulator/server.py` | push probe coverage (if added as test helper); keep suite deterministic |
| `docs/INTEGRATION.md` | document push probe/test coverage and compile-vs-run constraint |

## Steps

1. Implement `ops/upgrade-bridge.sh` following existing `ops/*.sh` style
   (`lib.sh` helpers, zremote, backups, safe order); test `--dry-run`; verify
   script syntax `bash -n`.
2. Test on live box with a controlled bridge restart **using current binary**
   (no-op version) or the next issue-01 build: verify state hash preserved,
   channels enabled, JACK wiring restored, UI resumed, scenes/notes intact,
   services healthy, no journal errors; then verify scene add+play works (temp
   scene cleaned up) to confirm channel flags.
3. Add/extend tests as above; run pure tests/builds; run box-side probe against
   live and simulator suite. Keep probe bounded and document exit criteria.
4. Update DEPLOYMENT manual procedure pointer to script and recovery behavior.
5. Record exact evidence (hashes, service states, script output) in STATUS row
   and commit.

## Verification

- `bash -n ops/upgrade-bridge.sh`; live run on box preserves engine state byte-for-byte
  (`getState` sha/pattern count/scene notes before/after), live deck channels
  enabled, all expected `zynseq` JACK connections present after run, all three
  services active, no journal tracebacks, temp add+play+remove succeeds.
- Push probe on live + simulator: watched phrase receives seq/playhead updates,
  rev ordering verified, resync behavior verified; bounded timeouts.
- `cargo check --tests` root/bridge; `npm run typecheck/test/bundle`; simulator
  suite; live roll/record tests.
- STATUS evidence cites script path, state hashes, probe/test output.
