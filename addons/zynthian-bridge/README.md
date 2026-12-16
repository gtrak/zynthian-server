# zynthian-bridge — GPL addon

`zynthian-bridge` is the **GPL-3.0-or-later** companion process of the
`zynthian-webui` instrument.  It is a separate crate and a separate binary: it
is never linked into the MIT Rust server or the web front end.

It links Zynthian's `libzynseq.so`, becomes the box's one **`zynseq` JACK
client**, and serves the sequencer's C API over a Unix socket, so that the
native Zynthian UI (through a Python shim, issue 03) and the MIT web client
(issue 04) can drive the same engine.

**State of this crate (issue 03 landed):** the daemon owns the engine and
serves the RPC; the native Zynthian UI drives it through the Python shim
`zynseq_remote.py` (deployed next to `zynseq.py` and selected by a marked
loader patch in it).  `ops/upsert-zynseq-shim.sh` builds/ships/starts this
addon and installs the shim + `zynseq.py` patch + systemd drop-in; a second run
with nothing changed restarts nothing, and `--revert` restores the local
library.  See `../../docs/DEPLOYMENT.md`.

## Why a separate process

The sequencer engine we want to own — Zynthian's `zynseq` — is GPL code, while
`zynthian-webui` is MIT.  GPL native code must not be linked into an MIT
binary, so the GPL part lives in its own process with its own licence, and the
MIT server talks to it across a process boundary (the Unix-socket RPC).  The
same boundary is where later GPL FFI (`libzyncore`, …) goes.

**`libzynmixer` is deliberately NOT linked here (issue 06 finding).**  It is
an in-process DSP library: strips live in process-global memory
(`g_channelStrips[]`) and its `init()` constructor opens its own JACK client
(`zynmixer_chan` / `zynmixer_bus`).  Zynthian's live mixer runs inside the
zynthian-ui process, so loading `libzynmixer` in the addon would create a
second, unrelated silent mixer and could never change the live mix.  Mixer
control stays on the ctrldev SysEx `{"cmd":"mixer"}` path (Rust-originated
for the Launchpad, no browser hop; audio never crosses the hop).  See
`../../docs/platform.md` §1.4 for the code evidence.

## Layout

| file | what |
|---|---|
| `src/main.rs` | the daemon: `init("zynseq")`, JACK port check, socket, signals |
| `src/ffi.rs` | bindings to `libzynseq.so` for the complete `libseq` surface the native UI uses (`USED_FNS`, plus `MISSING_FNS` for referenced-but-not-exported names), the `StepEvent` layout, the one global engine mutex, and the libjack start-up probe |
| `src/protocol.rs` | the wire framing: 4-byte big-endian length + JSON, base64 blobs |
| `src/server.rs` | per-connection tasks, the dispatch table (incl. the `g_pPatternBuffer` guard), the 10 ms state-change pump and their per-connection queues |
| `PROTOCOL.md` | the protocol reference: framing, argument mapping, every dispatched function, fan-out semantics |
| `zynseq_remote.py` | ctypes-compatible `RpcLibSeq` proxy shipped next to `zynseq.py` (issue 03) |
| `tests/rpc_smoke.py` | stdlib-only smoke test against the live socket (on the box) |
| `tests/parity.py` | bridge vs an isolated local `libzynseq` (`init("zynseq_test")`) in a child process |
| `zynthian_ctrldev_webui.py` | the Zynthian control-device driver that runs *inside* the Zynthian UI process.  It subclasses Zynthian's GPL `zynthian_ctrldev_base`, so it lives here under GPL rather than with the MIT server.  Commands cover chains/engines/presets/effects/mixer, Launchpad ownership (`lp_own`) and snapshots/ZS3 (`snapshot_*`, `zs3_*`, answered through per-request response files under `/tmp/zynthian-webui/responses/`).  `ops/upsert-ctrldev.sh` installs this one file to `zyngine/ctrldev_user/` on the box. |
| `LICENSE` | full GPLv3 text — verbatim copy of the box's `/zynthian/zynthian-ui/zynlibs/zynseq/LICENSE.txt` |
| `Cargo.toml`, `.cargo/config.toml`, `Cargo.lock` | crate manifest + aarch64 cross-build link config |

## Licence partition

* **This directory** (crate, `src/`, the ctrldev driver): GPL-3.0-or-later,
  full text in `LICENSE`.  Sources carry
  `SPDX-License-Identifier: GPL-3.0-or-later` headers.
* **The rest of the repo** — the `zynthian-webui` Rust crate, `web/` +
  `public/` SPA, the `ops/` scripts: MIT, declared as `license = "MIT"` in the
  root `Cargo.toml` (this repo has no separate MIT licence file).
* **`libzynseq.so`** (Zynthian's `zynseq` sequencer engine) is **not
  redistributed in this repository**.  `bash ops/fetch-vendor-libs.sh` copies
  it from the box into `vendor/aarch64-linux-gnu/` for link time only; that
  path is git-ignored.  Its upstream GPL source is Zynthian's own tree.
* **`libjack`** (JACK2, LGPL-2.1+) is linked dynamically (the daemon calls
  `jack_client_open`/`jack_get_ports` once at start-up to verify its client);
  `vendor/aarch64-linux-gnu/libjack.so.0` is a committed link-time copy of the
  box's library, resolved to the system copy at runtime.

Repo-wide summary: `../../NOTICE`.

## Upstream attribution

* **Zynthian / zynthian-ui** — <https://github.com/zynthian/zynthian-ui>,
  project home <https://zynthian.org>; the box runs branch `vangelis-2612.2`.
* **`zynseq`** — `zynlibs/zynseq/`, the step sequencer library this addon is
  built to host: Copyright (C) 2020-2025 Brian Walton
  <brian@riban.co.uk>, Zynthian project.  Its source headers state
  GPL-2.0-or-later; the tree ships the GPLv3 text as `LICENSE.txt`.
* **`zyngine` / `ctrldev` framework** — Zynthian project, GPL; our driver
  subclasses `zyngine.ctrldev.zynthian_ctrldev_base`.
* The `zynthian-webui` server, web UI and ops scripts are our own MIT code.

## Build

Once per checkout, from the repo root — fetches the link-time libraries
(`libjack`, `libzynseq`) from the box into `vendor/aarch64-linux-gnu/`:

```bash
bash ops/fetch-vendor-libs.sh
```

Then cross-build the addon from this directory:

```bash
cd addons/zynthian-bridge
cargo zigbuild --release --target aarch64-unknown-linux-gnu.2.28
```

Output: `target/aarch64-unknown-linux-gnu/release/zynthian-bridge` (aarch64
ELF).  Rust is never built on the Pi.

The link search path is `../../vendor/aarch64-linux-gnu` (relative to this
crate's directory, where cargo runs) and lives in `.cargo/config.toml`; the
libraries themselves are named by `#[link(name = "zynseq")]` /
`#[link(name = "jack")]` in `src/ffi.rs`.

## Run

On the box, deploy the whole stack (bridge + shim + ordering drop-in):

```bash
bash ops/upsert-zynseq-shim.sh       # build, ship, stop UI, start bridge, patch UI, start UI
bash ops/upsert-zynseq-shim.sh --revert   # restore local libzynseq.so and stop the bridge
bash ops/check.sh                    # asserts bridge active + socket + zynseq JACK client + shim
```

The bridge-only `ops/upsert-zynseq-bridge.sh` is still usable in a maintenance
window (it exits 3 while zynthian.service is active, because an unpatched UI
would register a second `zynseq` JACK client).

By hand, with the same environment as the unit:

```bash
LD_LIBRARY_PATH=/zynthian/zynthian-ui/zynlibs/zynseq/build /usr/local/bin/zynthian-bridge
# ZYNTHIAN_BRIDGE_SOCK=/tmp/seq.sock moves the socket (for tests)
```

Start-up log lines: `zynseq: init("zynseq") ok — JACK ports: ...` and
`zynthian-bridge <version> listening on /run/zynthian-bridge/seq.sock`.  A
failed `init()` (no jackd) exits non-zero so systemd restarts the unit when JACK
comes back.

## Tests

All tests run on the box (aarch64); the socket path can be overridden with
`ZYNTHIAN_BRIDGE_SOCK`.

* **Rust unit tests** (framing, base64, `StepEvent` layout, dispatch coverage,
  state-change fan-out).  They link `libzynseq.so`, so they are cross-built and
  run on the Pi:

  ```bash
  cd addons/zynthian-bridge
  cargo zigbuild --release --tests --target aarch64-unknown-linux-gnu.2.28
  # the test binary is emitted under target/aarch64-unknown-linux-gnu/release/build/…
  scp <test-binary> <user>@<box>:/tmp/zynthian-bridge-tests
  ssh <user>@<box> 'LD_LIBRARY_PATH=/zynthian/zynthian-ui/zynlibs/zynseq/build /tmp/zynthian-bridge-tests --test-threads=1'
  ```

* **RPC smoke** — every function in `PROTOCOL.md` with safe arguments, on the
  live socket (`python3 rpc_smoke.py`).  It saves and restores the engine state
  and writes only under `/tmp`; it resets the engine briefly, so prefer a quiet
  moment when the UI is running (it re-adds/restores its notes via `setState`).
* **Parity** — the state-affecting sequence (reset, tempo, note, control,
  program change, pattern/sequence getters, bpb, ppqn, progress, sequence name,
  `getState` JSON) against an isolated local `libzynseq` in a child process
  (`init("zynseq_test")`, never the live engine): `python3 parity.py`, exits
  non-zero on any mismatch.

## Protocol / roadmap

The wire protocol is documented in [PROTOCOL.md](PROTOCOL.md).

* **02** — zynseq FFI host, JACK client `zynseq`, Unix-socket RPC
  + state-change fan-out
* **03** — Python shim (`zynseq_remote.py` + `zynseq.py` patch) so the native
  Zynthian UI drives this engine
* **04** — MIT web client, `/api/seq/*`, browser editor mirroring the engine
* **05** — Launchpad surface in Rust with the sample-accurate note transform
* **06** — snapshots + ZS3 orchestration from the web API/UI (ctrldev
  `snapshot_list/save/load`, `zs3_list/save/load/next/prev`; MIT
  `/api/snapshots*`, `/api/zs3/*`; browser snapshots panel) and the
  `libzynmixer` in-process finding (no mixer FFI added)

The plan and per-issue contracts live in `.agents/plans/001-zynseq-bridge/`.
