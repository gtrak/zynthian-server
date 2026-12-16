# Launchpad cheatsheet

The Rust service owns the Launchpad hardware directly (no browser needed). The on-screen
pads view mirrors the same state machine: `GET /api/lp/state`, `POST /api/lp/action`.

## Top row (left → right)

| Button | Action |
|---|---|
| ▲ / ▼ | Vertical navigation: stepper = step page ±1 · notes = octave ±1 · roll = pitch window ±8 |
| ◄ / ► | Horizontal navigation: stepper = previous/next **armed deck** · notes = root key ∓1 · roll = step page ±1 |
| **Session** | Step sequencer: columns = tracks/decks, rows = steps 1–8; tap a pad to toggle a step |
| **Note** | Play the armed deck in the selected scale; lit pads show note names |
| **Custom** | Piano roll: rows = pitches, columns = steps for the armed deck; tap to toggle notes |
| **● Capture MIDI** | Start/stop sequencer transport; while running in Note mode, played notes are captured into the armed deck's pattern at the current step |

## Right column (printed top → bottom)

| Button | Action |
|---|---|
| **Volume** | Grid becomes per-track level faders (tap row sets level) |
| **Pan** | Grid becomes per-track balance faders (left → right) |
| **Send A / Send B** | Unavailable in Zynthian's per-chain mixer (LED off) |
| **Stop Clip** | Bottom row triggers All Notes Off / All Sound Off per track |
| **Mute** | Bottom row toggles mute per track |
| **Solo** | Bottom row toggles solo per track |
| **Record Arm** | Bottom row arms a track/deck for the pads (independent of web focus) |

Pressing the active mixer function again (or a mode button) returns to the grid.

## LED quick reference

* Off / dim / bright green / orange / red — idle, available, active, mixer-active Session,
  running Capture.
* Track colours: yellow, red, blue, magenta, cyan, green, orange, purple.
* Playhead: amber outline / pulsing white on the active cells.
* Mute = red, solo = yellow, armed deck = green on Record Arm.

## Hotplug / trouble

* Plugging/unplugging the Launchpad is detected within ~2 seconds; JACK capture indices
  can change after replug and the bridge rewires automatically.
* If the web Play → Pads view shows the amber "No Launchpad detected" warning, check the
  USB data cable and `lsusb` on the box. Touch mirror still controls the same surface.
* Full reference and verification details: [`../docs/launchpad.md`](../docs/launchpad.md).
