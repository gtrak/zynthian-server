# zynthian-bridge RPC protocol

`zynthian-bridge` is the only process that links Zynthian's `libzynseq.so`.  It
owns the `zynseq` JACK client and serves the sequencer's C API over a Unix
socket.  The native-UI Python shim (issue 03) and the MIT web client (issue 04)
both speak this protocol; neither links GPL code.

## Transport

| | |
|---|---|
| socket | `/run/zynthian-bridge/seq.sock` (override: `ZYNTHIAN_BRIDGE_SOCK`) |
| directory | `/run/zynthian-bridge`, mode `0755` (`RuntimeDirectory=` of the unit) |
| socket mode | `0660`, owner `root` (the unit runs as root; clients are root too) |
| connections | any number, concurrently (native UI shim, web client, tests) |

One request is answered per connection in order; different connections are
served concurrently.  Every call into libzynseq is serialised by one global
mutex inside the daemon (libzynseq is C++ with global state -- Python's GIL used
to be that lock), so two clients can never corrupt the engine.

## Framing

```
frame    := uint32_be length | UTF-8 JSON payload      (length excludes itself)
request  := {"id": <number|string>, "fn": "<name>", "args": [...], "blobs": ["<base64>", ...]}
response := {"id": <same>, "ok": true,  "result": <scalar|array|null>, "blobs": ["<base64>", ...]}
          | {"id": <same>, "ok": false, "err": "<message>"}
```

* `id` is echoed back verbatim (integer or string; omitted -> `null`).
* `args` and `blobs` are optional in a request (`ping` needs neither).
* `result` is always present when `ok` is true: `null` for `void` functions,
  the number/bool/array otherwise.
* `blobs` is omitted when empty; on success it carries the function's output
  buffers, in the order documented below.
* A frame payload is limited to 16 MiB; anything larger closes the connection.
* Base64: standard alphabet (`A-Z a-z 0-9 + /`), padded with `=`.  Decoding is
  tolerant of missing padding.
* JSON numbers/bools are used for C scalars.  A number with a zero fractional
  part is accepted where C wants an integer; anything else is an error rather
  than a silent truncation.  Out-of-range integers (`u8` > 255, ...) are
  rejected with `ok:false`.
* After a successful `subscribe` request, that connection switches to push
  mode: the server sends unsolicited frames (same 4-byte length prefix) with no
  request id:

```json
{"event":"change","rev":17}
{"event":"playhead","rev":17}
```

`change` is emitted (coalesced over a short window) after any mutating RPC and
after the 10 ms state-change pump drains engine play-state words. `playhead` is
emitted at ~8 Hz while the transport is running and at least one subscriber is
connected. A newly subscribed connection immediately receives a `change` frame
with `initial:true` so it can resync. The server ignores additional requests on
a subscribed connection and stops sending when the client closes.

## Argument mapping

The C signature decides where an argument travels:

* **scalar** (`uint8_t`, `uint16_t`, `uint32_t`, `int8_t`, `int16_t`, `int32_t`,
  `float`, `double`, `bool`) -> the next entry of `args`, in parameter order.
* **blob** (`const char*`, `uint32_t*`, `StepEvent*`) -> the next entry of
  `blobs`, in parameter order.

`args` and `blobs` are consumed independently: `setSequenceName(scene, phrase,
sequence, name)` therefore sends `args: [scene, phrase, sequence]` and
`blobs: [base64(name)]`.  A `const char*` blob is passed to C as-is with a NUL
appended, so non-ASCII UTF-8 (state JSON with the Greek channel names, sequence
names) survives; an interior NUL byte is rejected.

`StepEvent` blobs are exactly **30 bytes**, `#pragma pack(1)`, little-endian:

| offset | C field | type |
|---|---|---|
| 0 | `m_nPosition` | `uint32_t` |
| 4 | `m_fOffset` | `float` |
| 8 | `m_fDuration` | `float` |
| 12 | `m_nCommand` | `uint8_t` |
| 13 | `m_nValue1start` | `uint8_t` |
| 14 | `m_nValue2start` | `uint8_t` |
| 15 | `m_nValue1end` | `uint8_t` |
| 16 | `m_nValue2end` | `uint8_t` |
| 17 | `m_nStutterSpeed` | `uint8_t` |
| 18 | `m_nStutterVelfx` | `uint8_t` |
| 19 | `m_nStutterRamp` | `uint8_t` |
| 20 | `m_nPlayFreq` | `uint8_t` |
| 21 | `m_nStutterFreq` | `uint8_t` |
| 22 | `m_fPlayChance` | `float` |
| 26 | `m_fStutterChance` | `float` |

That is the same layout as `event_data` in `zynseq.py` (`_pack_ = 1`, same
field order).  The Rust binding pins size and offsets in a unit test.

`uint32_t*` blobs (event key lists) are arrays of little-endian `u32`; the count
is a separate scalar argument (`n` for `changeDuration*`/`changeVelocity*`, the
result for `getPatternSelectionKeys`).

## Functions

`ping` -> `result: "pong"`.  Health check for ops and tests.

`subscribe` -> `result: true`, then this connection receives push frames (see
*Framing* above).  Connections are independent: one subscribed client never
consumes another client's state-change queue or push stream.

The remaining functions mirror `libzynseq`'s C API one to one (names are the C
names).  The set is the complete surface the native UI reaches through
`libseq.<name>`: 175 exported functions derived mechanically from every
`.libseq.<name>` access (and the `_libseq` ctrldev alias) under
`/zynthian/zynthian-ui/` -- the 89 `zynlibs/zynseq/zynseq.py` reaches
(including the four `setSequence*` setters `set_sequence_param()` resolves
dynamically), 84 direct `zyngui/` / `zyngine/` calls, and `selectPattern` /
`copyPatternBuffer` (both called by `zyngui`).  The 20 names the UI references
that `libzynseq.so` does not export answer a domain error (see *Referenced but
not exported* below).

> **Why `selectPattern` and `copyPatternBuffer` matter.**  Every pattern
> function in the set (`addNote`, `getEventDataAt`, `getNoteData`,
> `setNoteData`, `addControl`, `changeDuration*`, ...) works on the C global
> `g_pPattern`, and `selectPattern()` is its only setter.  `reset()` and
> `setState()` delete every `Pattern` object and leave `g_pPattern` dangling,
> so those calls crash (SIGSEGV) until a pattern is selected again.  **The
> daemon therefore calls `selectPattern(0)` itself** after `reset` and
> `setState`; a client may still call `selectPattern` to choose another pattern.
> `getBufferEventDataAt` (called by the native pattern editor) reads
> `g_pPatternBuffer`, which only `copyPatternBuffer` allocates -- `zynseq.cpp`
> dereferences it without a NULL check, so the daemon guards those calls (see
> *Pattern buffer guard* below).  Both have the same scalar mapping as every
> other function: `selectPattern` takes `args: [pattern]` and returns `null`;
> `copyPatternBuffer` takes `args: [pattern, step1, step2, note1, note2, cut]`
> and returns the `u32` count of copied events.

`addTrackToSequence` and `playNote` accept their C-defaulted trailing argument
omitted (`track` defaults to `-1` / `u32::MAX`, `duration` to 0) and
`getNoteData` accepts both the 3- and 4-argument call; every other parameter
listed below must be sent on the wire, as the Python wrapper does.

### Scalar functions

`args` in order, `result` type.  No blobs in or out.

| fn | args | result |
|---|---|---|
| `addControl` | `u32 step, u8 control, u8 valueStart, u8 valueEnd, f32 duration, f32 offset` | `bool` |
| `addNote` | `u32 step, u8 note, u8 velocity, f32 duration, f32 offset` | `bool` |
| `addPattern` | `u8 scene, u8 phrase, u8 sequence, u32 track, u32 position, u32 pattern, bool force` | `bool` |
| `addProgramChange` | `u32 step, u8 program` | `bool` |
| `addTempoEvent` | `u8 scene, u8 phrase, u8 sequence, f32 tempo, u16 bar, u16 tick` | `null` |
| `addTrackToSequence` | `u8 scene, u8 phrase, u8 sequence, u32 track` | `u32` (`track` is optional, defaults to `u32::MAX` / C `-1`) |
| `changeDurationAll` | `f32 value` | `null` |
| `changeVelocityAll` | `i32 value` | `null` (C is `int`, not `float`) |
| `clearControl` | `u8 control` | `null` |
| `clearNotes` | — | `null` |
| `clearPattern` | `u32 pattern` | `null` |
| `clearSequence` | `u8 scene, u8 phrase, u8 sequence` | `null` |
| `copyPattern` | `u32 source, u32 destination` | `null` |
| `copyPatternBuffer` | `u32 pattern, u32 step1, u32 step2, u8 note1, u8 note2, bool cut` | `u32` (C defaults: `step1=0, step2=0xFFFFFFFF, note1=0, note2=127, cut=false`) |
| `createPattern` | — | `u32` |
| `duplicatePhrase` | `u8 scene, u8 phrase` | `null` |
| `enableChannel` | `u8 channel, bool enable` | `null` |
| `enableMidiRecord` | `bool enable` | `null` |
| `getBeat` | — | `u32` |
| `getBeatsInPattern` | `u32 pattern` | `u32` |
| `getBpb` | — | `u8` |
| `getChannel` | `u8 scene, u8 phrase, u8 sequence, u32 track` | `u8` |
| `getClocksPerStep` | `u32 pattern` | `u32` |
| `getControlDuration` | `u32 step, u8 control` | `f32` |
| `getControlOffset` | `u32 step, u8 control` | `f32` |
| `getControlValue` | `u32 step, u8 control` | `u8` |
| `getControlValueEnd` | `u32 step, u8 control` | `u8` |
| `getExtClockPPQN` | — | `u8` |
| `getHumanTime` | — | `f32` |
| `getHumanVelo` | — | `f32` |
| `getInputRest` | — | `u8` |
| `getInterpolateCC` | `u8 ccnum` | `bool` |
| `getLastStep` | — | `u32` |
| `getMetronomeMode` | — | `u8` |
| `getMetronomeVolume` | — | `f32` |
| `getNoteDuration` | `u32 step, u8 note` | `f32` |
| `getNoteIndex` | `u32 step, u8 note` | `i32` |
| `getNoteOffset` | `u32 step, u8 note` | `f32` |
| `getNotePlayChance` | `u32 step, u8 note` | `f32` |
| `getNoteStart` | `u32 step, u8 note` | `i32` |
| `getNoteStutterChance` | `u32 step, u8 note` | `f32` |
| `getNoteStutterSpeed` | `u32 step, u8 note` | `u8` |
| `getNoteStutterVelfx` | `u32 step, u8 note` | `u8` |
| `getNoteVelocity` | `u32 step, u8 note` | `u8` |
| `getPPQN` | — | `u32` (1920) |
| `getPattern` | `u8 scene, u8 phrase, u8 sequence, u32 track, u32 position` | `u32` |
| `getPatternAt` | `u8 scene, u8 phrase, u8 sequence, u32 track, u32 position` | `u32` |
| `getPatternIndex` | — | `u32` |
| `getPatternLength` | `u32 pattern` | `u32` |
| `getPatternPlayhead` | — | `u32` |
| `getPatternZoom` | — | `i16` |
| `getPatternsInTrack` | `u8 scene, u8 phrase, u8 sequence, u32 track` | `u32` |
| `getPlayChance` | — | `f32` |
| `getPlayState` | `u8 scene, u8 phrase, u8 sequence` | `u8` |
| `getPlayingSequences` | — | `usize` |
| `getProgramChange` | `u32 step` | `u8` |
| `getQuantizeNotes` | — | `u8` |
| `getRefNote` | — | `u8` |
| `getScale` | — | `u32` |
| `getSequenceBpb` | `u8 scene, u8 phrase, u8 sequence` | `u8` |
| `getSequenceFollowAction` | `u8 scene, u8 phrase, u8 sequence` | `u8` |
| `getSequenceFollowParam` | `u8 scene, u8 phrase, u8 sequence` | `i16` |
| `getSequenceFollowRepeat` | `u8 scene, u8 phrase, u8 sequence` | `u8` |
| `getSequenceLength` | `u8 scene, u8 phrase, u8 sequence` | `u32` |
| `getSequencePlayFlags` | `u8 scene, u8 phrase, u8 sequence` | `u32` |
| `getSequencePlayPosition` | `u8 scene, u8 phrase, u8 sequence` | `u32` |
| `getSequenceState` | `u8 scene, u8 phrase, u8 sequence` | `u32` |
| `getSequenceTempo` | `u8 scene, u8 phrase, u8 sequence` | `f32` |
| `getSteps` | — | `u32` |
| `getStepsPerBeat` | — | `u32` |
| `getSwingAmount` | — | `f32` |
| `getSwingDiv` | — | `u32` |
| `getTempo` | — | `f64` |
| `getTempoAt` | `u8 scene, u8 phrase, u8 sequence, u16 bar, u16 tick` | `f32` |
| `getTonic` | — | `u8` |
| `getTracksInSequence` | `u8 scene, u8 phrase, u8 sequence` | `u32` |
| `insertPhrase` | `u8 scene, u8 phrase` | `null` |
| `isEmpty` | `u8 scene, u8 phrase, u8 sequence` | `bool` |
| `isMidiRecord` | — | `bool` |
| `isMuted` | `u8 scene, u8 phrase, u8 sequence, u32 track` | `bool` |
| `isPatternEmpty` | `u32 pattern` | `bool` |
| `isPatternModified` | — | `bool` |
| `nudgePhrase` | `u8 scene, u8 phrase, bool forward` | `null` |
| `pastePatternBuffer` | `u32 pattern, i32 dstep, f32 doffset, i8 dnote, bool truncate` | `null` |
| `playNote` | `u8 note, u8 velocity, u8 channel, u32 duration` | `null` (`duration` is optional, defaults to 0) |
| `print_mimalloc_stats` | — | `null` |
| `redoPattern` | — | `bool` |
| `redoPatternAll` | — | `bool` |
| `removeControl` | `u32 step, u8 control` | `null` |
| `removeNote` | `u32 step, u8 note` | `null` |
| `removePattern` | `u8 scene, u8 phrase, u8 sequence, u32 track, u32 position` | `null` |
| `removePhrase` | `u8 scene, u8 phrase` | `null` |
| `removeProgramChange` | `u32 step` | `null` |
| `removeTrackFromSequence` | `u8 scene, u8 phrase, u8 sequence, u32 track` | `null` |
| `reset` | — | `null` (then re-selects pattern 0, see above) |
| `resetPatternSnapshots` | — | `null` |
| `savePatternSnapshot` | — | `null` |
| `selectPattern` | `u32 pattern` | `null` |
| `selectSequence` | `u8 scene, u8 phrase, u8 sequence` | `bool` |
| `sendMidiCommand` | `u8 status, u8 value1, u8 value2` | `null` |
| `setBeatsInPattern` | `u32 pattern, u32 beats` | `null` |
| `setBpb` | `u8 beats` | `null` |
| `setChannel` | `u8 scene, u8 phrase, u8 sequence, u32 track, u8 channel` | `null` |
| `setControlOffset` | `u32 step, u8 control, f32 offset` | `null` |
| `setControlValue` | `u32 step, u8 control, u8 valueStart, u8 valueEnd` | `null` |
| `setExtClockPPQN` | `u8 ppqn` | `null` |
| `setHumanTime` | `f32 amount` | `null` |
| `setHumanVelo` | `f32 amount` | `null` |
| `setInputRest` | `u8 note` | `null` |
| `setInterpolateCC` | `u8 ccnum, bool flag` | `null` |
| `setMetronomeMode` | `u8 mode` | `null` |
| `setMetronomeVolume` | `f32 level` | `null` |
| `setNoteOffset` | `u32 step, u8 note, f32 offset` | `null` |
| `setNotePlayChance` | `u32 step, u8 note, f32 chance` | `null` |
| `setNotePlayFreq` | `u32 step, u8 note, u8 freq` | `null` |
| `setNoteStutterChance` | `u32 step, u8 note, f32 chance` | `null` |
| `setNoteStutterFreq` | `u32 step, u8 note, u8 freq` | `null` |
| `setNoteStutterRamp` | `u32 step, u8 note, u8 ramp` | `null` |
| `setNoteStutterSpeed` | `u32 step, u8 note, u8 speed` | `null` |
| `setNoteStutterVelfx` | `u32 step, u8 note, u8 velfx` | `null` |
| `setNoteVelocity` | `u32 step, u8 note, u8 velocity` | `null` |
| `setPatternZoom` | `i16 zoom` | `null` |
| `setPhraseBPB` | `u8 scene, u8 phrase, u8 bpb` | `null` |
| `setPlayChance` | `f32 chance` | `null` |
| `setPlayState` | `u8 scene, u8 phrase, u8 sequence, u8 state` | `null` |
| `setQuantizeNotes` | `u8 qn` | `null` |
| `setRefNote` | `u8 note` | `null` |
| `setScale` | `u32 scale` | `null` |
| `setScene` | `u8 scene` | `bool` |
| `setSequenceBpb` | `u8 scene, u8 phrase, u8 sequence, u8 bpb` | `null` |
| `setSequenceFollowAction` | `u8 scene, u8 phrase, u8 sequence, u8 action` | `null` |
| `setSequenceFollowParam` | `u8 scene, u8 phrase, u8 sequence, i16 param` | `null` |
| `setSequenceFollowRepeat` | `u8 scene, u8 phrase, u8 sequence, u8 repeat` | `null` |
| `setSequenceGroup` | `u8 scene, u8 phrase, u8 sequence, u8 group` | `null` |
| `setSequenceLength` | `u8 scene, u8 phrase, u8 sequence, u32 length` | `null` |
| `setSequenceMode` | `u8 scene, u8 phrase, u8 sequence, u8 mode` | `null` |
| `setSequencePlayFlags` | `u8 scene, u8 phrase, u8 sequence, u32 flags` | `null` |
| `setSequencePlayPosition` | `u8 scene, u8 phrase, u8 sequence, u32 clock` | `null` |
| `setSequenceRepeat` | `u8 scene, u8 phrase, u8 sequence, u8 repeat` | `null` |
| `setSequenceTempo` | `u8 scene, u8 phrase, u8 sequence, f32 tempo` | `null` |
| `setStepsPerBeat` | `u32 steps` | `null` |
| `setSwingAmount` | `f32 amount` | `null` |
| `setSwingDiv` | `u32 div` | `null` |
| `setTempo` | `f64 tempo` | `null` |
| `setTonic` | `u8 tonic` | `null` |
| `stop` | — | `null` |
| `tapTempo` | — | `null` |
| `toggleMute` | `u8 scene, u8 phrase, u8 sequence, u32 track` | `null` |
| `togglePlayState` | `u8 scene, u8 phrase, u8 sequence` | `null` |
| `transportStart` | `u8 id` | `null` |
| `transportStop` | `u8 id` | `null` |
| `transportToggle` | `u8 id` | `null` |
| `transpose` | `i8 value` | `null` |
| `undoPattern` | — | `bool` |
| `undoPatternAll` | — | `bool` |
| `updateJackPosition` | — | `null` |
| `updateSequenceInfo` | — | `null` |

### Functions with strings, buffers or server-side state

| fn | args | blobs in | result | blobs out |
|---|---|---|---|---|
| `init` | — | ignored | `0` | — |
| `freeState` | — | — | `null` | — |
| `getState` | — | — | byte length | `[state JSON]` |
| `setState` | — | `char* state` | `bool` (re-selects pattern 0, see above) | — |
| `setPattern` | `u32 id` | `char* patn_state` | `null` | — |
| `convertPattern` | — | `char* filename` | byte length or `-1` | `[pattern JSON]` |
| `convertToJson` | — | `char* filename` | byte length or `-1` | `[sequence JSON]` |
| `getSequenceName` | `u8 scene, u8 phrase, u8 sequence` | — | byte length | `[name UTF-8]` |
| `getStateChange` | `u32 max` | — | array of `u32` | — |
| `getProgress` | — | — | array of 33 `f32` | — |
| `getEventDataAt` | `u32 index` | optional `StepEvent*` | `i32` index or `-1` | `[StepEvent]` |
| `getBufferEventDataAt` | `u32 index` | optional `StepEvent*` | `i32` index or `-1` (guard, see below) | `[StepEvent]` |
| `getNoteData` | `u32 step, u8 note, [bool cp_buffer=false]` | optional `StepEvent*` | `i32` index or `-1` (`cp_buffer=true` guarded, see below) | `[StepEvent]` |
| `setNoteData` | `u32 step, u8 note` | `StepEvent*` (required) | `i32` index or `-1` | `[StepEvent]` |
| `getPatternSelectionKeys` | `u32 pattern, u32 limit, [u32 step1=0, u32 step2=0xFFFFFFFF, u8 note1=0, u8 note2=127]` | — | count | `[count × u32 keys]` |
| `changeDurationList` | `f32 value, u32 n` | `u32* ev_key_list` (≥ `4n` bytes) | `null` | — |
| `changeVelocityList` | `f32 value, u32 n` | `u32* ev_key_list` (≥ `4n` bytes) | `null` | — |

### Referenced but not exported

The native UI also names 20 functions through `libseq` that `libzynseq.so`
does not export (checked with `nm -D --defined-only`); with the local library
these calls raised `AttributeError`.  The RPC answers them with `ok:false` and
a domain error instead of pretending to work:

| fn | evidence |
|---|---|
| `load` | declared in `zynseq.h`, no definition in `zynseq.cpp` |
| `enableMidiLearn` | removed upstream (it took a Python callback) |
| `getHorizontalZoom` | declared in `zynseq.h`, no exported symbol |
| `getFollowAction`, `getGroup`, `getPlayMode`, `getPlayPosition`, `getRepeat`, `getVerticalZoom`, `setVerticalZoom`, `setHorizontalZoom`, `set_timesig` | stale `zyngui`/`zyngine` calls, no declaration in `zynseq.h` |
| `getSequencesInscene`, `setStutterCount`, `setStutterDur` | stale `zyngui`/ctrldev calls, no declaration in `zynseq.h` |
| `getTimebaseEventCommand`, `getTimebaseEventData`, `getTimebaseEventTime`, `getTimebaseEvents` | stale `zyngui` call, no declaration in `zynseq.h` |
| `getTransportState` | only a C++-mangled symbol (`_Z17getTransportStatev`), not `extern "C"` |

Details:

* **`init`** is a no-op returning `0`: the daemon already called
  `init("zynseq")` at start-up and owns the JACK client.  `zynseq.py` calls
  `libseq.init(b"zynseq")` from its constructor; the shim must not let that
  reach the library.
* **`getState`** copies the C JSON string and calls `freeState()` server-side
  before answering, so the client never holds (or frees) a C pointer.  The
  client's `freeState` is a no-op returning `null`.
* **`convertPattern` / `convertToJson`** take a filename; the returned buffer is
  the library's single state buffer (`g_pState`), copied and freed server-side
  like `getState`.  `convertPattern` answers `result: -1` and no blob when the
  C function returns NULL (unreadable file), so a client can distinguish "no
  data" from "empty string".
* **`getSequenceName`** returns the UTF-8 bytes (length 0 for an unset name);
  `blobs[0]` is always present, `""` when empty.
* **`getStateChange`** returns up to `max` of *this connection's* pending state
  change words and removes them from its queue (see *Fan-out*).
* **`getProgress`** returns the engine's `float m_aGroupProgress[33]` array
  (`sequencemanager.h`: 32 group slots + index 32 for the phrase bar), as JSON
  floats.  `zynseq.py` sizes its progress list with `LAUNCHER_COLS = 33`.
* **`StepEvent` calls**: `blobs[0]` in the response is always the 30-byte struct
  as it stands after the call.  For the `get*` calls the request blob is
  optional -- the server passes a zeroed struct when the client sends none, and
  uses the client's bytes when it does (the C calls overwrite it).  For
  `setNoteData` the blob is required and the C call only reads it; it is echoed
  back unchanged so all four calls share one response shape.
* **`getNoteData`** accepts both the 3-argument (`step, note`) and 4-argument
  (`step, note, cp_buffer`) call; the 4th parameter is `bool cp_buffer=false` in
  `zynseq.h`.
* **Pattern buffer guard**: `g_pPatternBuffer` is allocated only by
  `copyPatternBuffer`.  `getBufferEventDataAt` and `getNoteData` with
  `cp_buffer=true` dereference it without a NULL check in `zynseq.cpp`, so the
  daemon tracks whether a `copyPatternBuffer` call has copied at least one
  event (`count > 0`) and answers `ok:false` with
  `"<fn>: pattern buffer is not allocated (call copyPatternBuffer first)"`
  instead of risking a SIGSEGV.  A `copyPatternBuffer` returning 0 (missing
  pattern or empty selection) does not arm the guard.  `pastePatternBuffer`
  checks the pointer itself in C and is safe.
* **`getPatternSelectionKeys`**: the server allocates the `uint32_t` output
  buffer (`limit` clamped to 65536), returns the count in `result` and the
  keys as `count × 4` little-endian bytes in `blobs[0]`.  The optional trailing
  range arguments have the C defaults.  (`libzynseq` writes `ev_keys[0]` before
  it checks `limit`, so the daemon always allocates at least one slot.)
* **`changeDurationList` / `changeVelocityList`**: `args` are `[value, n]`,
  `blobs[0]` holds at least `n` little-endian `u32` event keys; a shorter blob
  is an error.
* **`load`** and **`enableMidiLearn`** are referenced by `zynseq.py` but do not
  exist in `libzynseq.so` (`load` is declared in `zynseq.h` with no definition;
  `enableMidiLearn` is gone from both, it used to take a Python callback).  They
  answer `ok:false` with a domain error instead of pretending to work.
* Any other `fn` answers `ok:false, err: "unknown function '<name>'"`.

## Fan-out of state changes

`getStateChange()` in libzynseq is destructive: it reports the sequences whose
"changed" flag is set and clears those flags.  It has exactly one consumer --
the daemon:

* a 10 ms task drains it (into a 4096-word buffer; anything that does not fit
  stays flagged in the library for the next tick);
* the drained words are pushed into **every connected client's** bounded queue
  (1024 words; when a queue is full the oldest words are dropped and the daemon
  logs `zynseq: client state-change queue full ...`);
* `getStateChange {args:[max]}` pops up to `max` words from the caller's own
  queue.  Reading never affects another client, two clients each see a copy of
  every change that happened while they were connected, and a client that is
  not connected simply misses the changes of that period.

Words are the library's encoding: `(phrase << 24) | (lane << 16) | state`
where `lane` is 0..31 for a sequence or 32 (`PHRASE_CHANNEL`) for the phrase
launcher, and `state` carries the play state in its low byte, the play mode in
bits 8..15.

### Push subscriptions (`subscribe`)

Besides the per-connection change-word queue, clients can subscribe for
unsolicited JSON frames. Mutating RPCs (everything except `get*`/`is*`
queries, `ping`, `init`, `freeState`, `convertPattern`, `convertToJson`,
`selectPattern`, `updateJackPosition`, `print_mimalloc_stats` and `subscribe`)
mark the server dirty; the notifier coalesces a burst into one `change` frame
with a monotonically increasing `rev`. The pump also marks a change whenever
it drains non-empty state-change words. While at least one client is
subscribed and `getPlayingSequences() > 0`, the pump emits a `playhead` frame
every ~120 ms. The web client uses these events to push state/playhead updates
to browsers without polling; the native Python shim continues to use the
request/response API unchanged.

## Errors

`{"id": <id>, "ok": false, "err": "<message>"}`.  Malformed JSON or a bad
base64 blob answers with `id: null`.  The connection stays open after a domain
error; only a bad frame length or an I/O error closes it.

## Testing

* `tests/rpc_smoke.py` -- stdlib-only client, run on the box against the live
  socket: exercises every dispatched function in the tables above (175) plus
  the 20 domain-error names, including the pattern-buffer guard before
  `copyPatternBuffer` has allocated `g_pPatternBuffer`.
* `tests/parity.py` -- runs the same state-affecting sequence against an
  isolated local `libzynseq` (`init("zynseq_test")` in a child process) and
  against the daemon, and compares the results.
* Rust unit tests (`server.rs` / `ffi.rs`) cover dispatch coverage, the
  missing-function domain errors, the pattern-buffer guard, framing, the
  `StepEvent` layout, the state-change fan-out and the mutation classifier /
  coalesced push notifier.
