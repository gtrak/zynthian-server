# Architecture

`zynthian-server` is a control plane and performance bridge for a headless Zynthian
instrument. It deliberately keeps three concerns separate:

1. **Realtime performance** — MIDI and audio move through JACK on the box with as little
   software in the path as possible.
2. **Engine ownership** — the GPL `zynseq` sequencer engine is hosted by a separate GPL
   daemon; chain/mixer/snapshot state lives in the Zynthian UI process and is reached
   through its control-device interface.
3. **Presentation** — a strict TypeScript **Effect UI** SPA renders surfaces and sends
   intent through a pure Elm-style core; it does not schedule notes or own pattern data.

## Process and licence map

| Component | Language | Licence | Runs where | Role |
|---|---|---|---|---|
| `zynthian-webui` (`src/`) | Rust | MIT | Box systemd service | HTTP/HTTPS, WebSockets, JACK MIDI/audio bridge, Launchpad surface, REST API |
| Front end (`web/` → `public/`) | TypeScript (strict) + Effect 4.2.1 | MIT | Browser | Effect UI instrument UI, mirror/remote controls, monitor, VNC, sequencer editor |
| `zynthian-bridge` (`addons/zynthian-bridge/src`) | Rust | GPL-3.0-or-later | Box systemd service | Owns the single `zynseq` JACK client and appends RPC API over `libzynseq.so` |
| `zynseq_remote.py` | Python | GPL-3.0-or-later | Box (loaded by Zynthian UI) | ctypes-compatible RPC proxy replacing the local `libseq` loader in `zynseq.py` |
| `zynthian_ctrldev_webui.py` | Python | GPL-3.0-or-later | Inside Zynthian UI process | SysEx RPC endpoint for chains, presets, FX, mixer, snapshots, ZS3, Launchpad ownership |
| `ops/` | Bash/Python | MIT | Workstation + box | Idempotent provisioning, build, deploy, health checks |

The GPL boundary is a real process boundary: no GPL code is linked into the MIT server
or served to the browser.

## Request/data flow

### Browser to server

* Static files (`/`, `/style.css`, generated `*.js`) are embedded/served by the Rust
  server. The UI is a single-page app with hash routes; on small displays (≤899px wide,
  or ≤1099px wide and ≤520px tall) it switches to a compact top-tab shell.
* `/api/*` routes provide state reads and commands (see [API.md](API.md)).
* `/ws/midi` carries binary MIDI frames both ways:
  * browser → server: `0x01` synth/router MIDI, `0x02` hardware-device MIDI, `0x03` panic,
    `0x04` SysEx to devices;
  * server → browser: `0x10 <device-index> <midi...>` tapped hardware input.
* `/ws/audio` streams the master-bus PCM tap to the monitor.
* `/ws/vnc` exposes an RFB proxy so the browser can view/control the real Zynthian UI.

### Frontend architecture (Effect UI / Elm)

`web/` is a pure functional core surrounded by Effect service edges:

* `web/domain/` — Effect `Schema` domain model, tagged `AppMessage`/`CoreCmd` unions and
  history types.
* `web/core/` — pure transitions: `update.ts` maps `(model, message) -> [model, commands]`;
  sequencer reconciliation, deck rules, Launchpad state, canvas hit-testing, monitor
  jitter/buffer, snapshot state and the RFB/VNC decoder are pure modules covered by tests.
* `web/app.ts` — root `Html.component` (`init`, `update`, `view`, `subscriptions`). Polling
  streams, WebSockets, timers and global window events are Subscriptions; all state
  changes go through `update`.
* `web/services/` — Effect `Context.Service`/`Layer` boundaries: typed `Api` over
  `HttpClient` with Schema decoding at the edge, Command services (message / queue for
  ordered sequence edits / switch-group for knob-mixer debounce), MIDI and monitor
  WebSockets, AudioWorklet PCM player, platform APIs.
* `web/view/` and `web/mounts/` — pure Html view builders and canvas mounts (surface,
  knobs, VNC) for the desktop workspace and compact shell; presentation is derived from
  the model only.
* Tests (`web/tests/`, `bun test web/tests`) exercise the pure core, Schema normalisation,
  VNC decoder, Effect layers and `Story.make`/Scene Elm stories. Type-checking is strict
  (`tsc --noEmit`), bundling is `esbuild` during `ops/build-web.sh`.

### Rust server (`src/`)

* **`jack.rs`** — raw `libjack` bindings: MIDI input tap ports, `webui:midi_out` and
  per-device outputs, audio capture of the master bus, and a lock-free/fixed-table
  realtime callback. MIDI transforms (including Launchpad pad-note routing to the armed
  deck) happen here at event time.
* **`midi.rs`** — discovers JACK MIDI devices and their stable `jack_port_get_aliases`
  labels, assigns fixed tap slots (`webui:in1..in8`) densely in numeric capture order,
  re-resolves persisted per-device routes after replug/service restart, and releases held
  notes through per-connection active-note tracking on `/ws/midi` close/error/panic.
* **`launchpad.rs`** — device detection (Launchpad X / MK1), settings persistence
  (`webui-launchpad.json`), LED SysEx output, surface state machine (stepper, notes,
  piano roll, hardware-first setlist mode entered by holding Session ≥500 ms, mixer mode
  functions), and the `/api/lp/state` + `/api/lp/action` mirror interface. Hardware input
  is processed directly; the browser pads view mirrors the same state machine.
* **`seq_rpc.rs` / `seq_api.rs` / `seq_scenes.rs`** — framed JSON RPC client for the
  addon socket (`/run/zynthian-bridge/seq.sock`), the `/api/seq/*` mapping onto `zynseq`'s
  phrase/pattern layout (scene = phrase index in scene 0; deck lane = channel), plus scene
  CRUD/play, ordered batches, undo/redo bookkeeping, timing and `webui-seq.json` metadata.
* **`health_api.rs`** — bounded `/api/health` probes (JACK, bridge ping, ctrldev/driver
  state age, decks, routes, audio, power) and `/api/panic` fail-safe note release.
* **`setlist_api.rs`** — persistent performance setlist (`webui-setlist.json`, max 128
  items) of snapshots and ZS3 sections, delegating loads to `snapshot_api`; shared by the
  browser setlist view and Launchpad setlist mode via late-attached `AppState`.
* **`snapshot_api.rs`** — orchestrates full snapshots and ZS3 through the ctrldev SysEx
  driver, with bounded timeouts and strict snapshot-name validation.
* **`main.rs`** — topcoat HTTP/WebSocket server, state assembly (`/api/state`), ctrldev
  SysEx command/reply plumbing, JSON persistence of decks and routes, and service routines
  to restore saved decks on boot.
* **`vnc.rs`** — RFB 3.8 client with DES challenge-response auth, proxied to the browser
  as an unauthenticated WebSocket RFB stream. `VNC_PASS` is required at runtime.

### Zynthian UI integration (ctrldev)

Zynthian has no external state API, and chains/engines/mixer/snapshots live inside the
Python UI process. A control-device driver (`zynthian_ctrldev_webui.py`) is installed into
`zyngine/ctrldev_user/` and communicates with the Rust server over SysEx on a virtual MIDI
device. The driver rewrites a JSON state snapshot (`/tmp/zynthian-webui/state.json`) after
commands; request/response commands for snapshots/ZS3 use per-request response files to
avoid rewriting the large state file. The driver also owns the Launchpad takeover command
(`lp_own`) that disables Zynthian's built-in Launchpad driver and unroutes the hardware so
the Rust surface can drive it.

### Sequencer bridge (GPL addon)

The addon:

1. Links `libzynseq.so`, calls `init("zynseq")` once, and owns the single JACK client
   named `zynseq`.
2. Serves a 4-byte big-endian length + JSON RPC protocol over
   `/run/zynthian-bridge/seq.sock`, with base64 blobs for byte buffers, special encodings
   for `StepEvent` structs, progress arrays, and `getStateChange` fan-out.
3. Ships `zynseq_remote.py`, a ctypes-compatible proxy loaded by a small marked patch to
   Zynthian's `zynseq.py`. The native UI and the web API therefore drive the same engine
   and see the same patterns and transport state.

Only one process may register the `zynseq` JACK client. Deployment scripts enforce
ordering (`zynthian-bridge.service` starts before `zynthian.service`; the shim script
uses a maintenance window) and provide a `--revert` path.

### Persistence on the box

| Path | Owner | Contents |
|---|---|---|
| `/zynthian/zynthian-my-data/zynseq/` | `zynseq` | patterns/phrases/sequences (engine-owned) |
| `/zynthian/zynthian-my-data/webui-decks.json` | Rust + ctrldev | deck metadata and restore records |
| `/zynthian/zynthian-my-data/webui-launchpad.json` | Rust | Launchpad surface settings |
| `/zynthian/zynthian-my-data/webui-routes.json` | Rust | per-device MIDI routing rules |
| `/zynthian/zynthian-my-data/webui-setlist.json` | Rust | setlist items and last-active id (`+ .bak`) |
| `/zynthian/zynthian-my-data/webui-seq.json` | Rust | scene names/active scene and timing settings (`+ .bak`) |
| `/zynthian/zynthian-my-data/snapshots/` | Zynthian | full snapshots (`.zss`), including sequencer state |
| `/tmp/zynthian-webui/` | ctrldev | live state/catalog/response files (runtime) |

## Latency strategy

* **Audio monitor**: master-bus audio is tapped from JACK on the box, converted to
  16-bit stereo PCM and sent over `/ws/audio` (8-byte header per block), then played
  through an `AudioWorklet` (or a ScriptProcessor fallback on insecure origins) with a
  configurable jitter buffer, drift correction and live buffer/underrun readout.
* **Launchpad notes**: the JACK process callback maps pad notes from `webui:in*` into the
  armed deck's MIDI channel and writes them to `webui:midi_out` in the same cycle with the
  original timestamp. No HTTP, WebSocket, browser timer or Python process is in that path.
* **Sequencer**: scheduling and timing are owned by the `zynseq` engine on the box; the
  API only edits patterns and transport state. Playhead polling uses cheap scalar RPCs.
* **MIDI routing**: hardware input taps are wired to `webui:midi_out` → a free
  `ZynMidiRouter:devN_in`; per-device rules can remap note ranges and channels in the
  realtime transform table.

## Security boundaries and assumptions

* Designed for a trusted LAN. The server can change snapshots, delete chains and control
  the box; put it behind TLS and network controls if exposed beyond your LAN.
* `VNC_PASS` is supplied via environment; there is no built-in password. Snapshot names
  are validated to prevent path traversal; traversal via symlinks is rejected by the
  driver.
* The ctrldev driver runs inside Zynthian's Python process and uses Zynthian's own
  managers, avoiding a second privileged control path.
* The Unix socket is local; filesystem permissions and service isolation protect it from
  unprivileged local users.

For the HTTP/WS contract see [API.md](API.md); for deployment and rollback see
[DEPLOYMENT.md](DEPLOYMENT.md).
