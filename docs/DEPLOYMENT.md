# Deployment and operations

This guide covers a complete install on a headless Zynthian box (aarch64, JACK 2) from a
Linux workstation. Every box-side operation is an idempotent script under `ops/`; scripts
take backups before editing upstream files and restart only what changed.

## Assumptions and prerequisites

* ZynthianOS (Vangelis) on a Raspberry Pi 4 (tested configuration: onboard headphone
  output, JACK 2, systemd). Other soundcards work if their JACK period/buffer settings are
  valid for the hardware.
* SSH reachable as `ZUSER` (default `root`) at `ZHOST` (default `zynthian.local`). Key
  authentication is used after `ops/upsert-ssh-key.sh`.
* Workstation cross-build tools:
  * Rust stable + `cargo-zigbuild` + Zig 0.14.x;
  * Node.js + npm (`npm install` installs Effect 4.2.1, `typescript` 5.9.x and `esbuild`);
  * Bun (optional, for `bun test web/tests`);
  * Python 3 with `paramiko` (bootstrap only);
  * standard `ssh`, `scp`, `tar`.
* The Pi is **not** used to compile. It runs the prebuilt static server binary and the
  cross-compiled addon binary.

## Environment variables

Put these in your shell or a local, ignored `.env` (see `examples/config.env.example`).
Never commit real values.

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `ZHOST` | `zynthian.local` | all ops scripts | Box hostname or IP |
| `ZUSER` | `root` | all ops scripts | SSH user |
| `ZPORT` | `22` | all ops scripts | SSH port |
| `ZPASS` | empty | `zssh.py` bootstrap | Password for first key install; required only until key auth works |
| `VNC_PASS` | — (**required**) | `upsert-vnc.sh`, `deploy-webui.sh`, server | VNC password (≤8 chars; RFB truncates) |
| `WEBUI_TOKEN` | unset | server | Optional shared access token; unset/empty leaves the UI open on a trusted LAN |
| `WEBUI_DATA_DIR` | `/zynthian/zynthian-my-data` | server backup API | Allowlisted config directory exported/restored (tests override) |
| `WEBUI_ROUTES_FILE` | `/zynthian/zynthian-my-data/webui-routes.json` | server/tests | Route-rule JSON override |
| `WEBUI_FAVORITES_FILE` | `/zynthian/zynthian-my-data/webui-favorites.json` | server/tests | Favorites/recents JSON override |
| `WEBUI_MPK_SETTINGS` | `/zynthian/zynthian-my-data/webui-mpk.json` | server/tests | MPK mini play profile settings JSON override |
| `WEBUI_PORT` | `8088` | `deploy-webui.sh` | HTTP listen port written into the unit as `WEBUI_ADDR` |
| `WEBUI_ADDR` | `0.0.0.0:8088` | server | HTTP bind address (set by the unit) |
| `WEBUI_TLS_ADDR` | `0.0.0.0:8443` | server | HTTPS bind address |
| `WEBUI_TLS` | `1` | server | Set to `0` to disable the HTTPS listener |
| `WEBUI_TLS_CERT` | `/zynthian/zynthian-webconf/cert/cert.pem` | server | PEM certificate chain for HTTPS |
| `WEBUI_TLS_KEY` | `/zynthian/zynthian-webconf/cert/key.pem` | server | PEM private key for HTTPS |
| `WEBUI_PUBLIC` | `./public` | server | Static SPA directory |
| `ZYNTHIAN_BRIDGE_SOCK` | `/run/zynthian-bridge/seq.sock` | addon tests / RPC client | Override bridge socket for tests |
| `ZYNSEQ_SOCK` | `/run/zynthian-bridge/seq.sock` | `src/seq_rpc.rs` | Override sequencer socket |

`VNC_PASS` has no fallback in the Rust VNC proxy or deploy scripts. Set it before
deploying.

## Access control (`WEBUI_TOKEN`)

Auth is **opt-in and off by default**: with `WEBUI_TOKEN` unset (or empty) the
service behaves exactly as before — no login page, every endpoint/WebSocket/
static file open, which is the right default on a trusted LAN.

Set the token in the unit (never in a committed file or in
`ops/deploy-webui.sh` defaults) to require an access token:

```ini
# /etc/systemd/system/zynthian-webui.service.d/token.conf
[Service]
Environment=WEBUI_TOKEN=<long-random-token>
```

then `systemctl daemon-reload && systemctl restart zynthian-webui`.

Threat model and guidance:

* **Single shared token, not multi-user.** Everyone who can unlock the box
  shares one token and one privilege level (full instrument, routing, snapshot
  and VNC control). It stops casual/unknown clients on the network, not a user
  who already has the token.
* **TLS is strongly recommended for token transport.** The box serves the same
  app over plain HTTP (`:8088`) and HTTPS (`:8443`, self-signed). Over plain
  HTTP the token and the session cookie travel in clear text; use the HTTPS
  listener (accept the certificate warning once, or install the certificate).
  The session cookie is `HttpOnly; SameSite=Strict` and deliberately not
  `Secure`, so a plain-HTTP login still works on a trusted LAN.
* **Sessions are server-side and in memory.** A restart of
  `zynthian-webui` logs every browser out (the session store is not persisted);
  `POST /api/logout` revokes one session. Sessions expire after 7 days.
* **Never log or commit the token.** The server prints only whether auth is
  enabled; the submitted token is never echoed in a reply and `/api/*` failures
  answer a fixed `unauthorized` / `invalid token` message.
* **Protection scope:** every `/api/*` route (including VNC/audio control,
  backup/restore and `GET /api/version`), every `/ws/*` upgrade (MIDI, audio,
  VNC) and every static asset. Only `GET /api/auth/status`, `POST /api/login`
  and `GET /login` are public. See [API.md](API.md#optional-access-control-webui_token).
* **VNC/monitor behind the token:** the VNC WebSocket and the audio monitor
  WebSocket are rejected with `401` before the upgrade when unauthenticated, and
  an unauthenticated browser only ever receives the login page.

Quick local verification (no box needed): start the binary with
`WEBUI_TOKEN=secret` and check `POST /api/login` / `GET /api/auth/status` /
`401` responses with `curl`; with the variable unset the same requests behave
exactly as before.

## PWA, offline shell and backup/restore

* **Installable PWA.** `GET /manifest.webmanifest` and `/icons/icon-192.png` /
  `/icons/icon-512.png` (regenerated with `python3 ops/gen-pwa-icons.py`) make
  the UI installable in a standalone window. The theme/background colours match
  the app palette.
* **Offline shell.** `ops/build-web.sh` bundles `web/sw.ts` into the git-ignored
  `public/sw.js` with a build hash baked into the cache name
  (`zynthian-webui-<hash>`). The worker is registered only in a secure context
  (HTTPS or localhost) and only behind an authenticated load; it caches the app
  shell (`/`, `/style.css`, `/app.js`, `/audio-worklet.js`, the manifest and the
  icons) and **never** touches `/api/*`, `/ws/*`, `/login` or `/sw.js`. With the
  box unreachable, the cached shell still renders and a top banner reads
  "offline — showing cached app; will reconnect when the box is reachable";
  coming back online clears it and refreshes state. When `WEBUI_TOKEN` is set,
  the cached shell still cannot reach data offline and returns to the login page
  once the session is gone.
* **Backup / restore.** `GET /api/backup` downloads the allowlisted config files
  (`webui-decks.json`, `webui-deck-recovery.zss`, `webui-routes.json`,
  `webui-seq.json`, `webui-setlist.json`, `webui-launchpad.json`,
  `webui-favorites.json`, `webui-mpk.json`) as one
  JSON envelope; `POST /api/restore` (from the health overlay's "Backup &
  restore" section, which requires an explicit confirm) validates the whole
  envelope, copies the existing files aside, stages and atomically renames the
  new bodies, and rolls back on failure. Pre-restore copies are kept under
  `/root/backups/restore-<unix>/` (or as `<name>.pre-restore-<unix>` next to the
  file when `/root/backups` is not writable) — that is the undo path for a bad
  restore. Decks + the deck recovery snapshot and Launchpad/MPK settings
  require a restart as noted by the restore reply (`restart_required`).
* **Version.** `GET /api/version` reports the crate version compiled into the
  running binary (`{"ok":true,"version":"..."}`), so a deploy can be verified
  against the expected build without reading the binary.

## Provisioning sequence

Run from the repository root. All steps are safe to re-run and are no-ops when already
converged.

```bash
export ZHOST=zynthian.local ZUSER=root
export VNC_PASS='your-short-password'

bash ops/upsert-ssh-key.sh       # installs your public key (needs ZPASS on first run)
bash ops/upsert-audio.sh         # soundcard + jackd options + jack2 unit
bash ops/upsert-vnc.sh           # x11vnc service password
bash ops/upsert-ctrldev.sh       # installs ctrldev driver into Zynthian UI tree
bash ops/fetch-vendor-libs.sh    # copies aarch64 libjack + libzynseq.so into vendor/
bash ops/upsert-zynseq-shim.sh   # builds/ships bridge, installs shim + ordering drop-in
bash ops/deploy-webui.sh         # builds SPA + server, ships and restarts webui
bash ops/check.sh                # health report
```

### What each script changes

* **`upsert-ssh-key.sh`** — appends the local public key to root's
  `authorized_keys`. Requires `ZPASS` only until key login works.
* **`upsert-audio.sh`** — updates `/zynthian/config/zynthian_envars.sh` and the `jack2`
  systemd unit for the configured soundcard/JACK options (on a Pi 4 with the headphone
  jack, `hw:Headphones -r 48000 -p 480 -n 3 -X raw`, 10 ms period). Restarts `jack2` when
  changed and verifies it is active.
* **`upsert-vnc.sh`** — writes the RFB password file and ensures the x11vnc service runs
  with `VNC_PASS`. Note that X display numbers can change after maintenance restarts; see
  troubleshooting.
* **`upsert-ctrldev.sh`** — copies the GPL ctrldev driver into
  `/zynthian/zynthian-ui/zyngine/ctrldev_user/zynthian_ctrldev_webui.py` and restarts the
  Zynthian UI if changed.
* **`fetch-vendor-libs.sh`** — fetches `libjack.so.0` (link-time only) and `libzynseq.so`
  from the box into `vendor/aarch64-linux-gnu/`. The directory is git-ignored;
  `libzynseq.so` is never redistributed.
* **`upsert-zynseq-shim.sh`** — performs a maintenance cycle: stops the Zynthian UI,
  builds and ships `zynthian-bridge`, installs the service, the Python proxy
  `zynseq_remote.py` and a marked loader patch in `zynseq.py`, adds a systemd drop-in that
  starts the bridge before the Zynthian UI, and restarts the UI. `--revert` restores
  `zynseq.py.orig`, removes the drop-in, disables the bridge and starts the UI with the
  local library. A backup of the original `zynseq.py` is kept as `zynseq.py.orig`.
  * **Bridge-only upgrade without losing the live sequence:** `libzynseq` state is
    in-memory. Save the old bridge's `getState` blob first; briefly `SIGSTOP` the
    Zynthian Python UI process while restarting `zynthian-bridge` (stopping the bridge
    alone does not stop `zynthian.service`), restore the blob with `setState`, then call
    `enableChannel(chan, true)` for every live deck channel (`setState` does not restore
    the channel-enable table, so newly inserted phrases would otherwise get `repeat=0`
    and ignore play state), reconnect the `zynseq` JACK ports (`zynseq:output` →
    `ZynMidiRouter:step_in`, `ZynMidiRouter:step_out` → `zynseq:input`, metronome →
    `zynmixer_bus:input_01a/b`) if the graph lost them, and resume the UI. Alternatively
    run the full `upsert-zynseq-shim.sh` maintenance restart and restore from the UI's
    snapshot.
* **`upsert-zynthian-xrun-guard.sh`** — idempotently patches the box's `cb_jack_xrun`
  callback (bounded logging under XRUN bursts) and adds the ZynAddSubFX pty drain;
  `--revert` restores both files, `--restart` applies with the safe warm restart order.
* **`recover-box.sh`** — bounded emergency/maintenance recovery (quiesce, stale X lock
  cleanup, `last_state.zss` validation, safe bring-up order, verification). `--status`
  is read-only; `--no-kill` avoids hard kills.
* **`deploy-webui.sh`** — builds the frontend (`tsc` strict type-check + `esbuild`
  bundle), cross-compiles the Rust server with `cargo zigbuild --release
  --target aarch64-unknown-linux-gnu.2.28`, ships
  the binary and `public/` to `/opt/zynthian-webui/public`, upserts the
  `zynthian-webui.service` unit (including `Environment=VNC_PASS=…`) and restarts it if
  anything changed.

The root `justfile` wraps these (`just provision`, `just deploy`, `just check`, etc.).

## Services and ports

| Unit / process | Ports | Notes |
|---|---|---|
| `jack2.service` | — | ALSA raw MIDI (`-X raw`) and audio; must be up before the bridge/zynthian |
| `zynthian-bridge.service` | Unix socket `/run/zynthian-bridge/seq.sock` | GPL addon; starts before `zynthian.service`; owns JACK client `zynseq` |
| `zynthian.service` | X11 display | Native Zynthian UI using the `zynseq` shim; runs the ctrldev driver |
| `zynthian-webui.service` | HTTP `:8088`, HTTPS `:8443` | MIT server + embedded SPA; binds to JACK; restarts with JACK |
| `x11vnc` / `vncsnap` | VNC `:5900`, noVNC `:6080` | Used by `/ws/vnc` and the standalone viewer |
| Zynthian webconf | `:80` / `:443` | Upstream Zynthian management UI |

The server reads `WEBUI_TLS_CERT` and `WEBUI_TLS_KEY` (by default Zynthian's webconf
certificate paths). If both files are readable it starts the HTTPS listener on
`WEBUI_TLS_ADDR` (:8443); otherwise it logs a note and serves only plain HTTP on
`WEBUI_ADDR` (:8088). It does not generate certificates. HTTPS (with a certificate the
browser trusts, or after accepting a self-signed warning) is required for browser
secure-context features such as AudioWorklet and output-device selection.

## TLS and networking

* Access over HTTPS (`https://<box>:8443/`) for the full feature set. Self-signed
  certificates require accepting a browser warning once per device.
* If you put the box on a LAN, give it a stable DHCP lease or DNS record. mDNS
  (`.local`) depends on the client OS and network multicast configuration; a static IP or
  router DNS entry is more reliable.
* Restrict ports `8088`, `8443`, `5900`, `6080` and `22` to trusted networks. Do not expose
  the server directly to the internet without a reverse proxy and authentication.
* For a trusted certificate, install a certificate/key pair at Zynthian's webconf
  certificate paths (or set `WEBUI_TLS_CERT` / `WEBUI_TLS_KEY` in the service unit) and
  restart the web UI.

## Health checks and verification

`bash ops/check.sh` reports service states, JACK ports, bridge socket, shim marker,
required modules, local state files, and whether the XRUN guard and ZynAddSubFX pty
drain are installed. Useful individual checks on the box:

```bash
timeout 5 systemctl is-active jack2 zynthian-bridge zynthian zynthian-webui
timeout 5 jack_lsp | head -30
timeout 5 ls -l /run/zynthian-bridge/seq.sock
curl -sk https://127.0.0.1:8443/api/state | python3 -m json.tool | head -40
curl -sk https://127.0.0.1:8443/api/seq/state | python3 -m json.tool | head -40
```

If the UI is reachable but audio crackles, check throttling and XRUNs on the box:

```bash
vcgencmd get_throttled        # expect 0x0
journalctl -b | grep -c XRUN  # expect 0 after a clean boot
```

## Hardware-independent integration suite

`just integration-sim` builds the frontend, starts the checked-in Docker
simulator (`ops/integration/simulator/`) and runs the full API + Playwright
suite; `just integration-live` runs the safe subset against the live box and
restores baseline state (focus/preset/mixer/params/MPK/Launchpad settings and
removes temp scenes).  Destructive writes are simulator-only unless
`INTEGRATION_ALLOW_DESTRUCTIVE=1`.  See [INTEGRATION.md](INTEGRATION.md) for
targets, prerequisites, simulator scope, live safety and the hardware checklist
(physical MIDI/ADC, Launchpad LED timing and JACK RT are not covered by the
simulator).

## Safe warm restart order (critical)

Starting `zynthian.service` while `zynthian-webui.service` is active has
repeatedly produced an XRUN flood and wedged jackd.  For any restart that
reloads Zynthian UI code or drivers (including the xrun guard below), use the
verified warm order:

1. stop `zynthian-webui.service` first and wait until it is inactive;
2. stop/kill `zynthian.service` (JACK unblocks once Zynthian's clients are
   gone); clean stale `/tmp/.X*-lock` + `/tmp/.X11-unix/X*` only if the owning
   Xorg is dead;
3. start `zynthian.service` **without webui running**;
4. wait ~12 s for the UI/driver;
5. start `zynthian-webui.service`, wait for HTTP `http://127.0.0.1:8088/api/state`;
6. verify `timeout 5 jack_lsp` responds.

`zynthian-webui` has a 600 ms shutdown watchdog, but systemd stops can still be
slow if JACK is wedged: use `systemctl stop --no-block` + a short wait, then
`systemctl kill -s SIGKILL <unit>` if needed.  Never `shutdown` or `reboot` the
box from ops scripts; never change audio or network configuration during
recovery.

## JACK XRUN guard and ZynAddSubFX pty drain

`ops/upsert-zynthian-xrun-guard.sh` idempotently patches both box files that
close the recurring XRUN wedge chain:

- **XRUN guard** — `/zynthian/zynthian-ui/zynautoconnect/zynthian_autoconnect.py`:
  `cb_jack_xrun(delayed_usecs)` stays cheap under an XRUN burst;
  - keeps the existing `xruns` counter and `state_manager.status_xrun` values
    (`1` for a zero-delay XRUN, `2` otherwise);
  - logs the first XRUN with the original `Jack Audio XRUN!` message, then at
    most one aggregated warning every ~2 s containing the suppressed count —
    no f-string or logger call on suppressed callbacks;
  - is wrapped in stable marker lines (`# >>> webui-xrun-guard: begin >>>` /
    `# <<< webui-xrun-guard <<<`).
- **ZynAddSubFX pty drain** —
  `/zynthian/zynthian-ui/zyngine/zynthian_engine_zynaddsubfx.py`: right after
  `self.start()` in `__init__` (before `self.reset()`), a daemon thread named
  `webui-zynaddsubfx-pty-drain` duplicates `self.proc.child_fd`, reads and
  discards output in 64 KiB chunks until EOF/OSError, and closes the duplicate
  fd in `finally`.  Only ZynAddSubFX is drained (other engines use pexpect
  prompts for IPC).  The inserted block is wrapped in stable marker lines
  (`# >>> webui-zynaddsubfx-pty-drain: begin >>>` /
  `# <<< webui-zynaddsubfx-pty-drain <<<`).

Usage:

```bash
# Patch both files only (idempotent; prints how to activate them)
bash ops/upsert-zynthian-xrun-guard.sh

# Patch/re-apply both and activate with the safe warm restart order
bash ops/upsert-zynthian-xrun-guard.sh --restart

# Restore both original files byte-for-byte (backups are kept for re-apply)
bash ops/upsert-zynthian-xrun-guard.sh --revert
```

The first edit backs up each pristine file once and never overwrites the
backups:

- `zynautoconnect/zynthian_autoconnect.py.orig` and
  `/root/backups/zynthian_autoconnect.py.orig`
- `zyngine/zynthian_engine_zynaddsubfx.py.orig` and
  `/root/backups/zynthian_engine_zynaddsubfx.py.orig`

`--revert` restores both target files byte-for-byte from those backups and
keeps the backups.  The script checks both target files with the box's Python
(`/zynthian/venv/bin/python3 -m py_compile`) and does not restart anything
unless `--restart` is passed (or changes are activated via
`ops/recover-box.sh`).  `ops/check.sh` reports both markers as
`xrun guard: installed` / `absent` and `pty drain: installed` / `absent`;
absence is informational and does not change `check.sh`'s exit semantics.

## Emergency / maintenance recovery

`ops/recover-box.sh` is the bounded recovery path for a wedged or half-up box:

```bash
bash ops/recover-box.sh            # full quiesce + clean + safe bring-up + verify
bash ops/recover-box.sh --status   # read-only status; exit 0 only if healthy
bash ops/recover-box.sh --no-kill  # graceful systemctl stops only (no SIGKILL/pkill)
```

What a real run does (all steps time-bounded; no reboot, no audio/network
changes):

1. **Quiesce** — stops `zynthian-webui` -> `zynthian` -> `zynthian-bridge` ->
   `vncserver0` (if it was active) -> `jack2` using `systemctl stop --no-block`
   with a short wait, then SIGKILL for stragglers; kills leftover
   `zynthian_main.py`, `zynthian.sh`, `zynaddsubfx`, `jalv`, `jackd`, `Xorg`,
   `xinit`, `startx`, `x11vnc` without touching ssh or systemd.
2. **Clean stale X state** — removes `/tmp/.X*-lock` and
   `/tmp/.X11-unix/X*` whose PID is not a live `Xorg`.
3. **State check** — validates `snapshots/last_state.zss`; a corrupt file
   (invalid JSON or malformed chain/slot shape) is moved to
   `/root/backups/last_state.zss.corrupt-<timestamp>`.  A valid file is kept;
   `webui-decks.json`, `webui-routes.json`, `zynseq/`, snapshots and setlists
   are never modified.
4. **Safe bring-up** — resets failed units, then starts in the verified order:
   `jack2` -> verify `timeout 5 jack_lsp` -> `zynthian-bridge` (wait for
   `/run/zynthian-bridge/seq.sock`) -> `zynthian` with webui stopped -> wait
   ~12 s for the UI/driver -> `zynthian-webui` -> wait for HTTP `/api/state`
   (and a bounded wait for saved decks to reappear) -> restart `vncserver0` if
   it was previously active.
5. **Verify** — all services active, `timeout 5 jack_lsp`, bridge socket,
   `zynthian_main.py`, `/api/state`, then `bash ops/check.sh`; exits non-zero
   if anything is still unhealthy.

The script is idempotent (it can be re-run on a healthy box) and logs each
step.  Do not use it as a substitute for a planned deploy; for an XRUN
guard/drain reload use `ops/upsert-zynthian-xrun-guard.sh --restart` unless the
box is already wedged.

## Rollback and recovery

* **Bridge/shim rollback:** `bash ops/upsert-zynseq-shim.sh --revert` restores the local
  `libseq` path (then restart/redeploy as needed). The original `zynseq.py` remains at
  `zynseq.py.orig`.
* **Backups:** scripts write timestamped backups under `/root/backups/` (set by
  `ops/remote/lib.sh`) before editing box files; a config restore keeps pre-restore
  copies under `/root/backups/restore-<unix>/` (or `<name>.pre-restore-<unix>` next to
  the file if that directory is not writable).  `ops/gen-pwa-icons.py` regenerates the
  PWA icons with the Python standard library. The XRUN guard / pty drain keep their
  pristine backups as `<file>.orig` and also mirror them under `/root/backups/`.
* **JACK wedge after maintenance:** if `jack_lsp` hangs or fails, terminate and restart
  JACK with `systemctl kill -s SIGKILL jack2.service`, reset failed units, then start
  `jack2`, `zynthian-bridge`, `zynthian`, `zynthian-webui` in that order. Always bound
  commands with `timeout` (e.g. `timeout 5 jack_lsp`).
* **VNC after maintenance restarts:** if Xorg has moved to another display number (for
  example `:2` because stale `/tmp/.X0-lock`/`.X1-lock` files remain), `vncserver0.service`
  may target the wrong display. A full reboot clears `/tmp`; alternatively point x11vnc
  at the active display until the next reboot.
* **Deck recovery + boot-time duplication:** `webui-decks.json` is minimal
  lane topology only; the hidden `webui-deck-recovery.zss` snapshot holds the
  sound/mix state and is saved debounced, on clean shutdown and via
  `POST /api/decks/recovery/save` (status at `GET /api/decks/recovery`,
  confirmed restore at `POST /api/decks/recovery/restore`). Startup tries the
  recovery snapshot first (sequences untouched, tempo/phrase preserved) and
  falls back to bare lanes. `webui-decks.json` remains the lane allowlist. The
  server deduplicates saved records by MIDI channel, adopts at most one chain per deck on
  startup, and skips preset reloads when the saved preset name is empty. If a corrupt
  `last_state.zss` causes duplicate chains, remove/rename that file and restart the UI.
* **USB MIDI hotplug:** capture port indices in JACK (`system:midi_capture_N`) grow on
  replug. The server assigns fixed tap slots densely and rewires them automatically
  within a couple of seconds; no restart is required.

## Updating

```bash
git pull
bash ops/fetch-vendor-libs.sh   # only needed if the box libraries changed
bash ops/deploy-webui.sh        # frontend + server
# only when the GPL addon/shim changed:
bash ops/upsert-zynseq-shim.sh
```

Check `/tmp/zynthian-webui/driver.log` and `journalctl -u zynthian-webui -n 50 --no-pager`
when diagnosing API or ctrldev failures.
