# Plan 001 — Push follow-ups, bridge hardening, and Python native fast path

**Status:** open
**Created:** 2026-12-18
**Baseline:** `e9f9bd3` (`refactor(push): replace polling with bridge/browser event push`)

## Why

The push rearchitecture removed browser polling and most server timer polling, but
left several known costs and follow-up seams:

1. The native Zynthian Python UI still spends ~23% CPU polling transport through
   `zynseq_remote.py` (`getBeat` + `getProgress` at 100 Hz from
   `state_manager.fast_thread_task`, plus 5 Hz `update_state`). This is overhead
   that does not buy us anything at 100 Hz and adds bridge lock traffic.
2. The bridge serializes `getState()` from libzynseq on every request (~65–130 ms
   under the global engine lock). Every webui push refresh, HTTP edit reply and
   native `refresh_state` pays that cost; a generation-invalidated bridge-side
   JSON cache is the obvious win.
3. `seq_events.rs` runs independent `seq` and `playhead` refresh loops triggered
   by the same bridge event. Their `rev` allocation can race (a playhead anchor
   can be dropped until the next tick) and duplicate per-trigger work.
4. Several push paths still have rough edges: coarse broadcast lag drops events,
   record previews publish per note event without coalescing/elapsed updates,
   `/ws/events` initial snapshots duplicate bootstrap requests, `scenes` pushes
   trigger a fresh `getState` fetch, inotify overflow is not handled, bridge
   subscriber reconnect logs every 500 ms, and the bridge-only deploy path is
   manual/state-sensitive.
5. The repository still carries poll-era message/helper names, duplicate
   WebSocket reconnect boilerplate, large monoliths (`src/main.rs`,
   `web/core/update.ts`, `web/core/sequencer.ts`), and a simulator push sender
   that recomputes snapshots every 150 ms even when idle.

Doing these in the order below preserves the current no-browser-polling invariant,
lowers the remaining live-box CPU/contention, and makes future bridge updates safe
and repeatable.

## What

Eight ordered issues under this folder:

| # | Issue | Focus |
|---|---|---|
| 01 | Bridge snapshot cache + `getTransportSnapshot` RPC | Reduce bridge `getState` cost and give Python one composite transport call |
| 02 | Python native fast path + patch/deploy script | Patch native `ynseq.py`/`state_manager.py` and proxy; cut native polling overhead |
| 03 | Unified push scheduler + resync/revision hardening | One trigger computes seq then playhead; lag/resync semantics |
| 04 | Push payload and record hygiene | Coalesced record status, direct scenes view, handshake/bootstrap cleanup |
| 05 | Watcher and bridge reconnect hardening | inotify overflow/debounce, backoff/logging, close handling |
| 06 | Bridge upgrade automation + Rust push verification | `ops/upgrade-bridge.sh` preserving engine/channels/JACK wiring; tests/probes |
| 07 | SPA push cleanup | Rename poll-era messages, shared WS reconnect helper, decoder cleanup |
| 08 | Structural and harness cleanup | Split `main.rs` / TS cores; make simulator push sender event-driven |

Issues 01 → 02 are deliberately sequenced because the Python fast path consumes
the composite bridge RPC. Issue 03 depends on 01's cache for cheap refreshes;
04–05 refine the event pipeline after 03. Issue 06 should land before any broad
live bridge deployment and can then be used to deploy 01/03. Issue 07 is a
mechanical cleanup after message/event changes settle. Issue 08 is last and
must be behavior-preserving.

## Non-goals

- Do not change piano-roll editing/selection/recording semantics or visual layout.
- Do not alter JACK realtime audio/MIDI semantics beyond the already-landed
  eventfd wakeups.
- Do not vendor or rewrite upstream Zynthian code in-repo; the Python fast path
  is applied on the box by a marked, idempotent patch script with backups and
  `--revert`, following the existing `ops/upsert-zynthian-xrun-guard.sh` pattern.
- Do not introduce new browser polling loops or replace the push channel with a
  new polling protocol.
- Do not overwrite user snapshots/decks/routes/setlists or leave temporary
  scenes/playback/recording/monitor enabled on the live box.

## Baseline (re-derive at issue pickup; do not trust stale numbers)

Current at plan time (`e9f9bd3`, before any issue):
- Web unit suite: 324 pass / 0 fail across 19 files (`npm test`).
- Simulator integration: 20 pass / 0 fail (`ops/integration/tests`).
- Live box (`zynthian.lan`): bridge/webui active; 8 scenes (active 0), transport
  stopped, monitor off; engine state was preserved through the push deploy.
- Idle 8 s interval CPU sample: native Python ~23%, bridge ~7%, webui ~2%.
- Live native transport loop calls `getBeat` + `getProgress` every 10 ms
  (~200 RPCs/s per native UI process) through `zynseq_remote.py`.
- Bridge `getState` direct socket timing ~61–130 ms depending on engine state.
- Local host constraint: `cargo check --tests` works; `cargo test`/bridge test
  binaries cannot reliably link `-ljack`/`libzynseq.so` for the host target, so
  executable Rust changes are verified on the box plus simulator/browser tests.

## Success criteria

A fresh session can close this plan when all of the following are true and
demonstrated with commands/output, not just counts:

1. **Python overhead reduced**: on the live box, under the same sampling method
   and comparable box state, the native Python UI idle CPU is at least ~50%
   below the re-derived baseline, and bridge RPC calls per second from the native
   transport loop are at least ~60% lower (expected ~200/s → ≤50/s with a 20 ms
   composite snapshot loop). Native visual/signal behavior still works: beat
   changes propagate on the beat, progress updates, tempo/bpb changes propagate,
   transport start/stop works, and no new tracebacks/XRUN regressions appear.
2. **Bridge state cache correctness and speed**: warm cached `getState` over the
   Unix socket returns in a few milliseconds and byte-identical state to an
   uncached read; every mutation (`addNote`/`removeNote`/notes batch, tempo/bpb,
   transport/play-state, clear/length, timing, scenes add/duplicate/remove/
   rename, undo/redo, `setState`, `reset`) invalidates it, and a mutation is
   visible on the next `getState` (verified with a stub/pure test and live probes).
   `getTransportSnapshot` returns `{beat, progress[33]}` matching the legacy
   getters and is documented in `addons/zynthian-bridge/PROTOCOL.md`.
3. **Python patch is safe/operable**: `ops/upsert-zynseq-python-fastpath.sh`
   applies idempotently, preserves unrelated shim/xrun markers, `--revert`
   restores the patched files byte-for-byte to their pre-fastpath state,
   `py_compile` passes, and `--restart` uses the documented safe warm restart
   order without losing decks/scenes; `ops/check.sh` reports marker status.
4. **Push ordering/resync**: a single push coordinator handles each bridge trigger;
   seq state is published before playhead for the same trigger, no anchor is
   dropped by rev ordering, and broadcast `Lagged` causes a coherent resync
   (verified by test/probe). No stale snapshot can regress newer state.
5. **Push payload hygiene**: record preview pushes are coalesced (no per-MIDI-event
   chatty stream) while still showing held/elapsed preview progress; scenes
   metadata pushes carry an applicable view or avoid redundant `getState` fetch;
   browser reconnect/bootstrap does not duplicate work or lose updates.
6. **Operability**: `ops/upgrade-bridge.sh` preserves live engine state across a
   bridge-only upgrade (including channel enable flags and JACK wiring) and is
   verified on the box; no manual SIGSTOP/restore dance is needed afterwards.
7. **No regressions**: `npm run typecheck`, `npm test` (>= current 324), `npm run
   bundle`, `cargo check --tests` (root), bridge `cargo check --tests`, simulator
   suite (>=20), live push/audio/roll/record probes all pass. Live box is left
   with 8 scenes active 0, transport stopped, monitor off, services active.
8. **Cleanup completed**: no poll-era names remain for push messages/helpers;
   shared WS reconnect/decoder tests cover both services; inotify overflow and
   bridge reconnect behavior are tested; simulator push sender only wakes on
   events/timers that are actually needed; structural splits preserve all tests.

## Execution notes (for the next session)

- Read first: this plan, `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT.md`,
  `docs/API.md`, `addons/zynthian-bridge/PROTOCOL.md`, and the issue file being
  implemented. Per plan-process, write `.agents/tasks/issue-NNN-impl.md` when
  picking up an issue; do not rewrite issue files during execution.
- Every live mutation/restart must follow the existing live-box safety rules:
  temp scenes via `/api/seq/scene/add` and remove with `scene/stop` then
  `scene/remove`; do not overwrite snapshots/decks/routes; leave no playback,
  recording, monitor, or temp scene running; use the safe warm restart order in
  `docs/DEPLOYMENT.md` for any Zynthian UI restart.
- Bridge state preservation (manual until issue 06): save `getState` raw JSON
  (`python3` socket probe on the box), briefly `SIGSTOP` `zynthian_main.py`,
  stop/install/start `zynthian-bridge` with a ≥45 s startup wait (JACK `init`
  was observed ~13 s while UI was paused), restore via `setState`, call
  `enableChannel(chan, true)` for all live deck channels from the saved state
  (raw `setState` does not restore `m_bEnabled`; newly added phrases otherwise
  get `repeat=0` and ignore play state), reconnect missing `zynseq` JACK ports
  with `jack_connect` (`zynseq:output` → `ZynMidiRouter:step_in`,
  `ZynMidiRouter:step_out` → `zynseq:input`, metronome → `zynmixer_bus:input_01a/b`
  — see DEPLOYMENT for exact names), then `SIGCONT` and verify state hash,
  `/api/seq/state`, services and journal. Issue 06 automates this.
- Pure Python patch rules: marker blocks (`# >>> webui-zynseq-fastpath: begin >>>`
  / `# <<< webui-zynseq-fastpath <<<`), backup originals once (under
  `/root/backups/` and next to the file), never modify unrelated lines, run
  `python3 -m py_compile` (box Python) before restart, abort if anchors are
  missing, and support `--revert`. Do not copy upstream GPL files into this repo.
- Local build/deploy commands used by the repo:
  - `npm run typecheck && npm test && npm run bundle`
  - `cargo check --tests` (root) and `(cd addons/zynthian-bridge && cargo check --tests)`
  - `(cd addons/zynthian-bridge && cargo zigbuild --release --target aarch64-unknown-linux-gnu.2.28)`
  - simulator: `SIM_PORT=8099 SIM_PUBLIC=public python3 ops/integration/simulator/server.py` + `INTEGRATION_TARGET=sim SIM_URL=http://127.0.0.1:8099 BASE_URL=http://127.0.0.1:8099 NODE_TLS_REJECT_UNAUTHORIZED=0 bun test --timeout 60000 ops/integration/tests` (store simulator PID in `/tmp/zwui-sim.pid`; never use `pkill`/`pgrep -f`).
  - webui deploy: `VNC_PASS=zynthian ZHOST=zynthian.lan bash ops/deploy-webui.sh`.
  - live probes: `INTEGRATION_TARGET=url BASE_URL=https://zynthian.lan:8443 NODE_TLS_REJECT_UNAUTHORIZED=0 bun test --timeout 60000 ops/integration/tests/ui.test.ts -t "piano roll paints"` and `"records keyboard notes"`.
- After each issue: update `.agents/plans/STATUS.md` in the same commit as the
  code, cite concrete evidence (command, output/exit, live probe result), and
  do not claim live verification without running it on the box.

## Task order

```
01 bridge cache + transport RPC
 ├── 02 Python native fast path + patch script
 └── 03 unified push scheduler + resync/revs
       ├── 04 push payload/record hygiene
       ├── 05 watcher/reconnect hardening
       └── 06 bridge upgrade automation + Rust push verification
             └── 07 SPA push cleanup (after 03/04 message/event changes)
                   └── 08 structural + simulator cleanup (behavior-preserving, last)
```
