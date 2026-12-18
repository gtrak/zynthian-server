# zynthian-server

A complete, low-latency **web + Launchpad instrument for a headless Zynthian box**.

`zynthian-server` turns a Raspberry Pi running [Zynthian](https://zynthian.org) into a
playable, self-contained instrument with **no monitor, no keyboard and no X11 required**:
physical MIDI controllers, Launchpads and Akai MPK mini play play the synths directly through JACK, the
sequencer runs in Zynthian's own `zynseq` engine, and a strict TypeScript SPA provides
observability, deep editing, mixing, snapshots, audio monitoring and VNC when you want a
screen.

The project is deliberately split along a licence boundary:

* **`zynthian-webui` (MIT)** — the Rust HTTP/WebSocket server, the strict TypeScript web
  front end, and the idempotent provisioning scripts.
* **`zynthian-bridge` (GPL-3.0-or-later)** — a separate companion daemon in
  [`addons/zynthian-bridge/`](addons/zynthian-bridge/) that hosts Zynthian's GPL `zynseq`
  sequencer engine and exposes it over a Unix-socket RPC, plus the control-device driver
  that runs inside the Zynthian UI process.

No GPL code is linked into the MIT binary; the processes talk over documented sockets and
SysEx. See [`NOTICE`](NOTICE) for the full per-component breakdown.

![Desktop workspace](docs/screenshots/desktop.png)

## Highlights

### Play it

* **Canvas keyboard** with velocity by touch/pointer, computer-keyboard playing
  (`a w s e d f t g y h u j k o l p`, `z`/`x` for octave), shared `− oct`/`+ oct`
  controls on desktop and compact, and multi-touch chords.  UI focus follows the box's
  active deck (including MPK focus knob / other clients).
* **8×8 pads** with scales/roots, step toggling, note entry, piano-roll layout and
  mixer functions — mirrored live from the hardware surface.
* **Launchpad X and original Launchpad (MK1)**, hardware-first:
  * `Session` = step sequencer, `Note` = play/record notes, `Custom` = piano roll.
  * Top row `▲ ▼ ◄ ►` navigation, `● Capture MIDI` transport.
  * Right column uses the printed mixer functions (`Volume`, `Pan`, `Send A/B`,
    `Stop Clip`, `Mute`, `Solo`, `Record Arm`).
  * Pad notes are remapped in the JACK realtime callback straight into the armed deck's
    MIDI channel at the original event time — **the browser and Python are never in the
    note path**.
  * USB hotplug is handled automatically; capture indices are rewired after replug.
* **Hardware MIDI keyboards** play the focused deck, with per-device routing rules
  supporting multiple note **zones/layers** (split or overlap ranges onto different
  decks/channels, route changes stop old notes safely).
* **Panic** (button or Ctrl+H) sends all-notes-off/all-sound-off on every channel (`Space` starts/stops sequencer playback; while recording, Space saves the take).

### Shape the sound

* **Decks** map 1:1 to Zynthian chains: add, rename, change instrument, browse banks and
  presets, add/remove effects, and delete.
* **Rack** exposes engine and FX parameters as touch-friendly knobs, including envelope
  and effect pages, with keyboard-accessible controls.  Both desktop rack and compact
  Sound→FX share the searchable effect-add picker; desktop focused-deck cards also have
  preset `‹ ›` steppers, and two-step clear confirmation is consistent across layouts.
* **Mixer** controls every deck's level, balance, mute and solo.
* **Snapshots and ZS3** list, save, load and step through set-list states without
  leaving the UI. Full snapshots include the sequencer state.
* **Preset favourites & recents** persisted server-side (`webui-favorites.json`) with
  star toggles, a favourites filter, overlay search and quick-recall lists on desktop
  and phone, plus confirmed FX removal and bypass indicators in the rack.
* **Persistent setlist** of snapshots and ZS3 sections (server-side `webui-setlist.json`,
  with add/remove/reorder/load/next/prev and a compact mobile page) — the same setlist
  drives hardware Launchpad setlist mode.

### Write and arrange

* **Full-screen sequence workspace** (`#/seq`, desktop and compact — no longer a strip
  at the bottom of the play screen): transport toolbar, readable scene cards rail,
  large step grid / piano roll editor with internal scrolling, timing drawer and
  optional arrangement panel.  Browser Back/Forward and `#/seq` deep links work.
* **Piano-roll editing**: pointer drag paints runs of notes, drag bodies to move and
  right edges to resize, right-click / right-drag or the Erase tool removes notes (mouse,
  pen and touch), and marquee/ruler selection + copy/cut/paste/duplicate/invert/delete
  plus Ctrl+wheel zoom follow the FL Studio mental model; new-note velocity and gate
  length (1–16 steps) are editable and persisted; per-note sustain tails render from
  engine duration metadata; roll pitch `− oct`/`+ oct` controls shift the pitch window;
  undo/redo and clear-deck (focused lane) work alongside clear-all in Steps view.
* **Scenes** (engine phrase rows in scene 0): add, duplicate, rename, remove, select and
  play/stop, with per-scene grid/roll editing, undo/redo and timing controls
  (metronome mode/volume, swing, quantise).
* **MIDI recording** straight from the box: routed hardware/Launchpad MIDI is
  captured at the JACK output while browser keyboard notes are tracked client-side
  against a smooth client-side playhead clock (R / ● rec), quantising both starts
  and durations to the selected grid with immediate aligned live previews, count-in
  bars, overdub or replace, and undoable takes.
* **Song arrangement**: chain scenes with repeat counts and optional loop; play/stop
  hands-free with automatic scene advances, persisted in `webui-seq.json`.
* Tempo, transport, pattern length, note add/remove, two-step clear and pushed
  playhead/state updates (no browser polling).
* Step/roll edits made in the browser are visible in the native Zynthian UI and vice
  versa, because both drive the same engine through the `zynseq` shim.

### Listen and observe

* **Low-latency master-bus monitor** over `/ws/audio`: 48 kHz stereo PCM tapped from
  `zynmixer_bus`, an `AudioWorklet` jitter buffer with drift correction, and an
  output-device picker where the browser supports it. When the monitor is on, the
  sequencer playhead and recorded key timestamps compensate for its stable output
  latency (jitter target + base + device latency).
* **Finer recording quantization**: the record grid offers ¼-step (1/64) and
  ½-step (1/32) choices alongside whole-step grids, using engine note offsets;
  Space while recording saves the take.
* **Built-in VNC** (`/ws/vnc`) proxies the real Zynthian UI into a canvas, with pointer
  and keyboard input — an escape hatch for Zynthian screens this app doesn't wrap.
* **Fullscreen**, **mobile layout** (one function per screen, top tabs, hash routing,
  bottom sheets, landscape support), and **desktop workspace** for at-a-glance control.
* **Health panel** (`/api/health`): bounded checks for JACK, bridge, controller driver,
  decks, routes, audio listeners and Pi power throttling, with retry and panic actions.
* **Push updates / stale-snapshot protection**: `/ws/events` pushes state, Launchpad,
  MPK, sequencer, playhead, record and arrangement changes in place of polling; `/api/state`
  carries the driver timestamp, MPK views and sequencer/playhead snapshots carry revisions;
  out-of-order snapshots are ignored and optimistic knob/fader values hold until the
  debounced server write confirms, so values never visually snap back after a turn.
* **Box stability ops**: an idempotent XRUN-logging guard + ZynAddSubFX pty drain patch
  and a bounded safe recovery script (`ops/upsert-zynthian-xrun-guard.sh`,
  `ops/recover-box.sh`) keep the box responsive during XRUN bursts.
* **Installable PWA / offline shell**: web manifest + icons, a versioned service worker
  caching only the app shell (never API/WebSocket/login traffic), and an offline banner
  that clears and refreshes state when the box is reachable again.
* **Optional access token** (`WEBUI_TOKEN`): off by default for a trusted LAN; when set,
  a self-contained login page issues an HttpOnly session cookie (or API clients use
  `Authorization: Bearer`), all `/api/*`, `/ws/*` (MIDI/events/audio/VNC) and static assets are
  protected, and a `GET /api/version` endpoint identifies the running build.
* **Deck recovery**: decks persist as minimal channel/title/engine topology; a hidden
  real Zynthian snapshot (`webui-deck-recovery.zss`) is saved debounced and on clean
  shutdown, restores sound/mix state with sequences untouched, and is exposed through
  `GET /api/decks/recovery` / `POST /api/decks/recovery/{save,restore}`. MPK keys/pads
  targets use stable MIDI channels rather than deck IDs.
* **Backup & restore**: download the allowlisted config files (decks + recovery snapshot,
  routes, seq metadata, setlist, Launchpad/MPK settings, favourites) as one JSON envelope and restore them
  through a validated, confirmed, atomic flow with pre-restore backups.
* **Hardware-independent integration suite**: checked-in API + Playwright tests run
  against either the live box or a stateful Docker simulator (`just integration-sim`,
  `just integration-live`), covering desktop/compact parity, push updates/stale-snapshot
  guards, drag piano roll, presets/FX/mixer/MPK/Launchpad API and cleanup without requiring
  any physical MIDI hardware.
* **Launchpad help** in-app: connection state, current mode/armed deck, and the complete
  button reference; the MPK mini play profile panel covers routing, knob actions,
  preset/focus control and verified hardware notes.

## Screenshots

| Mobile Play | Mobile Pads | Launchpad Help |
|---|---|---|
| ![Mobile play](docs/screenshots/mobile-play.png) | ![Mobile pads](docs/screenshots/mobile-pads.png) | ![Launchpad help](docs/screenshots/mobile-help.png) |

| Sound | Sequencer Roll | Mixer |
|---|---|---|
| ![Sound](docs/screenshots/mobile-sound.png) | ![Sequencer roll](docs/screenshots/mobile-seq-roll.png) | ![Mixer](docs/screenshots/mobile-mix.png) |

![Mobile landscape pads](docs/screenshots/mobile-landscape.png)

## Architecture

```text
┌──────────────────────────── Browser (strict TypeScript SPA) ───────────────────────────┐
│  canvas keys/pads · knob rack · sequencer/roll · mixer · snapshots · VNC · monitor      │
└───────┬───────────────┬──────────────────┬────────────────────┬──────────────────────┘
        │ /ws/midi      │ /ws/audio · /ws/events │ /ws/vnc       │ /api/*
        ▼               ▼                  ▼                    ▼
┌──────────────────────────────── zynthian-webui (MIT, Rust) ────────────────────────────┐
│  JACK bridge (MIDI taps/transform/output, master-bus PCM tap)                           │
│  HTTP + WebSocket server (HTTP :8088, HTTPS :8443)                                      │
│  ctrldev SysEx RPC client · seq_rpc Unix-socket client · snapshot orchestration         │
│  Launchpad surface state machine + device discovery/wiring                              │
└───────┬───────────────────────────┬─────────────────────────────┬──────────────────────┘
        │ JACK (RT)                 │ SysEx over virtual MIDI     │ Unix socket JSON RPC
        ▼                           ▼                             ▼
  ZynMidiRouter / zynmixer   zynthian-ui + ctrldev driver   zynthian-bridge (GPL addon)
  synths + audio bus         (inside Zynthian process)       libzynseq + JACK client `zynseq`
                                                             ▲
                                                             │ Python shim (`RpcLibSeq`)
                                                       native Zynthian UI / zynseq.py
```

Key design points:

* **The box owns the performance state.** Sequencer patterns/scheduling live in
  `zynseq`; deck lane topology + recovery snapshot and Launchpad/MPK settings are persisted on the box; the browser is a view
  and remote.
* **No browser in the hardware note path.** Launchpad pad events are transformed in the
  JACK realtime callback and written to `midi_out` in the same cycle/offset.
* **Two process boundaries for GPL compliance and reliability.** The GPL addon owns the
  single `zynseq` engine and JACK client; the MIT server talks to it through framed JSON
  RPC. Mixer/snapshot/chain operations stay inside the Zynthian UI process via a small
  GPL ctrldev driver, reached over SysEx.
* **Idempotent operations.** Everything provisioned on the box is an upsert script under
  [`ops/`](ops/), with backups and rollback where a change touches upstream files.

Deeper reading: [Architecture](docs/ARCHITECTURE.md),
[HTTP/WebSocket API](docs/API.md), [Deployment & operations](docs/DEPLOYMENT.md),
[Development](docs/DEVELOPMENT.md), [UX design](docs/UX.md),
[FL Studio piano-roll reference](docs/piano-roll-ux.md),
[Integration tests](docs/INTEGRATION.md),
[Launchpad MIDI reference](docs/launchpad.md), [MPK mini play reference](docs/mpk-mini-play.md),
[Zynthian platform research](docs/platform.md), and the
[GPL addon protocol](addons/zynthian-bridge/PROTOCOL.md).

## Repository layout

```text
Cargo.toml, src/                 MIT Rust server (HTTP/WS, JACK, MIDI, Launchpad, MPK, seq/snapshots)
web/, public/style.css           Effect UI SPA sources (strict TypeScript); tsc type-checks, esbuild bundles
addons/zynthian-bridge/          GPL-3.0-or-later addon: engine daemon, shim, ctrldev driver
ops/                             idempotent provisioning/deploy scripts + justfile recipes
ops/integration/                 hardware-independent integration suite + Docker simulator
docs/                            architecture, API, deployment, UX, Launchpad/MPK references, screenshots
examples/                        curl tour, standalone WebSocket note player, Launchpad sheet
```

## Quick start

Tested on a Raspberry Pi 4 running ZynthianOS (Vangelis, aarch64) with the onboard
headphone output and JACK 2. The server is cross-compiled on a Linux workstation; nothing
is built on the Pi.

### Prerequisites

* A reachable Zynthian box with SSH access (root or a sudo-capable account).
* Rust toolchain + [`cargo-zigbuild`](https://github.com/rust-cross/cargo-zigbuild) and
  Zig 0.14.x for the `aarch64-unknown-linux-gnu.2.28` target.
* Python 3 with `paramiko` (only for the initial password bootstrap of
  `ops/upsert-ssh-key.sh`).
* Node.js + npm (`npm install` installs Effect 4.2.1, TypeScript 5.9, esbuild and
  `playwright-core`; `bash ops/build-web.sh` type-checks and bundles
  `public/app.js` + `public/audio-worklet.js`).  The compiled JS is git-ignored.
  Bun is used for the frontend and integration tests; Docker/podman + Chromium are
  optional prerequisites for the integration suite (see
  [`docs/INTEGRATION.md`](docs/INTEGRATION.md)).
* The aarch64 link-time vendor libraries copied from the box (see below). They are not
  committed: `libzynseq.so` is GPL upstream code and `libjack` is fetched from the target
  system.

```bash
# 1. Configure access and secrets locally (never commit these)
cp examples/config.env.example .env        # then edit; source it or export vars
export ZHOST=zynthian.local ZUSER=root
export VNC_PASS='choose-a-short-password'  # RFB uses at most 8 characters
# only for first-time password bootstrap:
# export ZPASS='...'

# 2. Build frontend and Rust binaries
npm install
bash ops/build-web.sh
bash ops/fetch-vendor-libs.sh              # copies libjack + libzynseq.so into vendor/
cargo zigbuild --release --target aarch64-unknown-linux-gnu.2.28

# 3. Provision the box (each step is idempotent and backs up touched files)
bash ops/upsert-ssh-key.sh
bash ops/upsert-audio.sh
bash ops/upsert-vnc.sh
bash ops/upsert-ctrldev.sh
bash ops/upsert-zynseq-shim.sh             # deploys the bridge + shim + systemd ordering

# 4. Deploy the server + SPA and check health
bash ops/deploy-webui.sh
bash ops/check.sh
```

Open **`https://<box>:8443/`** (accept the certificate warning if the box certificate is
self-signed) or **`http://<box>:8088/`**. HTTPS is required for secure-context browser
features (the `AudioWorklet` monitor path and output-device selection). HTTPS is served
when a certificate/key pair is present at the configured paths (by default Zynthian's
webconf certificate under `/zynthian/zynthian-webconf/cert/`).

See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for the full sequence, environment
variables, rollback (`bash ops/upsert-zynseq-shim.sh --revert`), service layout and
troubleshooting.

## Environment and security

* **No credentials or private hostnames are committed.** Host, user, VNC password and
  bootstrap password are environment variables (`ZHOST`, `ZUSER`, `ZPORT`, `ZPASS`,
  `VNC_PASS`).
* **`VNC_PASS` is required** by `ops/upsert-vnc.sh`, `ops/deploy-webui.sh` and the Rust
  VNC proxy (`/ws/vnc`); there is no fallback password.
* Defaults: `ZHOST` defaults to `zynthian.local` (mDNS) and `ZUSER` to `root`.
  `ops/upsert-ssh-key.sh` installs your SSH public key so later scripts use key auth and
  do not need `ZPASS`.
* Use `docs/DEPLOYMENT.md` for the security checklist (TLS certificates, firewall, VNC
  password hygiene, least-privilege box access).
* See [`SECURITY.md`](SECURITY.md) for reporting and scope.

## Examples

* [`examples/config.env.example`](examples/config.env.example) — all overridable
  environment variables.
* [`examples/api-tour.sh`](examples/api-tour.sh) — a safe, read-only `curl` tour of the
  REST API.
* [`examples/play-note.html`](examples/play-note.html) — standalone browser example that
  sends MIDI notes over `/ws/midi` and demonstrates panic.
* [`examples/launchpad-cheatsheet.md`](examples/launchpad-cheatsheet.md) — printable
  Launchpad X / MK1 button map and the MPK mini play profile.

## Tests

* Rust unit tests (JACK transforms, protocol parsing, snapshot/seq validation, etc.):

  ```bash
  cargo test --offline
  ```

* Addon tests run on the box against the live socket; see
  [`addons/zynthian-bridge/README.md`](addons/zynthian-bridge/README.md).
* Frontend (Effect UI functional suite, no browser required):

  ```bash
  bun test web/tests          # pure update/core, schemas, sequencer, RFB/VNC, Elm Story tests
  npm run typecheck           # strict tsc --noEmit
  ```

* Frontend type-checking is enforced by `bash ops/build-web.sh` (`tsc` strict +
  `esbuild` bundle; any type error fails deployment).
* Hardware-independent integration suite (API + Playwright browser; no physical MIDI
  hardware required — run against a fresh Docker simulator or the live box):

  ```bash
  just integration-sim     # build web + simulator image, full suite, tear down
  just integration-live    # safe suite against ${ZHOST:-zynthian.local}, restores baseline
  ```

  See [`docs/INTEGRATION.md`](docs/INTEGRATION.md) for target selection, simulator
  scope/fault endpoints, prerequisites (Chromium path/`CHROMIUM_PATH`) and live-mode
  safety/cleanup rules.

## Licence

* Main server, web front end, ops scripts, docs and examples: **MIT** — see
  [`LICENSE`](LICENSE).
* `addons/zynthian-bridge/`: **GPL-3.0-or-later** — see
  [`addons/zynthian-bridge/LICENSE`](addons/zynthian-bridge/LICENSE).
* Upstream Zynthian and third-party components are credited in [`NOTICE`](NOTICE).
