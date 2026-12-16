# HTTP and WebSocket API

All endpoints are served by `zynthian-webui` on the same origin as the SPA
(`http://<box>:8088`, `https://<box>:8443`). JSON responses use
`Content-Type: application/json`. Errors from orchestrated endpoints return a JSON body
`{"ok": false, "error": "..."}` with an appropriate 4xx/5xx status.

Examples below use `BASE` and are safe to adapt:

```bash
export BASE=https://zynthian.local:8443
# add -k only for a self-signed certificate during testing
```

## State and control

### `GET /api/state`

Returns the current box state:

```json
{
  "midi_slot": "ZynMidiRouter:dev3_in",
  "audio_listeners": 0,
  "devices": [
    {
      "index": 1,
      "name": "Launchpad X LPX DAW",
      "capture_port": "system:midi_capture_1",
      "playback_port": "system:midi_playback_1",
      "connected_to": ["webui:in1"]
    }
  ],
  "ports": ["system:midi_capture_1", "..."],
  "zynthian": { "chains": [], "id": 42 }
}
```

`midi_slot` is the JACK port name of the router input our virtual MIDI device is wired
to (`null` if not found). `zynthian` mirrors the ctrldev state snapshot: chains/decks,
engines, presets, controllers, effects, mixer values and snapshot metadata. Some fields
are optional; treat unknown fields as additive.

### `POST /api/cmd`

Generic ctrldev command relay. The server stamps a request `id`, sends the JSON command to
the ctrldev driver over SysEx, waits up to ~3 seconds for the tagged state file and returns:

```json
{ "sent": true, "id": 42, "zynthian": { "...": "state after the command" } }
```

Common commands (see `addons/zynthian-bridge/zynthian_ctrldev_webui.py` for the complete
list and fields):

| `cmd` | Example body | Purpose |
|---|---|---|
| `add_chain` | `{"cmd":"add_chain","engine":"ZY"}` | create a deck |
| `remove_chain` | `{"cmd":"remove_chain","chain_id":4}` | delete a deck |
| `set_preset` | `{"cmd":"set_preset","chain_id":1,"index":5}` | load preset by index (or `"name"`) |
| `set_param` | `{"cmd":"set_param","chain_id":1,"symbol":"cutoff","value":0.4}` | set a controller |
| `add_fx` / `remove_fx` | `{"cmd":"add_fx","chain_id":1,"engine":"Reverb","slot":1}` | manage effects |
| `mixer` | `{"cmd":"mixer","chain_id":1,"level":0.8,"balance":0.0,"mute":false,"solo":false}` | set a strip |
| `rename` | `{"cmd":"rename","chain_id":1,"title":"Lead"}` | rename a deck |
| `route` | `{"cmd":"route","chain_id":1,"midi_inputs":["webui:midi_out"]}` | route MIDI inputs |
| `lp_own` | `{"cmd":"lp_own"}` | take Launchpad ownership from Zynthian |

Snapshots and ZS3 have dedicated routes below (they use a per-request response file and
bounded timeouts).

### `GET /api/catalog/{kind}`

Returns a catalog JSON file refreshed by the ctrldev driver. `kind` is `engines`, `banks`,
or `presets`. Unknown kinds return `null`; `banks`/`presets` can also be `null` until a
deck has selected an engine/bank (the SPA treats that as an empty catalogue). Requesting a
catalog refreshes it via `/api/cmd` or the browser's actions; inspect the live response
for exact contents.

## Device routing

### `GET /api/routes`

```json
{ "routes": [{ "dev": 1, "lo": 36, "hi": 60, "chan": 2, "device": "LPK25" }] }
```

`dev` is the current JACK MIDI capture device index. The server also stores the
stable `device` label (JACK alias/card name) and re-resolves `dev` when a replug or
reboot changes rawmidi capture numbering. `/api/state` exposes each device's `aliases`
so clients can pair them deterministically.

### `POST /api/routes`

* Assign/replace a rule for a device:
  `{"dev":1,"lo":0,"hi":127,"chan":2}` (omitted `lo`/`hi` default to 0/127).
* Remove all rules for a device: `{"dev":1,"clear":true}`.

Returns `{ "routes": [...] }` and persists to `webui-routes.json` on the box. Rules wire a
physical controller's note range to a deck MIDI channel; unrouted devices stay available to
Zynthian's own routing. Launchpad devices are owned separately by the Launchpad service.

## Sequencer

The sequencer API maps each live deck (non-main chain with a MIDI channel) to zynseq's
default layout:

```text
scene 0, phrase 0, sequence = deck midi_chan (0..15), track 0, position 0
```

Edits are visible in the native Zynthian UI and vice versa. All sequencer routes return
the current state view on success (for mutations) or the view structure shown below.

### `GET /api/seq/state`

```json
{
  "ok": true,
  "scene": 0,
  "phrase": 0,
  "tempo": 120.0,
  "bpb": 4,
  "beat": 0,
  "playing": false,
  "playing_sequences": 0,
  "step": 0,
  "decks": [
    {
      "chan": 0,
      "scene": 0,
      "phrase": 0,
      "sequence": 0,
      "track": 0,
      "pattern": 1,
      "beats": 4,
      "steps": 16,
      "steps_per_beat": 4,
      "clocks_per_step": 24,
      "play_state": 0,
      "play_step": 0,
      "notes": [
        { "step": 0, "note": 60, "velocity": 100, "duration": 1.0 }
      ]
    }
  ]
}
```

`play_state` follows `zynseq` (`0` stopped, non-zero playing). Reading state calls
`getState()` on the bridge, which can take ~100 ms on a Pi; use the playhead endpoint for
animation while the transport runs.

### `GET /api/seq/playhead`

Cheap scalar-only poll (no full `getState()`):

```json
{
  "ok": true,
  "beat": 4,
  "playing": true,
  "playing_sequences": 2,
  "step": 3,
  "decks": [{ "chan": 0, "play_state": 1, "play_step": 3 }]
}
```

### `POST /api/seq/tempo`

`{"bpm": 120}` — range `10 <= bpm < 500`.

### `POST /api/seq/transport`

`{"action": "start" | "stop" | "toggle"}`. `start` resets every deck lane's play position,
sets lanes playing, and starts the web UI transport client. `stop` stops the lanes and
releases the web UI client. Returns the state view.

### `POST /api/seq/note`

`{"chan": 0, "step": 0, "note": 60, "velocity": 100, "duration": 1.0}` — adds/replaces a
note. Optional `remove: true` removes the note at `(step, note)`. `chan` is the deck MIDI
channel (0–15). Creates the track/pattern on the lane when absent. Validation errors
return HTTP 400 with a JSON error.

### `POST /api/seq/clear`

`{"chan": 0}` clears that deck's pattern; omit `chan` to clear all deck patterns.

### `POST /api/seq/length`

`{"chan": 0, "steps": 32}` sets the pattern length in steps; must be a multiple of
`steps_per_beat` reported in state.

Errors: `400` validation, `502` bridge RPC error, `503` bridge unavailable.

## Snapshots and ZS3

These routes relay to the ctrldev driver inside the Zynthian UI. Success replies are JSON
with `ok: true`; errors are `400` (validation/unknown/overwrite), `502` (driver failure)
or `504` (timeout). Full snapshots persist chains, engines, mixer and the zynseq pattern;
ZS3 stores/loads sub-states of the current snapshot (ZS3 does not cover zynseq).

### `GET /api/snapshots`

Returns the snapshot list, current snapshot and ZS3 list:

```json
{
  "ok": true,
  "snapshots": ["000-Factory", "song.zss"],
  "current": "song.zss",
  "zs3": [{ "id": "zs3-0", "title": "Verse", "index": 0 }],
  "current_zs3": null
}
```

### `POST /api/snapshots/save`

`{"name": "song.zss", "overwrite": false}`. Names are strict basenames matching
`[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\.zss`; path separators and traversal are rejected.
Returns the snapshot view plus `saved`.

### `POST /api/snapshots/load`

`{"name": "song.zss"}` (or a listed `dir/name.zss`). Returns the view plus `loaded`.
`load` has the longest timeout (~30 s) because restoring rebuilds chains and engines.

### `POST /api/zs3/save`

`{"title": "Chorus"}` (title optional). Returns the view plus `saved_zs3`, `title`, `index`.

### `POST /api/zs3/load`

`{"id": "zs3-1"}`. Returns the view plus `loaded_zs3` and `changed`.

### `POST /api/zs3/next` / `POST /api/zs3/prev`

No body. Steps through saved ZS3s; returns the view plus `changed` and an optional
`message` at the ends.

## Launchpad mirror

### `GET /api/lp/state`

Returns the Rust Launchpad surface state: connection/device info, mode (`stepper`,
`notes`, `roll`), mixer function, armed deck/channel, scale/root/octave, pad page, playhead,
and the 64+8+8 LED palette values. This is the source of truth for the browser pads view.

### `POST /api/lp/action`

Mirrors hardware actions on the state machine; returns the updated view.

| Action | Body |
|---|---|
| top row button | `{"action":"top","t": 4}` (`4=Session`, `5=Note`, `6=Custom`, `7=Capture`; `0..3` navigation) |
| right column button | `{"action":"right","q": 7}` (`0=Record Arm` … `7=Volume` in bottom-to-top order) |
| pad press/release | `{"action":"pad","i": 0, "on": true, "vel": 100}` (`i` = `row*8+col`, 0 = bottom-left) |
| settings | `{"action":"set","padMode":"stepper","mixFn":"none","armedChan":0,"root":0,"scale":"major","octave":3,"padPage":0,"rollBase":48}` |

Only the fields present in a `set` action are changed. Settings persist to
`webui-launchpad.json`.

## WebSockets

### `/ws/midi` — binary MIDI bridge

Browser → server frames are binary with a one-byte opcode followed by payload:

| First byte | Payload | Effect |
|---|---|---|
| `0x01` | MIDI bytes | Send to the synth/router (`webui:midi_out`) |
| `0x02` | MIDI bytes | Send to hardware MIDI devices |
| `0x03` | — | Panic: all-notes-off + all-sound-off on all 16 channels |
| `0x04` | SysEx bytes | Send SysEx to hardware devices |

Text frames containing `panic` (case-insensitive) also trigger panic.

Server → browser binary frames:

```text
0x10 <device-index:u8> <midi bytes...>
```

A tapped hardware MIDI input event, tagged with the JACK capture index. When the browser
disconnects, the server sends panic to synths/devices to avoid stuck notes.

### `/ws/audio` — master-bus monitor

Binary frames contain one block of the box's master bus as 48 kHz stereo 16-bit PCM.
Wire layout (little-endian):

```text
seq   : u32   monotonic block sequence
frames: u16   sample frames in this block (at most 512)
flags : u16   bit 0 = stereo
data  : i16[frames * 2]  interleaved L,R samples (full-scale ±32767)
```

The browser resamples the 48 kHz stream to the audio device's rate in the worklet. The
server tracks `audio_listeners` and only taps JACK while a monitor client is connected.

### `/ws/vnc` — built-in VNC proxy

WebSocket carrying an RFB 3.8 stream to the browser. The server authenticates to x11vnc
using `VNC_PASS` and presents an unauthenticated RFB stream to the browser. If
`VNC_PASS` is not configured, the first message is:

```json
{"vnc_error": "VNC_PASS is not configured"}
```

The browser client (`web/vnc.ts`) implements the minimal RFB 3.8 subset (Raw, CopyRect,
pointer/key events).

## Error and status reference

| Endpoint family | 400 | 502 | 503 | 504 |
|---|---|---|---|---|
| `/api/seq/*` | validation error | bridge RPC error | bridge unavailable | — |
| `/api/snapshots/*`, `/api/zs3/*` | validation/unknown/overwrite | ctrldev failure | — | driver timeout |
| `/api/cmd` | never rejects malformed JSON gracefully | returns `sent:false` if bridge unavailable | — | — |

Malformed JSON request bodies are rejected by the router with HTTP 400/422 depending on
the extractor; clients should always send `Content-Type: application/json`.
