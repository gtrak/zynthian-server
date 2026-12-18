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
| `zynthian-webui` (`src/`) | Rust | MIT | Box systemd service | HTTP/HTTPS, WebSockets, JACK MIDI/audio bridge, Launchpad + MPK mini play surfaces, REST API |
| Front end (`web/` → `public/`) | TypeScript (strict) + Effect 4.2.1 | MIT | Browser | Effect UI instrument UI, mirror/remote controls, monitor, VNC, sequencer editor |
| `zynthian-bridge` (`addons/zynthian-bridge/src`) | Rust | GPL-3.0-or-later | Box systemd service | Owns the single `zynseq` JACK client and appends RPC API over `libzynseq.so` |
| `zynseq_remote.py` | Python | GPL-3.0-or-later | Box (loaded by Zynthian UI) | ctypes-compatible RPC proxy replacing the local `libseq` loader in `zynseq.py` |
| `zynthian_ctrldev_webui.py` | Python | GPL-3.0-or-later | Inside Zynthian UI process | SysEx RPC endpoint for chains, presets, FX, mixer, snapshots, ZS3, Launchpad/MPK ownership |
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
* `/ws/events` is the JSON push channel: state, Launchpad, MPK, sequencer,
  playhead, record, arrangement and scenes changes (`rev`-ordered snapshots). The
  browser sends `{"type":"watch","phrase":N}` to subscribe to a scene phrase. It
  replaces the SPA's former polling loops.
* `/ws/vnc` exposes an RFB proxy so the browser can view/control the real Zynthian UI.

### Frontend architecture (Effect UI / Elm)

`web/` is a pure functional core surrounded by Effect service edges:

* `web/domain/` — Effect `Schema` domain model, tagged `AppMessage`/`CoreCmd` unions and
  history types.
* `web/core/` — pure transitions: `update.ts` maps `(model, message) -> [model, commands]`;
  sequencer reconciliation, deck rules, Launchpad state, canvas hit-testing, monitor
  jitter/buffer, snapshot state and the RFB/VNC decoder are pure modules covered by tests.
* `web/app.ts` — root `Html.component` (`init`, `update`, `view`, `subscriptions`). Push
  streams, WebSockets, timers and global window events are Subscriptions; all state
  changes go through `update`.
* `web/services/` — Effect `Context.Service`/`Layer` boundaries: typed `Api` over
  `HttpClient` with Schema decoding at the edge, Command services (message / queue for
  ordered sequence edits / switch-group for knob-mixer debounce), MIDI, `/ws/events`
  push and monitor WebSockets, AudioWorklet PCM player, platform APIs.
* `web/view/` and `web/mounts/` — pure Html view builders and canvas mounts (surface,
  knobs, roll drag hit-testing, VNC) for the desktop workspace and compact shell;
  presentation is derived from the model only.  Shared builders keep desktop/compact
  capabilities aligned (octave ±/help on the keys surface, FX-add picker, preset
  steppers, mixer strips, sequencer workspace, MPK profile).
* State convergence: `web/core/update.ts` ignores stale `/api/state` snapshots by
  `zynthian.ts`, ignores stale MPK views by `rev`, ignores stale sequencer state and
  playhead snapshots by their monotonically assigned revision, follows external
  `active_chain_id` changes, and holds optimistic parameter/mixer values over
  pre-mutation pushes until the server confirms them (bounded mismatch fallback).  The piano roll keeps per-note
  velocity/duration metadata from the engine, renders sustain tails, and supports
  pointer drag paint/erase on desktop and touch (grid pointermove hit-testing).
* Tests (`web/tests/`, `bun test web/tests`) exercise the pure core, Schema normalisation,
  VNC decoder, Effect layers and `Story.make`/Scene Elm stories. Type-checking is strict
  (`tsc --noEmit`), bundling is `esbuild` during `ops/build-web.sh`.  The
  hardware-independent integration suite (`ops/integration/`) drives the same API/UI
  against either the live box or a checked-in Python/Docker simulator; see
  [INTEGRATION.md](INTEGRATION.md).

### Rust server (`src/`)

* **`jack.rs`** — raw `libjack` bindings: MIDI input tap ports, `webui:midi_out` and
  per-device outputs, audio capture of the master bus, and a lock-free/fixed-table
  realtime callback. MIDI transforms (Launchpad pad-note routing to the armed deck,
  MPK mini play keys/pads split and knob-CC consumption, and up to 8 multi-zone/layered
  route rules per capture) happen here at event time; a lock-free record queue copies
  MIDI written to `midi_out` while recording is armed.
* **`midi.rs`** — discovers JACK MIDI devices and their stable `jack_port_get_aliases`
  labels, detects Launchpad and MPK mini play families, assigns fixed tap slots
  (`webui:in1..in8`) densely in numeric capture order, re-resolves persisted per-device
  routes after replug/service restart, and releases held notes through per-connection
  active-note tracking on `/ws/midi` close/error/panic.
* **`launchpad.rs`** — device detection (Launchpad X / MK1), settings persistence
  (`webui-launchpad.json`), LED SysEx output, surface state machine (stepper, notes,
  piano roll, hardware-first setlist mode entered by holding Session ≥500 ms, mixer mode
  functions), and the `/api/lp/state` + `/api/lp/action` mirror interface. Hardware input
  is processed directly; the browser pads view mirrors the same state machine.
* **`seq_rpc.rs` / `seq_api.rs` / `seq_scenes.rs`** — framed JSON RPC client for the
  addon socket (`/run/zynthian-bridge/seq.sock`), the `/api/seq/*` mapping onto `zynseq`'s
  phrase/pattern layout (scene = phrase index in scene 0; deck lane = channel), plus scene
  CRUD/play, ordered batches, undo/redo bookkeeping, timing and `webui-seq.json` metadata.
* **`seq_record.rs`** — MIDI take recorder: drains the JACK record queue
  (plus raw native-routed hardware taps), tracks held notes, applies count-in gating
  and quantises both note starts and durations to the grid aligned to transport start,
  exposes a live quantized preview in `/api/seq/record`, and finalises takes (including
  held notes and client-captured browser notes merged on stop) into deck patterns with
  undo snapshots. `clientCapture` takes skip browser `tx_synth` capture so the browser
  can own keyboard timing without duplicates while hardware routes still capture.
* **Client playhead clock** — `/api/seq/playhead` returns fractional engine step
  positions plus tempo/steps-per-beat; `web/core/sequencer.ts` anchors a
  `performance.now()` clock from each RTT-corrected sync, and `SeqPlayheadMount`
  animates the roll cursor at frame rate while client keyboard recording uses the
  same clock for immediate quantized previews.
* **`seq_arrangement.rs`** — persisted song arrangement chain (scenes + repeats + loop)
  in `webui-seq.json` and a bounded runner that advances scenes on cycle boundaries and
  stops cleanly on external transport stop/update.
* **`favorites_api.rs`** — persistent preset favourites/recents (`webui-favorites.json`,
  keyed by engine/bank/preset) with atomic writes and `.bak` fallback.
* **`health_api.rs`** — bounded `/api/health` probes (JACK, bridge ping, ctrldev/driver
  state age, decks, routes, audio, power) and `/api/panic` fail-safe note release.
* **`setlist_api.rs`** — persistent performance setlist (`webui-setlist.json`, max 128
  items) of snapshots and ZS3 sections, delegating loads to `snapshot_api`; shared by the
  browser setlist view and Launchpad setlist mode via late-attached `AppState`.
* **`snapshot_api.rs`** — orchestrates full snapshots and ZS3 through the ctrldev SysEx
  driver, with bounded timeouts and strict snapshot-name validation.
* **`auth.rs`** — optional `WEBUI_TOKEN` auth layer (constant-time token check,
  `/dev/urandom` in-memory sessions via HttpOnly cookie or Bearer, inline login page,
  `401` for protected API/WS/static paths when enabled; pass-through when unset).
* **`backup_api.rs`** — allowlisted config backup export, validated atomic restore with
  pre-restore copies and live route table reload, and `/api/version`.
* **`events.rs` / `seq_events.rs` / `file_watch.rs`** — process-wide push event bus,
  bridge `subscribe` consumer (pushes `rev`-ordered seq state and playhead views for
  watched phrases), and an inotify watcher for the ctrldev state snapshot, scene
  metadata, setlist and snapshots directory. `main.rs` wires the beats/state/metadata
  events to `/ws/events`, JACK port callbacks to state refreshes, and RT lock-free queues
  to async task wakeups via eventfd/AsyncFd instead of polling timers.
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
commands; the snapshot carries a monotonic `ts` and `active_chain_id`, and
request/response commands for snapshots/ZS3 use per-request response files to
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
| `/zynthian/zynthian-my-data/webui-decks.json` | Rust + ctrldev | minimal deck lane topology (`midi_chan`/`title`/`engine`) |
| `/zynthian/zynthian-my-data/webui-deck-recovery.zss` | ctrldev | hidden deck recovery snapshot (chains/mixer/presets) |
| `/zynthian/zynthian-my-data/webui-launchpad.json` | Rust | Launchpad surface settings |
| `/zynthian/zynthian-my-data/webui-mpk.json` | Rust | MPK mini play profile settings |
| `/zynthian/zynthian-my-data/webui-routes.json` | Rust | per-device MIDI routing rules |
| `/zynthian/zynthian-my-data/webui-setlist.json` | Rust | setlist items and last-active id (`+ .bak`) |
| `/zynthian/zynthian-my-data/webui-seq.json` | Rust | scene names/active scene, timing settings and arrangement (`+ .bak`) |
| `/zynthian/zynthian-my-data/webui-favorites.json` | Rust | preset favourites and recent recalls (`+ .bak`) |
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
  API only edits patterns and transport state. The server subscribes to bridge change
  events and pushes state/playhead updates over `/ws/events`; bridge/API reads batch
  their RPCs (state views derive deck pattern/play/shape data from one `getState`
  snapshot with a monotonic `rev`), roll paint/move/resize/erase gestures commit one
  atomic `/api/seq/notes` batch on release, and background loops share an mtime-cached
  Zynthian state file instead of re-reading it per tick.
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

## Productisation layer (auth, PWA shell, backup/restore)

## Access control (`src/auth.rs`)

* **Off by default.** `WEBUI_TOKEN` unset/empty → `AuthConfig::enabled()` is
  false and the layer calls `next.run` for every request, so routing, pages and
  static files are byte-for-byte the previous behaviour.  A non-empty value is
  used verbatim (no trimming) and never logged.
* **One shared token.** Authentication is a single shared secret, not a user
  model.  Comparison is a constant-time XOR fold over the full byte length
  (`constant_time_eq`) used for both the login body and `Authorization: Bearer`
  headers; tokens in query strings are ignored.
* **Server-side opaque sessions.** `POST /api/login` mints a 128-bit session id
  from `/dev/urandom` (hex), stored as `Mutex<HashMap<String, Instant>>` with a
  7-day TTL, pruned on every lookup/login and capped at 64 sessions (oldest
  evicted).  The cookie is `webui_session=<id>; HttpOnly; SameSite=Strict;
  Path=/; Max-Age=604800`; `POST /api/logout` revokes it and sends `Max-Age=0`.
  Because sessions live in memory, restarting the process logs everyone out.
* **One pure decision function.** `decide(method, path, accepts_html,
  authenticated) -> AuthAction` is the whole policy (allowlist, 401 for API,
  401 for WS upgrades, login page for `/`, redirect or 401 for other static
  paths) and is unit-tested together with a router-level test that dispatches
  real requests through the layer.
* **State sharing.** One `Arc<AuthConfig>` is registered on the router context
  (`.with(auth)`), so the layer, the auth handlers and the status endpoint see
  one session store.
* **SPA behaviour.** The API client (`web/services/api.ts`) sends the browser
  back to `/` when any call answers `401`, so an expired session lands on the
  login page instead of showing errors; the page itself is server-rendered and
  needs no SPA code.

## PWA shell and offline state

* **Manifest and icons.** `public/manifest.webmanifest` (standalone display,
  palette-matched colours) plus `public/icons/icon-192.png` and
  `icon-512.png` generated by `ops/gen-pwa-icons.py` (stdlib only); both icons
  keep the glyph inside the maskable safe zone and are declared
  `any maskable`.  `src/main.rs` links the manifest, theme colour, favicon and
  apple touch icon in the page `<head>`.
* **Service worker.** `web/sw.ts` is bundled by `ops/build-web.sh` into the
  git-ignored `public/sw.js` with `__WEBUI_BUILD__` defined to a 12-hex hash of
  the built assets, so each deploy gets a fresh `zynthian-webui-<hash>` cache
  and `activate` deletes the previous ones.  `install` caches the app shell
  (`/`, `/style.css`, `/app.js`, `/audio-worklet.js`, the manifest and the
  icons) and calls `skipWaiting()`; `activate` claims clients.  `fetch` ignores
  non-GET and cross-origin requests and passes `/api/*`, `/ws/*`, `/login` and
  `/sw.js` straight to the network; navigations are network-first with the
  cached `/` shell as fallback, other same-origin assets are cache-first with a
  background refresh that never stores error responses.  Registration
  (`web/main.ts`) happens only in a secure context (HTTPS or localhost) and
  swallows rejections quietly.
* **Offline state in the SPA.** `AppModel.online` (initial value from
  `navigator.onLine` through `readInitialProps`) is driven by
  `AppMessage.OnlineChanged` from the Platform service's `onlineEvents`
  (`window` `online`/`offline`).  While offline, `web/app.ts` mounts
  `#offline-banner` at the top of the shell ("offline — showing cached app;
  will reconnect when the box is reachable"); coming back online removes it and
  emits `RefreshAll` so state, sequencer and Launchpad views catch up.  A failed
  box state fetch, or a dropped `/ws/events` push connection, also flips
  `online` false (covers offline reloads where `navigator.onLine` is
  misleading); reconnect resyncs all pushed resources and clears it.

## Backup, restore and version (`src/backup_api.rs`)

* **Allowlist only.** Exactly eight data files can be exported or replaced
  (`webui-decks.json`, `webui-deck-recovery.zss`, `webui-routes.json`,
  `webui-seq.json`, `webui-setlist.json`, `webui-launchpad.json`,
  `webui-favorites.json`, `webui-mpk.json`) under the data directory
  (`/zynthian/zynthian-my-data`, `WEBUI_DATA_DIR` for tests).  Certificates,
  secrets, `.bak` copies and any other path can never be read or written;
  unknown keys in an uploaded envelope are rejected.
* **Export.** `GET /api/backup` reads the allowlisted files that exist (missing
  ones skipped, unreadable/invalid JSON fails with a clear 500) and returns the
  `zynthian-webui-backup` envelope as `zynthian-webui-backup.json` with
  `Cache-Control: no-store`.
* **Validated, atomic import.** `POST /api/restore` requires
  `{"confirm":true,"backup":<envelope>}`, validates format/version/allowlist/
  shapes and the 2 MiB content budget before touching any file, copies each
  existing target aside, stages every new body in a temp file and renames them
  into place; a failed rename rolls the already-replaced files back.  A restore
  of `webui-routes.json` reloads the live route table (RT table republished,
  ctrldev unroute re-applied off the request path); decks + the recovery
  snapshot, Launchpad and MPK settings are reported in `restart_required`
  because the Zynthian UI driver and the running Launchpad / MPK tasks own
  them.
* **UI.** The health overlay (desktop) and More → About (compact) share
  `backupPanelBody`: download link, file picker, restore button, confirm prompt
  and status line (`#backup-download`, `#backup-file`, `#backup-restore`,
  `#backup-confirm`, `#backup-status`).  File text is read through the Platform
  service only when the operator asks to inspect or restore, pure helpers in
  `web/core/backup.ts` summarize/validate it for the confirm step, and the
  reducer (`SelectedBackupFile` → `ClickedBackupRestore` → `BackupFileInspected`
  → `ClickedBackupConfirm` → `BackupRestored`/`BackupRestoreFailed`) keeps every
  state transition testable; a bad file becomes a readable error, never a crash.
* **Version.** `GET /api/version` returns `{"ok":true,"version":
  env!("CARGO_PKG_VERSION")}` — protected when auth is enabled.

## MPK mini play hardware profile (`src/mpk.rs`)

* **Detection & ownership.** `midi::mpk_kind` recognizes gen1 (`MPK mini play`,
  knobs CC 48–55) and mk3 (`MPK mini play mk3`, knobs CC 70–77).  The ctrldev
  driver's idempotent `mpk_own` command unloads any built-in MPK driver and
  unroutes the raw device from ZynMidiRouter; `mpk_release` returns it on a
  clean service shutdown.
* **JACK RT transform.** `jack::MpkTransformTable` (a separate `ArcSwap` from
  the Launchpad table) rewrites channel-voice messages from owned captures:
  hardware channel 1 (wire 0) keys/controls to `keys_chan`, every other channel
  (pads) to `pads_chan`, Note-On velocity 0 to Note-Off, 2-byte messages
  preserved; mapped knob CCs and non-channel messages are dropped because
  `mpk.rs` handles those CCs asynchronously.  Unmapped CCs, pitch bend,
  aftertouch and sustain pass through on their target channel.
* **Targets & actions.** `keysChan`/`padsChan` settings are stable MIDI
  channels (`null` = follow focused deck / follow keys); the task is driven by
  push events (state file changes, JACK graph changes, hardware taps) and
  republishes the transform when targets change.  Old `keysDeck`/`padsDeck`
  files are migrated once to channels.  The 8 Q-Link knobs map to relative
  `presets`/`focusDeck` (first CC baseline, ±4 CC per step) or absolute
  `rack1`..`rack8`/`level`/`balance` actions executed through ctrldev
  `preset_step`/`focus`/`set_param`/`mixer`; `none` passes through.  Settings
  are atomic in `webui-mpk.json` with a `.bak` fallback.  `GET /api/mpk/state`
  and `POST /api/mpk/action` mirror and remote the task; every view carries a
  monotonic `rev` so out-of-order snapshots cannot overwrite a newer action
  reply. The server pushes MPK view changes over `/ws/events` and the shared
  profile panel renders on compact and desktop without polling.

## Deck persistence and recovery snapshot

`webui-decks.json` is deliberately **topology only**: one
`{"midi_chan","title","engine"}` record per MIDI channel.  Live bank/preset,
FX, mixer and controller values are derived from `chain_manager` on every
`/api/state` snapshot, avoiding a second source of truth.  The mapping is
rewritten after topology-changing ctrldev commands, snapshot/ZS3 loads and
recovery saves; it still drives stray-chain cleanup, the minimal restore
fallback and backup/restore.

The sound/mix/deck state lives in a hidden real Zynthian snapshot at
`/zynthian/zynthian-my-data/webui-deck-recovery.zss` (not listed in the user
snapshot UI; `last_snapshot_fpath` is preserved around save/load).  Dirty
ctrldev mutations mark the recovery snapshot dirty and flush at most every 2 s;
explicit loads/API calls and clean webui shutdown force a save.  The save is
atomic (`.tmp` + rename).  Restore calls
`load_snapshot(path, load_chains=True, load_sequences=False)`, re-owns
Launchpad/MPK/WebUI MIDI routing, refreshes the minimal mapping, and preserves
the live sequence tempo/selected phrase.  Startup waits 12 s for an empty
Zynthian UI, tries this recovery snapshot first, and only falls back to
recreating bare lanes from `webui-decks.json` when no valid snapshot exists.
The mixer command drives the mixer processor zcontrollers so snapshots capture
level/balance/mute/solo changes.  `GET /api/decks/recovery`,
`POST /api/decks/recovery/save` and confirmed
`POST /api/decks/recovery/restore` expose status/save/load; backup/restore
includes the recovery snapshot with snapshot-shape validation.
