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

## Health and panic

### `GET /api/health`

Bounded health report (all box probes time out within 700 ms; no lock is held across a
probe). `level` is `ok`, `warn` or `fail`; top-level `ok` is true when no check failed.

```json
{
  "ok": true,
  "summary": "ok with 1 warning: routes",
  "ts": 1797470072,
  "checks": [
    { "id": "jack", "label": "JACK", "level": "ok", "detail": "2 device(s), 99 port(s), webui client present" },
    { "id": "bridge", "label": "Bridge", "level": "ok", "detail": "zynthian-bridge ping ok" },
    { "id": "ctrldev", "label": "Controller", "level": "ok", "detail": "age 49s, 5 device(s), zmip 1" },
    { "id": "decks", "label": "Decks", "level": "ok", "detail": "6 deck(s): ..." },
    { "id": "routes", "label": "Routes", "level": "warn", "detail": "no device routes (native MIDI channel routing)" },
    { "id": "audio", "label": "Audio", "level": "ok", "detail": "1 listener(s)" },
    { "id": "power", "label": "Power", "level": "ok", "detail": "throttled=0x0" }
  ]
}
```

Checks are `jack`, `bridge`, `ctrldev`, `decks`, `routes`, `audio` and `power`. The box
power probe runs `vcgencmd get_throttled`; missing tools degrade to `warn`, never crash.

### `POST /api/panic`

Fail-safe panic: releases every note/CC held through `/ws/midi`, sends All Notes Off
(CC 123) and All Sound Off (CC 120) on all channels and to every MIDI output, and clears
the server's active-note trackers. Returns `{"ok":true}`. The same panic runs
automatically when a `/ws/midi` connection closes or errors, when a device route is
changed/removed (on the old channel), and from the SPA panic button / Space key.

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

### Layout and phrase semantics

A **scene** is one zynseq phrase row of scene 0:

| concept | engine mapping |
|---|---|
| scene | phrase index `0..phrase_count-1` in scene 0 |
| deck lane | sequence = deck MIDI channel `0..15`, track `0`, pattern position `0` |
| pattern | `getPattern(0, phrase, chan, 0, 0)` |

Phrase **0** is the default scene.  Existing endpoints default to phrase 0 and
their phrase-0 output is unchanged; `POST /api/seq/note`, `clear` and `length`
accept an optional `phrase` (default 0), and deck views carry the actual
`phrase`.  Scene/phrase indices are validated against the engine's phrase
count, so an invalid index answers a JSON 400.

libzynseq's `reset()` creates **8 default phrase rows** (0..7), each with track 0
(channel = sequence) and a fresh blank pattern at position 0 for channels
0..15.  `GET /api/seq/scenes` therefore lists all engine phrases (default names
`Scene 1..` when no metadata exists); scene add/duplicate are capped at 16
phrases.

#### Error mapping

All sequencer routes answer JSON: errors are `{"ok":false,"error":"..."}`:

| status | meaning |
|---|---|
| 400 | request validation (bad body/field/index/name/range, invalid phrase/chan) |
| 502 | bridge/engine RPC error |
| 503 | bridge unavailable (`zynthian-bridge` down or socket missing) |
| 500 | local scene-metadata file could not be persisted (not an engine error) |

New scene/timing/undo POST bodies are parsed from JSON strings so malformed
JSON answers the JSON 400 shape above.  Existing routes keep their extractors
and field names.  Scene metadata file work is synchronous (no state lock is
held across an engine call); global-pattern operations are sent as ordered
batches over one bridge connection so `selectPattern` and the following
mutation cannot interleave with another webui handler.

### Views

#### `SeqStateView` (`/api/seq/state`, `/api/seq/scene/{index}`, note/clear/length replies)

```json
{
  "ok": true,
  "scene": 0,
  "phrase": 0,
  "tempo": 120.0,
  "bpb": 4,
  "beat": 1,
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
      "clocks_per_step": 480,
      "play_state": 0,
      "play_step": 0,
      "notes": [{"step": 0, "note": 60, "velocity": 100, "duration": 1.0}]
    }
  ]
}
```

`playing`/`step`/deck `play_state`/`play_step` are for the requested phrase's
live deck sequences; `playing_sequences` is the engine-global count.

#### `SeqPlayheadView` (`/api/seq/playhead`)

```json
{
  "ok": true,
  "beat": 1,
  "playing": false,
  "playing_sequences": 0,
  "step": 0,
  "decks": [{"chan": 0, "play_state": 0, "play_step": 0}]
}
```

#### `SeqSceneView` (`/api/seq/scenes`)

```json
{"index": 0, "name": "Scene 1", "playing": false}
```

`playing` is true when any live deck sequence in that phrase is not `STOPPED`.

#### Timing object (`/api/seq/timing`)

```json
{
  "ok": true,
  "metronomeMode": 0,
  "metronomeVolume": 1.0,
  "swingAmount": 0.0,
  "swingDiv": 1,
  "quantize": 0
}
```

#### Existing endpoints (phrase-aware where noted)

| route | body / query | reply |
|---|---|---|
| `GET /api/seq/state` | — | `SeqStateView` for phrase 0 |
| `GET /api/seq/playhead` | optional query `phrase=<u8>` (default 0) | `SeqPlayheadView` for that phrase; invalid `phrase` → 400 |
| `POST /api/seq/tempo` | `{"bpm": 10..<500}` | `SeqStateView` (phrase 0) |
| `POST /api/seq/transport` | `{"action":"start"\|"stop"\|"toggle"}` | `SeqStateView` (phrase 0) |
| `POST /api/seq/note` | `{"chan":0..15,"step":u32,"note":0..127,"velocity"?:0..127,"duration"?:(0,1024],"remove"?:bool,"phrase"?:u8}` | `SeqStateView` for `phrase` (default 0) |
| `POST /api/seq/clear` | `{"chan"?:u8,"phrase"?:u8}` | `SeqStateView` for `phrase` (default 0) |
| `POST /api/seq/length` | `{"chan":u8,"steps":1..4096,"phrase"?:u8}` | `SeqStateView` for `phrase` (default 0) |
| `GET /api/seq/scenes` | — | `{"ok":true,"scenes":[SeqSceneView...],"active":u8}` |
| `GET /api/seq/scene/{index}` | path `index: u8` | `SeqStateView` for `phrase=index`; invalid index → 400 |
| `POST /api/seq/scene/add` | `{"name"?:string}` | `{"ok":true,"scenes":[...],"scene":<new index>}` |
| `POST /api/seq/scene/duplicate` | `{"index":u8,"name"?:string}` | `{"ok":true,"scenes":[...],"scene":<new index>}` |
| `POST /api/seq/scene/remove` | `{"index":u8}` | `{"ok":true,"scenes":[...]}` |
| `POST /api/seq/scene/rename` | `{"index":u8,"name":string}` | `{"ok":true,"scenes":[...]}` |
| `POST /api/seq/scene/play` | `{"index":u8}` | `SeqStateView` for `index` |
| `POST /api/seq/scene/stop` | — | `{"ok":true,"view":SeqStateView}` for the active/last-launched phrase |
| `POST /api/seq/undo` | `{"phrase":u8,"chan":u8}` | `{"ok":true,"changed":bool,"view":SeqStateView}` for `phrase` |
| `POST /api/seq/redo` | `{"phrase":u8,"chan":u8}` | `{"ok":true,"changed":bool,"view":SeqStateView}` for `phrase` |
| `GET /api/seq/timing` | — | timing object (engine getter values) |
| `POST /api/seq/timing` | any subset of the timing fields | full timing object read back from the engine |

Mutation replies are computed after the change (fresh engine state).

### Endpoint details and decisions

#### `GET /api/seq/playhead?phrase=N`

**Chosen route:** query parameter `phrase` on the existing `/api/seq/playhead`
(default 0; the no-query route is unchanged and takes the cheap scalar-only
path without `getState()`).  For `phrase > 0` existence is probed cheaply via
`getTracksInSequence(0, phrase, first deck channel)`; a nonexistent phrase
answers 400.  The UI can poll `GET /api/seq/playhead?phrase=<selected>` while
playing.

#### `POST /api/seq/scene/add {"name"?:string}`

* Appends at `newIndex = current phrase count` via `insertPhrase(0, newIndex)`
  (verified: `insertPhrase` appends when `phrase == count`).
* Ensures each live deck channel's sequence in the new phrase has track 0
  (channel = chan) and a blank pattern attached at position 0; libzynseq's
  `insertPhrase` already creates them for channels 0..15, and
  `ensure_pattern` repairs/adds any missing track/pattern.
* Name: trimmed; 1..64 Unicode scalar values; a provided blank/overlong name is
  a 400.  Absent name defaults to `Scene {newIndex + 1}`.
* Max 16 phrase rows; add at 16 → 400.
* Reply: scenes list plus `"scene": newIndex`.

#### `POST /api/seq/scene/duplicate {"index":u8,"name"?:string}`

* Max 16 phrases → 400; invalid source → 400.
* **Engine placement finding:** libzynseq's `duplicatePhrase(0, source)`
  inserts the copy **at the source index** (`source`) and shifts the original
  source and all later rows down by one; it copies track 0 position 0 for
  channels 0..15 (all event fields preserved, undo history reset) and allocates
  fresh pattern ids.
* The implementation captures the source phrase's per-deck pattern ids/events
  from `getState()` before the call, calls `duplicatePhrase(0, source)`, then
  re-reads `getState()` and identifies the new row by the pattern ids that did
  not exist before (so an engine that appends after the source would still be
  located correctly).  It verifies every live deck channel's copied pattern
  events against the captured source events and repairs a missing/mismatched
  slot with `copyPattern(sourcePattern, destPattern)` (plus `ensurePattern` if
  no pattern is attached).
* Metadata inserts the new name at the detected `newIndex` (shifting later
  names down) and shifts the stored `active` index when it pointed at or after
  `newIndex`, keeping names/active aligned with the rows' contents.
* Default name when omitted: `"{sourceName} copy"` (truncated to 64 characters
  on a char boundary; source name taken from metadata/defaults).
* Reply: scenes list plus `"scene": newIndex` (the index where the copy row
  landed).

#### `POST /api/seq/scene/remove {"index":u8}`

* Index 0 is rejected with 400 (default scene cannot be removed); invalid index
  → 400.
* Stops any playing deck sequences in the phrase first, then calls
  `removePhrase(0, index)`.  **Engine finding:** `removePhrase` calls the
  engine's blunt global `stop()` internally (it stops all playback, not only
  the removed phrase).  Later rows shift up by one.
* Metadata removes the name at `index`; `active` becomes 0 if it pointed at the
  removed row, or decrements if it was after it.
* Reply: `{"ok":true,"scenes":[...]}`.

#### `POST /api/seq/scene/rename {"index":u8,"name":string}`

Validates index and name (trimmed, 1..64 chars, required string; invalid → 400),
stores the name in metadata (native engine phrase names are left untouched:
names are web-UI product metadata) and returns `{"ok":true,"scenes":[...]}`.

#### `POST /api/seq/scene/play {"index":u8}`

* Stops/resets playing deck sequences across all known phrases for live deck
  channels, sets every live deck sequence in `index` to `PLAYING` at position 0
  (`setSequencePlayPosition(...,0)` then `setPlayState(...,PLAYING)`), and calls
  `transportStart(TRANSPORT_CLIENT_WEBUI)` (client id 4).
* Persists `active = index` in metadata.
* Returns the `SeqStateView` for `index` (same shape as
  `/api/seq/scene/{index}`).

#### `POST /api/seq/scene/stop`

Stops all playing deck sequences across all known phrases for live deck
channels and calls `transportStop(TRANSPORT_CLIENT_WEBUI)`.  Returns
`{"ok":true,"view":SeqStateView}` for the active (last-launched) phrase, whose
`playing` is false.

#### `POST /api/seq/undo` / `POST /api/seq/redo` `{"phrase":u8,"chan":u8}`

* Both fields are required; `chan` must be 0..15 and `phrase` must exist
  (400 otherwise).
* Ensures the target deck pattern exists (`ensurePattern`), then sends
  `selectPattern(pattern)` immediately followed by `undoPattern` / `redoPattern`
  in one ordered bridge connection under the local RPC lock.
* **Engine finding:** libzynseq's undo history is per pattern and edits
  (`addNote`/`removeNote`/`clearPattern`) do **not** snapshot automatically.
  The web API therefore calls `savePatternSnapshot()` immediately after every
  `note` add/remove and `clear` mutation (same selected pattern, same ordered
  batch); `/api/seq/undo` and `/redo` themselves only move the snapshot
  position.  `length` resets the pattern's undo history
  (`resetPatternSnapshots`) after changing beats, matching the native pattern
  editor.
* Returns `{"ok":true,"changed":<bool from engine>,"view":SeqStateView}` for
  `phrase`.

#### `GET /api/seq/timing` / `POST /api/seq/timing`

**Engine finding:** metronome mode/volume are engine-global, but swing
amount/div and quantize are stored **per pattern** and read/write only the
currently selected pattern (`g_pPattern`).  To make the API coherent:

* GET selects a deterministic canonical pattern — the first live deck pattern
  in the active phrase, falling back to phrase 0, then the lowest attached
  pattern id, then pattern 0 — and reads all five getters in one ordered batch.
* POST validates all fields first, then calls the setters (metronome setters
  once; swing/quantize setters fanned out to every live deck pattern in every
  known phrase) and finishes by selecting the canonical pattern and reading all
  five getters back; the reply contains the actual engine getter values.

Validation ranges (reject invalid → 400; integer fields must be JSON integers,
numbers must be finite):

| field | type | range |
|---|---|---|
| `metronomeMode` | u8 | `0..=5` (`METRO_MODE_LAST - 1`: OFF, TRANSPORT, ON, INTRO, NO_PEEP, SILENT; engine ignores ≥6) |
| `metronomeVolume` | f32 | `0..=1` (engine clamps; API rejects out of range) |
| `swingAmount` | f32 | `0..=1` (engine has no setter clamp; per-pattern value) |
| `swingDiv` | u32 | `1..=stepsPerBeat` of the canonical pattern (observed default `4`; pattern editor configurable 1..stepsPerBeat) |
| `quantize` | u8 | `0..=16` (0 = disabled, 1 = step boundary, N > 1 = 1/N-step grid; native UI offers 0,1,2,3,4,6,8; engine playback accepts any positive divisor) |

Unknown JSON keys are ignored; an empty body or `{}` reads back current
values.

#### Scene metadata file

`/zynthian/zynthian-my-data/webui-seq.json` (env override `WEBUI_SEQ_FILE` for
tests; path read at request time):

```json
{"names": ["Scene 1", "Verse"], "active": 1}
```

* `names` is indexed by phrase index; missing/short entries resolve to
  `Scene {index + 1}`, extra stored entries beyond the engine phrase count are
  ignored.  Stored names are trimmed to 64 characters on read.
* `active` is the last launched/selected phrase index, clamped to the phrase
  count (default 0 when missing/invalid).
* Writes are atomic (`<name>.tmp` + rename) and keep the previous valid
  document as `<name>.bak`; a corrupt main file falls back to `.bak`, then to
  defaults.  A corrupt file never clobbers a good `.bak`.
* Native zynseq remains the source of truth for phrase/pattern existence and
  contents; the metadata file stores product names/active index only.  Native
  phrase names (`getState().scenes[0].phrases[i].name`) are not modified.

#### Engine notes (verified against box libzynseq)

* `reset()` creates 8 default phrases; pattern ids 1..128 for phrases 0..7
  (pattern 0 is a dummy); `insertPhrase` allocates 16 new patterns per call.
* `duplicatePhrase` allocates 16 orphan patterns from its internal
  `insertPhrase` plus 16 copied patterns; orphaned patterns stay in the engine
  map (omitted from `getState()` when empty) and are not deleted by
  `removePhrase`.
* `getState().patns` contains only patterns with events (empty patterns still
  appear in `tracks[].patns` mapping under their phrase/sequence).
* `setSequenceName(0, phrase, 32, name)` can set the native phrase name if
  native naming is ever wanted; the web API keeps names metadata-only.

## Setlist

Persistent performance setlist of snapshots and ZS3 states stored on the box at
`/zynthian/zynthian-my-data/webui-setlist.json` (max 128 items; missing/corrupt file
degrades to an empty list; writes are atomic `.tmp`+rename with a `.bak` copy). The
browser is not the source of truth. Item shape:

```json
{
  "items": [
    { "id": "sl-1", "kind": "snapshot", "snapshot": "song.zss", "title": "song" },
    { "id": "sl-2", "kind": "zs3", "snapshot": "song.zss", "zs3Id": "zs3-1", "title": "Verse" }
  ],
  "activeId": null
}
```

Every reply is `{"ok": true, ...}` with the full view `{items, activeId, available}`
where `available` is the best-effort snapshot/ZS3 catalogue `{snapshots, current, zs3}`
(empty if the driver is unreachable). Loading reuses the snapshot/ZS3 ctrldev path and
timeouts.

| Route | Body | Extra reply fields |
|---|---|---|
| `GET /api/setlist` | — | view |
| `POST /api/setlist/add` | `{"kind":"snapshot","snapshot":"song.zss"}` or `{"kind":"zs3","zs3Id":"zs3-1"}` | `item` |
| `POST /api/setlist/remove` | `{"id":"sl-1"}` | `item` |
| `POST /api/setlist/move` | `{"id":"sl-1","delta":-1}` (`delta` ±1) | `item` |
| `POST /api/setlist/load` | `{"id":"sl-1"}` | `item`, `changed:true`, `snapshot` |
| `POST /api/setlist/next` / `prev` | — | `item`, `changed`, optional `snapshot` |

Errors: `400` validation/unknown snapshot, `404` unknown item, `502` ctrldev failure,
`504` driver timeout, `500` local persistence failure.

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
`notes`, `roll`, `setlist`), mixer function, armed deck/channel, scale/root/octave, pad
page, playhead, setlist page/active item/items, and the 64+8+8 LED palette values. This is
the source of truth for the browser pads view.

**Setlist mode:** hold the top-row **Session** button (`t=4`) for at least 500 ms and
release (the action endpoint mirrors it with `{"action":"set","padMode":"setlist"}`). The
8×8 grid maps slots `page*64 + i` (pages 0 and 1); top ▲/▼ change `setlistPage`, ◄/► run
setlist previous/next, and the right-column mixer buttons are ignored while in setlist
mode. A pad release recalls that item through the shared setlist loader.

### `POST /api/lp/action`

Mirrors hardware actions on the state machine; returns the updated view.

| Action | Body |
|---|---|
| top row button | `{"action":"top","t": 4}` (`4=Session`, `5=Note`, `6=Custom`, `7=Capture`; `0..3` navigation) |
| right column button | `{"action":"right","q": 7}` (`0=Record Arm` … `7=Volume` in bottom-to-top order) |
| pad press/release | `{"action":"pad","i": 0, "on": true, "vel": 100}` (`i` = `row*8+col`, 0 = bottom-left) |
| settings | `{"action":"set","padMode":"stepper","mixFn":"none","armedChan":0,"root":0,"scale":"major","octave":3,"padPage":0,"rollBase":48,"setlistPage":0}` |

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

| Endpoint family | 400 | 404 | 500 | 502 | 503 | 504 |
|---|---|---|---|---|---|---|
| `/api/seq/*` | validation error | — | scene metadata file failure | bridge/engine RPC error | bridge unavailable | — |
| `/api/setlist/*` | validation/unknown snapshot | unknown item | local persistence failure | ctrldev failure | — | driver timeout |
| `/api/snapshots/*`, `/api/zs3/*` | validation/unknown/overwrite | — | — | ctrldev failure | — | driver timeout |
| `/api/cmd` | never rejects malformed JSON gracefully | — | — | — | returns `sent:false` if bridge unavailable | — |
| `/api/health`, `/api/panic` | — | — | — | — | — | — |

`GET /api/health` always answers HTTP 200 with per-check levels; a failed probe is a
`fail`/`warn` check, not an HTTP error.

Malformed JSON request bodies are rejected by the router with HTTP 400/422 depending on
the extractor; clients should always send `Content-Type: application/json`.
