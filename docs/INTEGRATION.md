# Hardware-independent integration suite

`ops/integration/` contains a checked-in integration suite that runs against
either the **live Zynthian box** or a self-contained **Docker simulator**.  It
never requires a MIDI controller, Launchpad or MPK mini play to be plugged in:
device-dependent UI assertions are skipped when no device is present, and API
actions simulate hardware through `/api/lp/action`, `/api/mpk/action` and
`/api/seq/*`.

## Commands

```bash
just integration-sim     # build web + simulator image, run full suite, tear down
just integration-live    # safe suite against the live box (restores baseline)
just integration         # alias for integration-sim
```

The same runner is available without `just`:

```bash
bash ops/integration/run.sh sim
bash ops/integration/run.sh live
BASE_URL=https://box.example:8443 bash ops/integration/run.sh url
```

- `sim` (default) runs `bash ops/build-web.sh`, builds the simulator image with
  `docker build`, starts it with `docker run` on `${SIM_PORT:-8099}`, waits for
  `/api/health` (bounded ~30 s), runs `bun test --timeout 60000
  ops/integration/tests`, and removes the container in an `EXIT`/`INT`/`TERM`
  trap.  The host's `docker-compose` wrapper is intentionally not used (it is
  broken on the development host under podman emulation); a standard
  `ops/integration/simulator/docker-compose.yml` is still shipped for normal
  Docker environments.
- `live` runs the safe suite against `${BASE_URL:-${LIVE_URL:-https://${ZHOST:-zynthian.local}:8443}}`
  with `NODE_TLS_REJECT_UNAUTHORIZED=0` for the self-signed certificate.
- `url` runs against an explicit `BASE_URL` (e.g. a remote simulator or a
  staging deployment).

## Prerequisites

- `bun` (test runner and TypeScript execution) and Node/npm for the frontend
  build (`bash ops/build-web.sh`).
- `playwright-core` (devDependency; `npm install`).  It is only a driver: the
  browser binary is resolved from `CHROMIUM_PATH`, a `chromium-*` build under
  `$HOME/.cache/ms-playwright/*/chrome-linux64/chrome`, a headless-shell build,
  or `playwright-core`'s own cache.  If no Chromium is found, `ui.test.ts` and
  `parity.test.ts` are skipped with a clear notice and the API suite still
  runs; set `INTEGRATION_REQUIRE_BROWSER=1` to fail instead.
- `docker` CLI (Docker or podman's docker emulation) and the ability to build
  `python:3.13-slim` for the simulator target.
- Python 3 (stdlib only) if you want to run `ops/integration/simulator/server.py`
  directly outside a container.

## Target configuration

| variable | meaning |
|---|---|
| `INTEGRATION_TARGET` | `sim` (default), `live` or `url` |
| `SIM_URL` | simulator base URL (default `http://127.0.0.1:8099`) |
| `LIVE_URL` | live base URL (default `https://${ZHOST:-zynthian.local}:8443`) |
| `BASE_URL` | explicit override used by every target |
| `ZHOST` | optional hostname for the default live URL |
| `CHROMIUM_PATH` | explicit Chromium binary path |
| `INTEGRATION_REQUIRE_BROWSER=1` | fail instead of skipping when Chromium is missing |
| `INTEGRATION_ALLOW_DESTRUCTIVE=1` | allow the sim-only destructive API tests on a non-sim target |
| `INTEGRATION_TIMEOUT_MS` | per-test Bun timeout (default `60000`) |
| `SIM_PORT` | host port for the simulator container (default `8099`) |

## Simulator scope

`ops/integration/simulator/server.py` is a Python 3 standard-library
`ThreadingHTTPServer` (thread-safe state lock, deep-copied responses).  It
serves the built SPA (`/`, `/style.css`, `/app.js`, `/audio-worklet.js`,
`/sw.js`, `/manifest.webmanifest`, icons) and a faithful hardware-independent
subset of the Rust API contract:

- **State/catalog/commands** — `/api/state`, `/api/version`, `/api/health`,
  `/api/panic`, `/api/cmd` (`focus`, `rename`, `add_chain`, `remove_chain`,
  `set_engine`, `set_preset`, `preset_step`, `banks`, `presets`, `engines`,
  `set_param`, `mixer`, `add_fx`, `remove_fx`, and accepted no-ops such as
  `follow`, `route`, `unroute`, `lp_own`, `mpk_own`, `mpk_release`, `state`),
  `/api/catalog/{engines,banks,presets}`.  `zynthian.ts` increases strictly on
  every mutation (`+1.0` per touch, never reusing a timestamp).
- **Decks/routing/favorites/snapshots/setlist** — `/api/routes`,
  `/api/favorites*`, `/api/snapshots*`, `/api/zs3/*`, `/api/setlist*`,
  `/api/decks/recovery*`, `/api/backup`, `/api/restore` (allowlist, shape and
  size validation, `restored`/`restart_required` reply).
- **Sequencer** — scenes 0..7 seeded (scene 0 can never be removed), per-scene
  lanes keyed by channel, notes with velocity/duration, undo/redo snapshots,
  per-lane clear, length, tempo, timing, record start/stop/cancel, arrangement
  save/play/stop, playhead and scenes views.
- **Launchpad/MPK mirrors** — `/api/lp/state`, `/api/lp/action`,
  `/api/mpk/state`, `/api/mpk/action` with a strictly increasing `rev` on every
  render/action, stable channel settings, target resolution, relative/absolute
  knob CC actions and validation (invalid channel, legacy `keysDeck`/`padsDeck`,
  bad `knobActions`, unknown actions → 400).
- **`/ws/midi`** (and `/ws/audio`, `/ws/events`, `/ws/vnc`) — minimal RFC6455
  handshake kept open until the client closes, so the browser MIDI bridge
  reports connected without console errors. `/ws/events` emulates the push
  stream (initial state/lp/mpk/seq/record/arrangement/scenes snapshots, change-
  driven updates on every mutation, playhead ticks while playing, and
  `{"type":"watch","phrase":N}` handling).

The simulator seeds **no hardware devices**: `/api/state.devices`,
`zynthian.devices`, `lp.devices` and `mpk.devices` are all empty.  The seed has
chain 0 (Main) plus three decks on distinct MIDI channels with synths and
controllers, one deck with a Reverb FX, and `active_chain_id` on the first
deck.  This proves the suite is hardware-independent.

### Simulator fault-injection endpoints (`/__sim/*`)

| endpoint | effect |
|---|---|
| `POST /__sim/reset` | deep-copy the seed state; reset timestamps, revisions, delay and injected devices |
| `GET /__sim/state` | optional debug dump of simulator state |
| `POST /__sim/delay_state {"ms": int, "times"?: int}` | snapshot the next `/api/state` response **before** sleeping `ms` (tests stale-response ordering) |
| `POST /__sim/devices {"mpk"?: bool, "launchpad"?: bool}` | inject fake MPK mini play / Launchpad X devices for simulator-only UI assertions |
| `DELETE /__sim/devices` | remove injected devices |
| `POST /__sim/state` | optional state injection helper (chains/active chain) |

Unknown `/__sim/*` routes answer 404.

## Test files

- `ops/integration/tests/helpers.ts` — target config, HTTP/WebSocket-ready
  helpers, wait helpers, Chromium resolution/launch, baseline capture/restore
  (preset, mixer, controller/param, focus/active chain, MPK settings, LP
  settings) and temp-scene helpers.
- `ops/integration/tests/api.test.ts` — hardware-independent API round-trips:
  health/version/state, focus + MPK preset stepping, mixer/param round-trip,
  MPK stable channels + validation, Launchpad mirror, sequencer temp scene
  CRUD/note metadata/undo/redo/lane clear.  Destructive round-trips (deck
  add/remove, snapshots/ZS3, setlist, routes, favorites, backup/restore,
  recovery, tempo/timing/record/arrangement, MPK CC actions) are gated by
  `destructiveAllowed` (simulator-only by default).
- `ops/integration/tests/ui.test.ts` — desktop 1280×800, 1024×768, compact
  390×844 and landscape 844×390 smoke/overflow/console checks, octave ±/help,
  focus sync, presets/FX picker, knob/mixer hold after 2.2 s with a no-polling
  assertion (no `/api/state`, `/api/lp/state`, `/api/mpk/state` or sequencer
  polling requests during idle time),
  piano-roll drag paint/erase + velocity/gate + octave + undo/redo + clear deck
  on a temp scene (desktop + compact), snapshots/setlist/health overlays,
  compact More pages, conditional MPK/Launchpad device pages and the backup
  hint.
- `ops/integration/tests/parity.test.ts` — explicit desktop/compact capability
  matrix and no-horizontal-overflow checks at all standard viewports.

## Live-mode safety

The default live run (`just integration-live`) executes only safe tests:

- tests choose existing decks and restore focus/active chain, deck preset,
  mixer, controller values, MPK settings (`keysChan`/`padsChan`/`knobActions`)
  and Launchpad settings (`padMode`/`mixFn`/`armedChan`/`root`/`scale`/
  `octave`/`padPage`/`rollBase`/`setlistPage`) in `finally` blocks;
- the sequencer test creates a uniquely named temp scene and removes it in
  `finally` (also asserting scene 0 notes/steps are unchanged);
- every request is bounded (HTTP timeout 20 s, health wait 30 s, per-test
  timeout 60 s);
- snapshot overwrite, setlist mutation, deck add/remove, routes writes,
  favorites/recents mutation, backup restore, recovery restore, tempo/record/
  arrangement mutation and MPK CC injection are **simulator-only** unless
  `INTEGRATION_ALLOW_DESTRUCTIVE=1` is set explicitly.

After a live run, verify the box with `ZHOST=<host> bash ops/check.sh` (bounded
with `timeout 40`).  Live baseline state expected on the development box is
active chain 4 (Fluid Guitars), RipplerX (deck 2) preset Bells, mixer 0.8,
modulation wheel 0, 8 scenes, default MPK settings and the Launchpad surface
state captured by the test.

## What the hardware-independent suite covers vs physical hardware

Covered without hardware:

- the full HTTP API contract used by the browser (state, catalog, commands,
  routes, favorites, snapshots/ZS3, setlist, backup/restore, recovery, health,
  version, sequencer, Launchpad/MPK mirrors);
- browser rendering, layout/overflow, console-error freedom, focus sync,
  presets/FX pickers, knob/mixer hold with push updates (no idle polling),
  piano-roll pointer drag paint/erase + metadata/tails/undo/redo/clear,
  overlays/pages and the desktop/compact capability matrix;
- simulator fault injection for stale response ordering, push event simulation
  and optional fake device injection.

**Not covered** (use the live hardware checklist on the box): physical MIDI
keys/pads/knob ADC and velocity curves, Launchpad LED SysEx timing/visuals,
MPK hardware tap routing, JACK real-time scheduling/XRUN behaviour, audio
monitor output and VNC pixel output.  Those require real devices/JACK and are
verified in the live box checks.

## Adding tests

- Add API cases to `api.test.ts` using `helpers.ts`; always capture a baseline
  and restore in `finally`, use unique names/timestamps, and gate destructive
  writes with `H.destructiveAllowed`.
- Add browser cases to `ui.test.ts` or `parity.test.ts` with
  `browserTest` (`test.if(H.browserAvailable)`), open pages via
  `H.openApp(...)`, wait on DOM/state with `waitFor`/`waitText`/`waitVisible`
  rather than fixed sleeps, and assert `handle.errors` is empty.
- Use `#seq-scenes-refresh`/explicit waits after scene mutations; close pages
  before removing temp scenes; never rely on physical devices being present.
