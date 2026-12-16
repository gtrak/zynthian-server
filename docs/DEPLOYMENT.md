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
required modules and local state files. Useful individual checks on the box:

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

## Rollback and recovery

* **Bridge/shim rollback:** `bash ops/upsert-zynseq-shim.sh --revert` restores the local
  `libseq` path (then restart/redeploy as needed). The original `zynseq.py` remains at
  `zynseq.py.orig`.
* **Backups:** scripts write timestamped backups under `/root/backups/` (set by
  `ops/remote/lib.sh`) before editing box files.
* **JACK wedge after maintenance:** if `jack_lsp` hangs or fails, terminate and restart
  JACK with `systemctl kill -s SIGKILL jack2.service`, reset failed units, then start
  `jack2`, `zynthian-bridge`, `zynthian`, `zynthian-webui` in that order. Always bound
  commands with `timeout` (e.g. `timeout 5 jack_lsp`).
* **VNC after maintenance restarts:** if Xorg has moved to another display number (for
  example `:2` because stale `/tmp/.X0-lock`/`.X1-lock` files remain), `vncserver0.service`
  may target the wrong display. A full reboot clears `/tmp`; alternatively point x11vnc
  at the active display until the next reboot.
* **Boot-time deck duplication:** `webui-decks.json` is the deck source of truth. The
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
