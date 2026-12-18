# Issue 02 — Python native fast path + patch/deploy script

**Status:** open
**Depends on:** 01

## Objective

Cut the native Zynthian Python UI's transport polling overhead without changing
its public behavior: replace the 100 Hz pair of `update_beat()` +
`update_progress()` proxy RPCs (~200 calls/s) with one composite
`getTransportSnapshot()` call at ~50 Hz, and make the box-side patch repeatable,
verifiable, and reversible.

## Key decisions

- Patch only two box-owned upstream files with marked blocks:
  - `/zynthian/zynthian-ui/zynlibs/zynseq/zynseq.py` — add
    `update_transport(self)` that calls `self.libseq.getTransportSnapshot()`,
    updates `self.beat` (sending the same `SS_SEQ_BEAT` signal on change as
    `update_beat`), and assigns `self.progress` from the snapshot. Leave
    existing `update_beat()` / `update_progress()` methods intact for any other
    callers; `update_transport` is the new fast-loop entry point.
  - `/zynthian/zynthian-ui/zyngine/zynthian_state_manager.py` — change
    `fast_thread_task()` to call `self.zynseq.update_transport()` at most every
    20 ms while keeping `self.zynmidi_read()` and `sleep(0.01)` cadence. Use
    accumulated/monotonic scheduling (e.g. `next_transport = monotonic(); if
    now >= next_transport: ...; next_transport = now + 0.02`) so calls do not
    drift and never block MIDI reading.
- Keep 50 Hz transport cadence configurable in the inserted block as a constant
  (`TRANSPORT_POLL_INTERVAL = 0.02`) and document the tradeoff (progress/beat
  updates within ≤20 ms; MIDI read remains 100 Hz). If measurements show slow
  loop `update_state` is also significant, add a second composite
  (`tempo`/`bpb`/`playing_sequences` + destructive `getStateChange` words) only
  after measuring; do not complicate this issue speculatively.
- Patch script lives at `ops/upsert-zynseq-python-fastpath.sh` (follow
  `ops/upsert-zynthian-xrun-guard.sh` conventions): Linux/Python stdlib only,
  marker-bounded insertions, backups under `/root/backups/` + `.orig` next to
  files, abort without writing if an expected anchor is missing, `--revert`
  removes only our marker blocks and restores pre-patch bytes, `--restart`
  performs the safe warm restart order from `docs/DEPLOYMENT.md`. Never copy
  upstream GPL files into this repo.
- Must coexist with the existing `zynseq.py` loader shim markers
  (`# webui-zynseq-shim: begin/end`) without removing them; fastpath markers are
  independent (`# >>> webui-zynseq-fastpath: begin >>>` / end). Reverting
  fastpath leaves shim markers intact.

## Files

| file | change |
|---|---|
| `ops/upsert-zynseq-python-fastpath.sh` (new) | idempotent remote patch/revert/restart script; py_compile check; marker verification; safe warm restart |
| `ops/check.sh` | report `fastpath` installed/absent markers for both files |
| `addons/zynthian-bridge/zynseq_remote.py` | issue 01 proxy support consumed here (verify only; any proxy fix belongs to 01) |
| `docs/DEPLOYMENT.md` | usage, rollback, restart order, state-preservation note; link from `docs/DEVELOPMENT.md` / `README.md` where deployment scripts are listed |
| `docs/ARCHITECTURE.md` / `docs/platform.md` | note native transport polling now uses the composite RPC at 50 Hz |
| `docs/API.md` | if bridge protocol note needs cross-reference (issue 01 owns protocol detail) |

## Steps

1. Re-read `docs/DEPLOYMENT.md` safe warm restart section and existing ops
   scripts (`ops/upsert-zynthian-xrun-guard.sh`, `ops/upsert-ctrldev.sh`,
   `ops/lib.sh`) for remote helpers, backups, bounded waits, and check markers.
2. Write the patch script:
   - detect Python files and ensure anchors exist:
     - `def update_beat(self):` / nearby end of `update_progress` section in
       `zynseq.py` for inserting `update_transport` after `update_progress`.
     - `def fast_thread_task(self):` body lines containing
       `self.zynseq.update_beat()` and `self.zynseq.update_progress()` in
       `state_manager.py`.
   - Apply/replace marker blocks idempotently; backup once to `.orig` and
     `/root/backups/<timestamp>-...`; write via temp + `mv`; run box
     `python3 -m py_compile` on both patched files; print diff summary.
   - `--revert` strips marked blocks (or restores backups when no markers),
     verifies shim markers remain and py_compile passes.
   - `--restart` follows safe warm order: save/note current state, stop
     `zynthian-webui`, stop `zynthian` (bounded; existing patterns), start
     `zynthian` without webui, wait ~12 s for UI/driver, start webui, wait for
     `/api/state` + decks, verify services/JACK. Do not reboot; never leave webui
     stopped.
3. Add markers to `ops/check.sh`, docs, and usage instructions (default patch
   only vs `--restart`; `--revert`).
4. Deploy on box with live safety: capture `/api/seq/state`/state snapshot
   reference first, run patch, py_compile, verify idempotence with a second run
   (must report unchanged/no write), then `--restart`; verify services, decks,
   scenes, `/api/state`, `/api/seq/state`, journal clean, and native transport
   works.
5. Measure RPC call reduction and CPU:
   - `strace`/proxy instrumentation or a temporary counter on box: native
     transport RPC rate before vs after (expect ~200/s → ~50/s; `getTempo` +
     `getStateChange` ~10/s remain).
   - 8 s idle CPU samples for python, bridge, webui before/after under comparable
     box load (note host load explicitly).
   - Verify beat/progress updates: play a short temp scene / use bridge
     `getTransportSnapshot`, check beat changes and native UI journal/behavior,
     then stop and clean up; verify tempo/bpb change round trip and no regression
     in live roll/record UI tests + simulator suite.
6. Confirm revert path was tested (apply → revert → compare sha to pre-patch
   copies), then re-apply final version and leave box active with patch.

## Verification

- Script idempotent apply twice; `--revert` restores exact pre-patch sha; shim
  marker and py_compile checks pass; `ops/check.sh` reports markers.
- Live after restart: services active, 8 scenes/active 0 preserved, transport
  stopped, monitor off; native Python CPU ≥50% below re-derived baseline; native
  RPC calls ≥60% lower; no new zynthian/webui/bridge traceback or XRUN regression.
- `npm run typecheck && npm test && npm run bundle`; simulator suite 20 pass;
  live roll/record UI tests pass; `cargo check --tests` root/bridge pass.
- Docs list new script, rollback, and measured result; STATUS row cites measured
  output/evidence path.
