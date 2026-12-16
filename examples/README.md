# Examples

Small, self-contained ways to talk to a running `zynthian-server`.

* **[`config.env.example`](config.env.example)** — template for the environment variables
  used by the ops scripts and browser examples. Copy to `.env` locally (git-ignored) and
  fill in your box host and VNC password. Never commit real credentials.
* **[`api-tour.sh`](api-tour.sh)** — read-only `curl` tour of the REST API (state, devices,
  Launchpad mirror, sequencer view, snapshots, routes). Safe to run against a live box.
* **[`demo-pattern.sh`](demo-pattern.sh)** — opt-in (`--yes`) example that writes a short
  note pattern to one deck channel and starts the transport, demonstrating the sequencer
  API. It changes the pattern on the chosen channel; clear it afterwards or use a spare
  deck.
* **[`play-note.html`](play-note.html)** — standalone browser page (no build step) that
  connects to `/ws/midi`, plays notes on the focused deck synth, and demonstrates panic.
  Open it directly in a browser or serve it anywhere; WebSocket connections can target
  the box cross-origin. If the box uses HTTPS with a self-signed certificate, visit
  `https://<box>:8443/` first and accept the certificate.
* **[`launchpad-cheatsheet.md`](launchpad-cheatsheet.md)** — concise printable button map
  for Launchpad X / original Launchpad.

See [`../docs/API.md`](../docs/API.md) for complete endpoint documentation.
