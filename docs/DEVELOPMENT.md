# Development

## Layout

```text
src/                         Rust server crate `zynthian-webui` (MIT)
  main.rs                    HTTP/WS routes, state, ctrldev commands, deck restore
  jack.rs                    JACK bindings, MIDI taps, realtime transforms, audio tap
  midi.rs                    ALSA/JACK device discovery, tap slots, router wiring
  launchpad.rs               Launchpad X/MK1 surface, LEDs, settings, mirror API
  seq_rpc.rs, seq_api.rs     zynseq bridge client and `/api/seq/*`
  snapshot_api.rs            snapshots + ZS3 orchestration over ctrldev
  vnc.rs, tls.rs             VNC RFB proxy, HTTPS listener
web/                         strict TypeScript SPA sources (MIT)
  app.ts                     UI, surfaces, mixer, presets, racks, mobile routing, Launchpad mirror
  seq.ts                     sequencer editor + playhead polling
  vnc.ts                     minimal RFB client over `/ws/vnc`
  audio-worklet.ts           PCM player worklet
  tsconfig.json              strict TypeScript, ES modules, emits ../../public? (see config)
public/style.css             styles (responsive desktop + compact shell)
ops/                         provisioning/deploy/check scripts (MIT)
addons/zynthian-bridge/      GPL-3.0-or-later companion daemon + shim + ctrldev (own LICENSE)
docs/                        architecture, API, deployment, UX, platform/Launchpad references
examples/                    curl tour, standalone note player, env template, cheatsheet
```

## Frontend

* TypeScript strict mode (`strict: true`, no `any`). No framework, no bundler: `tsc -p
  web/tsconfig.json` emits `public/app.js`, `public/seq.js`, `public/vnc.js`,
  `public/audio-worklet.js`. Generated JS is git-ignored and built during deploy.
* Build/type-check:

  ```bash
  npm install
  bash ops/build-web.sh    # tsc -p web/tsconfig.json
  # or: npm run typecheck
  ```

* UI state is intentionally vanilla DOM + canvas; keep shared helpers (`rackNodes`,
  `mixerStrips`, `buildSnapshotsBody`, device rows) reused between desktop and compact
  layouts. The compact breakpoint is `(max-width: 899px), (max-width: 1099px) and
  (max-height: 520px)`, mirrored in CSS and `web/app.ts`.
* Routes use hash fragments (`#/play`, `#/sound/{presets,params,fx}`, `#/seq`, `#/mix`,
  `#/more`, `#/more/{snapshots,screen,devices,about}`, `#/more/device/<name>`). Sheets
  (`decks`, `monitor`, `lphelp`) are overlay state, not routes.
* The browser pads view never drives hardware LEDs directly; it mirrors `/api/lp/state`
  and posts `/api/lp/action`. See `src/launchpad.rs` for the state machine.
* The browser never owns sequencer timing or pattern state. `web/seq.ts` calls
  `/api/seq/*`; the engine lives in the addon, persisted by Zynthian on the box.

## Rust server

* Tests: `cargo test --offline` (unit tests; some link-time dependencies require the
  fetched `vendor/aarch64-linux-gnu` libraries and the target-specific config; run
  natively where possible or cross-build tests for the Pi). Add unit tests beside the
  modules you change.
* Build for the box:

  ```bash
  bash ops/fetch-vendor-libs.sh
  cargo zigbuild --release --target aarch64-unknown-linux-gnu.2.28
  ```

  The binary links `libjack` dynamically from the target system; never commit fetched
  vendor libraries (`vendor/` is ignored).

## GPL addon (`addons/zynthian-bridge/`)

* Separate Cargo crate, separate binary, GPL-3.0-or-later. Keep GPL code out of the root
  crate and web front end.
* `src/main.rs` owns the JACK client `zynseq`, loads `libzynseq.so` via FFI, and serves
  framed JSON RPC (4-byte BE length + JSON; base64 blobs) over
  `/run/zynthian-bridge/seq.sock`.
* `zynseq_remote.py` is the ctypes-compatible proxy installed beside Zynthian's `zynseq.py`;
  `zynthian_ctrldev_webui.py` runs inside the Zynthian UI process as a ctrldev driver.
* Tests: `tests/rpc_smoke.py` (works against the live socket) and `tests/parity.py`
  (isolated local engine). Rust unit tests are cross-built and executed on the Pi; see the
  addon [README](../addons/zynthian-bridge/README.md) and [PROTOCOL.md](../addons/zynthian-bridge/PROTOCOL.md).
* Only one process may register the `zynseq` JACK client. Use
  `ops/upsert-zynseq-shim.sh` (with `--revert`) rather than restarting services by hand.

## Ops scripts

* All box changes are idempotent upserts using helpers in `ops/lib.sh` and
  `ops/remote/lib.sh`; edit config via `upsert_export`, `upsert_line`, `ensure_block`, and
  back up before changing upstream files. A second run with no delta must not restart
  services.
* Always bound remote health commands with `timeout` (e.g. `timeout 5 jack_lsp`). The
  helper scripts default to `ZHOST=zynthian.local`, `ZUSER=root`; never commit real host
  names or credentials.
* `ops/check.sh` is the fast health report used by deploy verification.

## Adding an API route

1. Add the route in `src/main.rs` (or the relevant module) with a typed request struct and
   JSON error shape consistent with neighbouring endpoints.
2. If it crosses the GPL boundary, extend the documented RPC in
   `addons/zynthian-bridge/` and `PROTOCOL.md`; keep the MIT side as a client of the
   documented protocol.
3. Update `docs/API.md` and add/adjust an example or test.
4. Run `bash ops/build-web.sh`, `cargo test --offline`, and a live check via `ops/check.sh`.

## Code style

* Rust: edition 2021, `rustfmt` standard style, small modules, explicit error handling;
  keep realtime JACK callbacks allocation-free and lock-free where practical.
* TypeScript: strict types, explicit return types on exported/helper functions, no `any`,
  null checks over non-null assertions where reasonable.
* Comments explain invariants and box quirks (JACK capture indices, engine globals,
  ctrldev protocol), not line-by-line mechanics.
