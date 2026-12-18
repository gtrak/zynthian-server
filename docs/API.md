# HTTP API — sequencer backend (`/api/seq/*`)

This document covers the engine-backed sequencer API served by the Rust
`zynthian-webui` process over the `zynthian-bridge` RPC socket
(`/run/zynthian-bridge/seq.sock`, libzynseq).  Other endpoints (`/api/state`,
`/api/cmd`, `/api/routes`, `/api/favorites*`, `/api/lp/*`, `/api/mpk/*`,
`/api/health`, `/api/panic`, `/api/snapshots*`, `/api/zs3/*`, `/api/setlist*`)
keep their module docs (`main.rs`, `favorites_api.rs`, `health_api.rs`,
`snapshot_api.rs`, `setlist_api.rs`); the multi-zone routing, favorites and
MPK profile endpoints are documented below.  Access control, backup/restore
and the version endpoint are documented first.

## Push channel (`/ws/events`)

The SPA receives server changes over one JSON WebSocket (`GET /ws/events`)
instead of polling `/api/state`, `/api/lp/state`, `/api/mpk/state`,
`/api/seq/*`, record or arrangement endpoints. The server sends initial
snapshots on connect and then pushes only changes:

| frame `type` | payload | trigger |
|---|---|---|
| `state` | `state`: full `/api/state` object | `/tmp/zynthian-webui/state.json` changed (inotify), JACK port graph changed, monitor listener count changed |
| `lp` | `state`: full `/api/lp/state` view | Launchpad surface view changed (hardware tap/action/engine or metadata event) |
| `mpk` | `state`: full `/api/mpk/state` view | MPK view changed (hardware tap/action/state change) |
| `seq` | `phrase`, `state`: `SeqStateView` **or** `error` | bridge mutation/state-change event; computed per watched phrase from one shared `getState()` snapshot |
| `playhead` | `phrase`, `view`: `SeqPlayheadView` | transport change and ~8 Hz while playing |
| `record` | `status`: `/api/seq/record` status object | take start/stop/cancel or captured note event |
| `arrangement` | `view`: arrangement view | arrangement save/play/stop and runner scene transitions |
| `scenes` | `{}` | scene metadata file changed (rename/add/remove/play) |

Clients send `{"type":"watch","phrase":N}` on the same socket to select which
sequence phrase row they need; the server ref-counts watched phrases and pushes
`seq`/`playhead` for each. A reconnect triggers a resync (`EventsReconnected` in
the SPA) which refetches REST resources missed while disconnected. `rev` fields
on `SeqStateView`/`SeqPlayheadView` are monotonically assigned under the bridge
RPC lock so an older push can never overwrite a newer action reply in the SPA.

The bridge itself exposes a matching `subscribe` push connection over its Unix
socket (`addons/zynthian-bridge/PROTOCOL.md`): coalesced `change` and ~8 Hz
`playhead` events. The SPA's launchpad/MPK tasks also consume the server event
bus, so they update in response to pushes instead of fixed polling timers.

## Optional access control (`WEBUI_TOKEN`)

`WEBUI_TOKEN` is opt-in.  **Unset or empty** → auth is disabled: there is no
login page and every endpoint, WebSocket and static file behaves exactly as it
does without the feature (trusted-LAN default).  **Non-empty** → the value is
used verbatim (no trimming, never logged) and every request must carry
credentials except the public allowlist.

| route | auth | reply |
|---|---|---|
| `GET /api/auth/status` | public | `{"ok":true,"enabled":bool,"authenticated":bool}` — `authenticated` is true when this request carries a live session cookie or the bearer token, and always true while auth is disabled |
| `POST /api/login` | public | body `{"token":"..."}` (JSON only, token kept verbatim). Success: `{"ok":true}` with `Set-Cookie: webui_session=<32 hex>; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`. Failure: `401 {"ok":false,"error":"invalid token"}`; malformed body: `400 {"ok":false,"error":"..."}`. The submitted token is never echoed. |
| `POST /api/logout` | protected | removes the session and answers `{"ok":true}` with `Set-Cookie: webui_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` |
| `GET /login` | public | self-contained login page (inline CSS/JS, no external assets, "Enter access token", password field, error line); an already authenticated request is `302` to `/` |
| `GET /api/version` | **protected** | `{"ok":true,"version":"<crate version>"}` |

Credentials accepted on every other request:

* `Cookie: webui_session=<id>` — an opaque server-side session created by
  `POST /api/login`.  Sessions live in memory only (a restart logs everyone
  out), have a 7-day TTL, are pruned on every lookup/login, and are capped at
  64 (the oldest is evicted first).
* `Authorization: Bearer <token>` — compared in constant time against
  `WEBUI_TOKEN` (fixed-length XOR fold, no early exit).  For API clients only;
  browsers use the cookie.

Tokens in URL query strings are **never** accepted.  Unauthenticated responses:

| unauthenticated request | response |
|---|---|
| `/api/*` (except the allowlist) | `401 {"ok":false,"error":"unauthorized"}` |
| `/ws/*` | `401` before the WebSocket upgrade — the browser handshake fails cleanly and no handler runs |
| `GET /` | `200` login page |
| other static paths | `302 /login` when `Accept` includes `text/html`, otherwise `401` (assets are never served, so `/app.js`, `/style.css`, API data, VNC and audio cannot leak) |

`GET /api/version` is protected when auth is enabled (it is reachable from
inside the app, which is already authenticated).  See
[DEPLOYMENT.md](DEPLOYMENT.md#access-control-webui_token) for the threat model
and TLS guidance.

## Backup, restore and version

Allowlisted data files under the data directory
(`/zynthian/zynthian-my-data`, override `WEBUI_DATA_DIR` for tests):

`webui-decks.json`, `webui-deck-recovery.zss`, `webui-routes.json`,
`webui-seq.json`, `webui-setlist.json`, `webui-launchpad.json`,
`webui-favorites.json`, `webui-mpk.json`.

Never exported or written: certificates, secrets, environment files, `.bak`
copies, vendor data, user snapshots under `snapshots/`, or any path outside
that list.

### `GET /api/backup`

Reads the allowlisted files that exist (missing ones are skipped; an unreadable
file or invalid JSON fails with `500 {"ok":false,"error":"..."}` naming the file)
and answers the envelope as a download:

```
Content-Type: application/json
Content-Disposition: attachment; filename="zynthian-webui-backup.json"
Cache-Control: no-store

{"format":"zynthian-webui-backup","version":1,"createdAt":<unix secs>,
 "files":{"webui-routes.json": [...], "webui-setlist.json": {...}, ...}}
```

Each `files` value is the file's own JSON: `webui-routes.json` is the flat
`RouteRule` array, `webui-decks.json` is the minimal topology document
`{"decks":[{"midi_chan":0,"title":"...","engine":"ZY"}]}` the ctrldev
driver reads/writes, `webui-deck-recovery.zss` is a real Zynthian snapshot
object, and `webui-seq.json` / `webui-setlist.json` /
`webui-launchpad.json` / `webui-favorites.json` / `webui-mpk.json` are
objects.

### `POST /api/restore`

Body `{"confirm":true,"backup":<envelope from GET /api/backup>}`.

Validation happens **before any file is touched** (all errors are
`400 {"ok":false,"error":"..."}`):

* `confirm` must be exactly `true`;
* `backup.format` must be `"zynthian-webui-backup"` and `backup.version` must be `1`;
* `backup.files` must be a non-empty object whose keys are all in the allowlist
  (unknown keys — including path traversal attempts — are rejected);
* per-file shapes: `webui-routes.json` an array of route rules,
  `webui-decks.json` an object with a `decks` array, `webui-deck-recovery.zss`
  a JSON object with `chains` and `zs3` objects, the rest JSON objects;
* at most 2 MiB of file contents in total.

Write sequence: every existing target is copied aside first
(`/root/backups/restore-<unix>/` when that directory can be created, otherwise
`<name>.pre-restore-<unix>` next to the file — earlier copies are never
overwritten), every new body is staged in a temp file in the data directory and
renamed into place, and a failed write rolls the already-replaced files back
from those copies (`500`).

Success: `{"ok":true,"restored":[...names...],"restart_required":[...names...]}`.

* `webui-routes.json` is reloaded into the live route table immediately (RT table
  republished, ctrldev unroute re-applied off the request path).
* `webui-seq.json`, `webui-setlist.json` and `webui-favorites.json` are read
  from disk per request, so they take effect at once.
* `webui-decks.json` and `webui-deck-recovery.zss` need a Zynthian UI
  restart (the driver recreates decks / loads the recovery snapshot) and
  `webui-launchpad.json` / `webui-mpk.json` need a `zynthian-webui` restart
  (the running Launchpad / MPK tasks own their in-memory settings) — all of
  them are listed in `restart_required`.

When `WEBUI_DATA_DIR` is overridden in tests, `WEBUI_ROUTES_FILE` must point at
the same routes file for the live reload to see the restored rules.

### `GET /api/version`

`{"ok":true,"version":"<CARGO_PKG_VERSION>"}` — protected when `WEBUI_TOKEN` is
set.

## Deck persistence and recovery

Two files under `/zynthian/zynthian-my-data/` persist deck state:

* `webui-decks.json` — minimal lane topology written by the ctrldev driver:
  `{"decks":[{"midi_chan":0,"title":"ZynAddSubFX","engine":"ZY"}]}`.  Only
  `midi_chan`, `title` and `engine` are stored (one record per MIDI channel,
  sorted by chain id); bank, preset, FX, mixer and controllers are always
  derived live from `chain_manager` for `/api/state`.  Older files carrying
  extra fields are parsed leniently (extra fields ignored); writes are atomic
  (`.tmp` + rename) and keep the previous good file as `.bak`.  The mapping is
  rewritten after topology-changing commands (`add_chain`, `remove_chain`,
  `set_engine`, `rename`), after snapshot/ZS3 loads or steps, and after every
  recovery snapshot save.
* `webui-deck-recovery.zss` — hidden real Zynthian `.zss` snapshot owning the
  last known sound/mix/deck state.  It is never listed as a user snapshot;
  the driver preserves and restores `state_manager.last_snapshot_fpath`
  around saves and loads so the snapshot UI is not polluted.

Recovery snapshot saving is debounced: dirty commands (`add_chain`,
`remove_chain`, `set_engine`, `set_preset`, `preset_step`, `rename`, `mixer`,
`set_param`, `add_fx`, `remove_fx`, `focus`, `route`) mark the state dirty and
flush at most every 2 seconds while commands continue; explicit loads and API
saves force an immediate save.  The driver writes `<file>.tmp`, atomically
renames it over `webui-deck-recovery.zss`, and removes the temp file on
failure.  Auto-save never runs from `init()`/empty startup; clean shutdown
force-saves with a bounded 1 s timeout.  Loading uses
`load_snapshot(path, load_chains=True, load_sequences=False)`, so chains,
mixer and presets are restored while zynseq scenes are untouched;
additionally the restore adopts non-main chains, re-owns Launchpad/MPK
devices and the WebUI input (`lp_own`, `mpk_own`, `own_webui_input`), and
refreshes `webui-decks.json`.  Loading the snapshot's base state also touches
the sequence tempo controller and selected phrase through the restored chains,
so the driver captures the live tempo/selected phrase before the load and
restores them immediately afterwards (preserving sequence playback state even
though `load_sequences=False`).  The recovery path must be a regular file (no
symlink escape); a missing file answers `not_found`.

Startup: when the Zynthian UI comes up empty for 12 s, the Rust server first
tries the recovery snapshot; if unavailable it falls back to recreating the
minimal channel/title/engine lanes from `webui-decks.json` (no preset/mixer
fields) and then best-effort saves a baseline recovery snapshot.

All three routes sit behind the standard auth layer (same as `/api/*`).

| route | body | reply |
|---|---|---|
| `GET /api/decks/recovery` | — | `{"ok":true,"path":"/zynthian/zynthian-my-data/webui-deck-recovery.zss","exists":bool,"size":int,"modified":float\|null,"decks":int}` (`decks` = live healthy non-main synth chains) |
| `POST /api/decks/recovery/save` | — | force-save snapshot; status fields + `"saved":true` |
| `POST /api/decks/recovery/restore` | `{"confirm":true}` | status fields (`exists` etc.) + `"loaded":true` |

Errors are `{"ok":false,"error":"..."}`: 400 for malformed JSON body or a
restore body without `"confirm": true`; 502 when the driver fails (e.g. no
recovery snapshot / `load_snapshot` failure); 504 if the driver does not
answer within the bounded timeout (5 s status, 10 s save, 30 s restore).

## Device routing API (`/api/routes`)

`RouteRule` (flat `webui-routes.json` array, also the `GET /api/routes` reply
`{"routes":[...]}`) is
`{"dev":u8,"lo":u8,"hi":u8,"chan":i32,"device"?:string}`.  Several rules
may share one capture/device (note splits or overlapping layers, max 8 zones
per capture); `device` is the stable JACK label used to follow replugs/reboots.

`POST /api/routes` atomically replaces all rules for `dev`.  Precedence:
`clear:true` > a present `zones` array > legacy `lo`/`hi`/`chan`:

| body | effect |
|---|---|
| `{"dev":1,"clear":true}` | remove every rule for the capture |
| `{"dev":1,"lo":0,"hi":63,"chan":2}` (legacy) | replace the capture with one rule (`lo` default 0, `hi` default 127; `chan:-1` remains an inert pass-through rule) |
| `{"dev":1,"zones":[{"lo":0,"hi":63,"chan":0},{"lo":64,"hi":127,"chan":1}]}` | atomically replace the capture with these zones |
| `{"dev":1,"zones":[]}` | clear the capture |

Validation (JSON 400 `{"ok":false,"error":"..."}`): malformed JSON or
non-object body; max 8 zones; each zone `lo <= hi` in `0..=127` and `chan` in
`0..=15`; duplicate exact `(lo, hi, chan)` tuples rejected (overlapping ranges
on different channels are valid layers); legacy `lo <= hi` and `chan` in
`-1..=15`; a body with none of `clear`/`zones`/`chan` is rejected.  Success
answers `{"routes":[...]}` with the full updated flat array.

Persistence: `/zynthian/zynthian-my-data/webui-routes.json` (env override
`WEBUI_ROUTES_FILE` for tests), written atomically (`.tmp` + rename) with the
previous valid array kept as `.bak` best effort; a corrupt main file falls back
to a valid `.bak`, otherwise reads as empty.

Realtime routing (`jack::RtRouteTable`, `MAX_ZONES = 8`): note messages are
checked against every zone's `lo..=hi` range and emit one rewritten channel
message per matching zone (Note-On velocity 0 is normalized to Note-Off, so
overlapping layers deliberately duplicate notes to their target channels).
Non-note channel messages (CC, pitch-bend, aftertouch, program change) are
emitted **once** rewritten to the first zone's channel if the capture has any
zone; captures with no zones are inert.  Replacing/clearing/deleting zones
flushes a panic (CC 123/120) on every old deck channel that disappears (old
channel set minus new channel set); channels still present in the new zone
list are left alone.  Native/unrouted and follow-focus device behaviour is
unchanged.

## Preset favorites and recents API (`/api/favorites*`)

Stored server-side in `/zynthian/zynthian-my-data/webui-favorites.json` (env
override `WEBUI_FAVORITES_FILE` for tests) so they survive browser changes:

```json
{"favorites":[{"engine":"ZynAddSubFX","bank":"Brass","preset":"Trumpet","name":"Brass/Trumpet"}],
 "recents":[{"engine":"...","bank":"...","preset":"...","name":"..."}]}
```

Identity is the case-sensitive `(engine, bank, preset)` tuple; `name` is an
optional display string (defaults to `"<bank>/<preset>"`).  Caps: 64 favorites,
24 recents.  Writes are atomic (`.tmp` + rename, previous valid document kept
as `.bak` best effort) and serialized by a process-wide lock so concurrent
requests cannot lose updates.  A missing file reads as empty lists; a corrupt
main document falls back to `.bak` when valid, otherwise reads as empty;
invalid/duplicate entries and over-cap lists are dropped/capped defensively.

| route | body | reply |
|---|---|---|
| `GET /api/favorites` | — | `{"ok":true,"favorites":[...],"recents":[...]}` |
| `POST /api/favorites/toggle` | `{"engine":string,"bank":string,"preset":string,"name"?:string}` | full view + `"favorite": bool` (added if absent, removed by key if present) |
| `POST /api/favorites/recent` | same | full view; removes an existing key, prepends the entry and trims to 24 |

Validation: `engine`, `bank` and `preset` are required non-empty strings
(trimmed, max 128 Unicode scalar values); optional `name` must be a string
(trimmed, max 128; blank falls back to `"<bank>/<preset>"`).  Malformed JSON,
non-object bodies, unknown fields, wrong types and full-favorites add attempts
answer JSON 400 `{"ok":false,"error":"..."}`; file write failures answer the
same shape with 500.

## MPK mini play profile API (`/api/mpk/*`)

Hardware-first Akai MPK mini play profile (see `docs/mpk-mini-play.md`): the
Rust service owns the device headlessly (ctrldev `mpk_own` unloads any built-in
MPK driver and unroutes the raw port; the JACK realtime callback applies
`jack::MpkTransformTable`).  Keys and controls (hardware channel 1) are
rewritten to the resolved keys target channel, pads (any other hardware
channel) to the resolved pads target channel, and mapped Q-Link knob CCs are
consumed by the MPK task; `none` knobs and every other channel message pass
through to the keys target channel.

Settings persist in `/zynthian/zynthian-my-data/webui-mpk.json` (env override
`WEBUI_MPK_SETTINGS` for tests):

```json
{
  "keysChan": null,
  "padsChan": null,
  "knobActions": ["presets","focusDeck","rack1","rack2","rack3","rack4","level","balance"]
}
```

* `keysChan` / `padsChan`: `null` (follow the focused deck / follow the keys
  target) or a fixed MIDI channel `0..=15`.  Targets are stable channels, not
  chain/deck ids, so they keep working when decks are recreated or recovered;
  a fixed channel with no live deck resolves to that channel with
  `keysTitle`/`padsTitle` null.
* Legacy files from before stable channels: when `keysChan` / `padsChan` are
  absent, an old `keysDeck` / `padsDeck` deck id is parsed and migrated once
  the task sees a live snapshot with decks (deck id resolved to its MIDI
  channel, legacy fields cleared, settings rewritten in the new format).
  Files carrying the old fields (even both `null`) are rewritten in the
  channel format once decks are available; legacy values are kept in memory
  until then.  Old `keysDeck`/`padsDeck` action fields are rejected.
* `knobActions`: exactly 8 strings from `none`, `presets`, `focusDeck`,
  `rack1`…`rack8`, `level`, `balance`.  Missing/invalid/wrong-length arrays
  sanitize to the default array; invalid channel values (`>15`/wrong types)
  parse as `null`.
* Writes are atomic (`.tmp` + rename), contain only `keysChan`, `padsChan` and
  `knobActions` (legacy fields are never serialized), and keep the previous
  valid document as `webui-mpk.json.bak`; a corrupt main file falls back to
  that backup, then to defaults.

### `GET /api/mpk/state`

Always `{"ok":true, ...}`:

```json
{
  "ok": true,
  "rev": 42,
  "devices": [{"name":"MPK mini play","capture":3,"zmip":2,"kind":"gen1","ccs":[48,49,50,51,52,53,54,55]}],
  "owned": true,
  "keysChan": null,
  "padsChan": null,
  "keysTarget": 0,
  "padsTarget": 0,
  "keysTitle": "ZynAddSubFX",
  "padsTitle": "ZynAddSubFX",
  "focusedDeck": 1,
  "focusedTitle": "ZynAddSubFX",
  "focusedChan": 0,
  "focusedEngine": "ZynAddSubFX",
  "focusedBank": null,
  "focusedPreset": "Brass",
  "knobActions": ["presets","focusDeck","rack1","rack2","rack3","rack4","level","balance"],
  "knobCcs": [48,49,50,51,52,53,54,55],
  "knobValues": [null,null,null,null,null,null,null,null],
  "lastAction": null,
  "decks": [{"id":1,"title":"ZynAddSubFX","chan":0,"engine":"ZynAddSubFX","bank":null,"preset":"Brass","focused":true}]
}
```

* `devices` lists the detected MPK mini play units (`capture` = JACK capture
  index, `zmip` = matched Zynthian MIDI input or `null`, `kind` = `gen1` |
  `mk3`, `ccs` = its 8 knob CCs: gen1 `48..55`, mk3 `70..77`); `owned` is true
  while at least one is present.  Focused fields, titles, bank and engine are
  `null` when no deck exists.
* `keysChan` / `padsChan` echo the saved setting values (`null` or channel
  `0..=15`) even if no deck currently uses that channel.  `keysTarget` /
  `padsTarget` are the resolved output channels (`0` with no deck);
  `keysTitle` / `padsTitle` are the resolved deck titles on those target
  channels (`null` when no deck uses the channel).  Focused fields, titles,
  bank and engine are `null` when no deck exists.
* `rev` is a monotonic view revision: every rendered view (hardware tap,
  action/CC injection, state/graph push, startup) increments it, and
  `/api/mpk/state` serves the last rendered view.  An action reply therefore
  always carries a strictly greater `rev` than any snapshot rendered before it,
  which is how the UI discards out-of-order snapshots.
* `knobValues` is the last raw CC value (0..127) seen per knob since start
  (`null` before the first CC); `lastAction` is a short human string for the
  last executed knob/API action (e.g. `preset +1 -> Bells`, `focus -> JC303`,
  `filter cutoff 64`, `level 0.80`, `command failed`) or `null`.

### `POST /api/mpk/action`

The body must be a JSON object; unknown actions, unknown fields and wrong
types answer JSON 400 `{"ok":false,"error":"..."}`.  Success returns the
full `GET /api/mpk/state` snapshot.

| body | effect |
|---|---|
| `{"action":"set","keysChan"?:null\|0..15,"padsChan"?:null\|0..15,"knobActions"?:[8 allowed strings]}` | update any provided subset (at least one field required; old `keysDeck`/`padsDeck` fields are rejected), reset relative accumulators for changed knob actions, save settings, republish the RT transform |
| `{"action":"preset","step":nonzero integer -16..=16}` | step the focused deck's preset (`preset_step`); error when no focused deck |
| `{"action":"focus","step":nonzero integer -16..=16}` | step the focused deck with wrap-around (`focus`); error when there are no decks |
| `{"action":"cc","cc":0..=127,"value":0..=127}` | inject one raw knob CC through the same path as hardware: resolved against the first MPK device's CCs (or gen1 `48..55` / mk3 `70..77` when no device), applied to knob values/accumulators/pending effects, then queued effects are executed synchronously before the view is returned |

Hardware knob CCs are recognized on channel 1 (wire 0) for the CCs of the
tapped MPK device.  Knob actions: relative `presets` (focused deck
preset/sound selector) and `focusDeck` (focused deck stepper, wraps) take the
first CC as a baseline and emit one ±1 step per 4 CC units (hardware pending
steps clamp at ±8 per action, one command per 100 ms tick; through the `cc`
endpoint a relative knob therefore needs a baseline call followed by a delta
of at least 4 to emit a step); `rack1`…`rack8`
map the raw CC onto the focused synth's controllers 1..8
(`min + round(cc/127*(max-min))`, toggles: ≥64 = max); `level` maps CC to
0..1; `balance` maps CC to −1..+1; `none` performs no server action (the CC
passes through to the keys target).  Unmapped CCs in `cc` answer
`400 {"ok":false,"error":"CC is not mapped to an MPK knob"}`.  Command
failures (ctrldev reply null/timed out) answer a JSON 400 error for API
actions; hardware knob effects ignore them and set `lastAction` to
`"command failed"`.

Permissions: `/api/mpk/*` sits behind the same optional access-control layer
as every other `/api/*` route — with `WEBUI_TOKEN` set, requests need a valid
session cookie or bearer token, otherwise `401 {"ok":false,"error":"unauthorized"}`.

## Layout and phrase semantics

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

### Error mapping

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

## Views

### `SeqStateView` (`/api/seq/state`, `/api/seq/scene/{index}`, note/clear/length replies)

```json
{
  "ok": true,
  "rev": 1,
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
      "notes": [{"step": 0, "note": 60, "velocity": 100, "duration": 1.0, "offset": 0.0}]
    }
  ]
}
```

`playing`/`step`/deck `play_state`/`play_step` are for the requested phrase's
live deck sequences; `playing_sequences` is the engine-global count.  Each note
carries `offset` (sub-step start offset, fraction of one engine step in
`[0, 1)`; engine events store it in the pattern's offset field). `rev` is a
monotonic snapshot revision (the SPA ignores a snapshot older than the last
applied `rev`).

### `SeqPlayheadView` (`/api/seq/playhead`)

```json
{
  "ok": true,
  "rev": 2,
  "beat": 1,
  "playing": false,
  "playing_sequences": 0,
  "step": 0,
  "position": 0.0,
  "tempo": 120.0,
  "bpb": 4,
  "steps_per_beat": 4,
  "decks": [{"chan": 0, "play_state": 0, "play_step": 0, "position": 0.0}]
}
```

`position` (root = first playing deck, and per deck) is the **fractional** engine
step position (`getSequencePlayPosition / clocks_per_step`), plus `tempo`,
`bpb` and `steps_per_beat`. The web client anchors a local transport clock from
this fractional position (receipt time, midpoint RTT-corrected for HTTP polls
with outlying high-RTT polls ignored) and animates the playhead smoothly at
frame rate with `performance.now()`/rAF; the server pushes anchors on transport
changes and at ~8 Hz while playing over `/ws/events`, and sparse syncs only
re-anchor on stop/start, tempo changes, lane changes or a substantial drift
(≥0.75 step, or ≥2 steps when noisy). `rev` orders snapshots against action
replies. Any small re-anchor correction is slewed by the playhead mount rather
than snapped. When the browser monitor is on, the visual cursor and keyboard
recording timestamps subtract the monitor's stable output latency (jitter
target + base + device latency) so they match the sound actually heard. The
same client clock drives keyboard recording quantization and live previews.

### `SeqSceneView` (`/api/seq/scenes`)

```json
{"index": 0, "name": "Scene 1", "playing": false}
```

`playing` is true when any live deck sequence in that phrase is not `STOPPED`.

### Record status (`/api/seq/record`)

```json
{
  "ok": true,
  "recording": false,
  "phrase": 0,
  "chan": null,
  "countIn": 0,
  "quantize": 1,
  "replace": false,
  "recorded": 0,
  "elapsedSecs": 0.0,
  "notes": []
}
```

`recorded` is the number of completed notes captured in the current/last take
(held notes are finalized on stop); `elapsedSecs` runs while recording and is
frozen at the stop time. While recording, `notes` is the live quantized take
preview from server capture (`{chan,step,note,velocity,duration,offset}` entries,
including provisional grid-length entries for currently held notes); it is
empty when idle/after stop. With `clientCapture: true` the server preview only
contains hardware/routed captures — the browser merges its client-tracked
keyboard preview locally until it submits the take on stop.

### Arrangement view (`/api/seq/arrangement`)

```json
{
  "ok": true,
  "items": [{"phrase": 0, "repeats": 2}, {"phrase": 1, "repeats": 1}],
  "loop": false,
  "playing": false,
  "currentIndex": null,
  "currentRepeat": 0
}
```

`currentIndex` is the running item's 0-based index (`null` when stopped);
`currentRepeat` is the 1-based cycle within the current item (0 when stopped).

### Timing object (`/api/seq/timing`)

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

## Existing endpoints (phrase-aware where noted)

| route | body / query | reply |
|---|---|---|
| `GET /api/seq/state` | — | `SeqStateView` for phrase 0 |
| `GET /api/seq/playhead` | optional query `phrase=<u8>` (default 0) | `SeqPlayheadView` for that phrase; invalid `phrase` → 400 |
| `POST /api/seq/tempo` | `{"bpm": 10..<500}` | `SeqStateView` (phrase 0) |
| `POST /api/seq/transport` | `{"action":"start"\|"stop"\|"toggle"}` | `SeqStateView` (phrase 0) |
| `POST /api/seq/note` | `{"chan":0..15,"step":u32,"note":0..127,"velocity"?:0..127,"duration"?:(0,1024],"offset"?:0..<1,"remove"?:bool,"phrase"?:u8}` | `SeqStateView` for `phrase` (default 0) |
| `POST /api/seq/notes` | `{"chan":0..15,"phrase"?:u8,"notes":[{"step":u32,"note":0..127,"velocity"?:0..127,"duration"?:(0,1024],"offset"?:0..<1,"remove"?:bool},...]}` (max 1024 edits) | `SeqStateView` for `phrase` (default 0); one undo snapshot for the whole batch |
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
| `GET /api/seq/record` | — | record status object |
| `POST /api/seq/record` | `{"action":"start"\|"stop"\|"cancel", ...}` | status object; `stop` also returns `recorded`, `phrase`, `channels`, `view` |
| `GET /api/seq/arrangement` | — | arrangement view |
| `POST /api/seq/arrangement` | `{"items":[{"phrase":u8,"repeats":1..32},...],"loop"?:bool}` | arrangement view (playing false) |
| `POST /api/seq/arrangement/play` | empty or `{}` | arrangement view (`playing:true`, `currentIndex:0`) |
| `POST /api/seq/arrangement/stop` | empty or `{}` | arrangement view (playing false) |

Mutation replies are computed after the change (fresh engine state).

## Endpoint details and decisions

### `GET /api/seq/playhead?phrase=N`

**Chosen route:** query parameter `phrase` on the existing `/api/seq/playhead`
(default 0; the no-query route is unchanged and takes the cheap scalar-only
path without `getState()`).  For `phrase > 0` existence is probed cheaply via
`getTracksInSequence(0, phrase, first deck channel)`; a nonexistent phrase
answers 400.  The SPA receives playhead views over `/ws/events` push (watching
its selected phrase); this endpoint remains for API clients and resync.

### `POST /api/seq/scene/add {"name"?:string}`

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

### `POST /api/seq/scene/duplicate {"index":u8,"name"?:string}`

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

### `POST /api/seq/scene/remove {"index":u8}`

* Index 0 is rejected with 400 (default scene cannot be removed); invalid index
  → 400.
* Stops any playing deck sequences in the phrase first, then calls
  `removePhrase(0, index)`.  **Engine finding:** `removePhrase` calls the
  engine's blunt global `stop()` internally (it stops all playback, not only
  the removed phrase).  Later rows shift up by one.
* Metadata removes the name at `index`; `active` becomes 0 if it pointed at the
  removed row, or decrements if it was after it.
* Reply: `{"ok":true,"scenes":[...]}`.

### `POST /api/seq/scene/rename {"index":u8,"name":string}`

Validates index and name (trimmed, 1..64 chars, required string; invalid → 400),
stores the name in metadata (native engine phrase names are left untouched:
names are web-UI product metadata) and returns `{"ok":true,"scenes":[...]}`.

### `POST /api/seq/scene/play {"index":u8}`

* Stops/resets playing deck sequences across all known phrases for live deck
  channels, sets every live deck sequence in `index` to `PLAYING` at position 0
  (`setSequencePlayPosition(...,0)` then `setPlayState(...,PLAYING)`), and calls
  `transportStart(TRANSPORT_CLIENT_WEBUI)` (client id 4).
* Persists `active = index` in metadata.
* Returns the `SeqStateView` for `index` (same shape as
  `/api/seq/scene/{index}`).

### `POST /api/seq/scene/stop`

Stops all playing deck sequences across all known phrases for live deck
channels and calls `transportStop(TRANSPORT_CLIENT_WEBUI)`.  Returns
`{"ok":true,"view":SeqStateView}` for the active (last-launched) phrase, whose
`playing` is false.

### `POST /api/seq/undo` / `POST /api/seq/redo` `{"phrase":u8,"chan":u8}`

* Both fields are required; `chan` must be 0..15 and `phrase` must exist
  (400 otherwise).
* Ensures the target deck pattern exists (`ensurePattern`), then sends
  `selectPattern(pattern)` immediately followed by `undoPattern` / `redoPattern`
  in one ordered bridge connection under the local RPC lock.
* **Engine finding:** libzynseq's undo history is per pattern and edits
  (`addNote`/`removeNote`/`clearPattern`) do **not** snapshot automatically.
  The web API therefore calls `savePatternSnapshot()` immediately after every
  `note` add/remove, `notes` batch and `clear` mutation (same selected pattern,
  same ordered batch); `/api/seq/undo` and `/redo` themselves only move the
  snapshot position.  `/api/seq/notes` applies its ordered removals/adds over
  one `selectPattern` batch and snapshots once at the end, so a selection
  move/resize, paste, duplicate, cut or delete undoes atomically.  `length`
  resets the pattern's undo history (`resetPatternSnapshots`) after changing
  beats, matching the native pattern editor.
* Returns `{"ok":true,"changed":<bool from engine>,"view":SeqStateView}` for
  `phrase`.

### `GET /api/seq/timing` / `POST /api/seq/timing`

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

## Recording (server-side MIDI capture)

`POST /api/seq/record` starts a take into a scene row without browser-scheduled
notes:

* `action:"start"` fields (all optional): `phrase` (u8, default 0; validated
  against the engine phrase count), `chan` (0..15, default no channel filter),
  `countIn` (0..4 bars, default 0), `quantize` (grid in engine steps; one of
  `0.25, 0.5, 1, 2, 3, 4, 6, 8, 16`, default 1 = 1/16 step; fractional values
  below one step provide 1/64 and 1/32-note grids), `replace` (bool, default
  false = overdub), `clientCapture` (bool, default false).  Invalid fields, an
  already active recording, or no live decks answer a JSON 400.  Start launches
  the selected scene from position 0 through the same logic as
  `/api/seq/scene/play` (resets other lanes, transport, persists `active`),
  snapshots the scene's tempo/step shapes from the returned `SeqStateView`, and
  uses the transport-start instant captured right after the play-state batch as
  `started_at` so timestamps align with the engine playhead (not the later
  state-view round trip).  With `clientCapture: true` the RT capture queue
  still records hardware/routed MIDI but skips browser-queued `tx_synth` notes;
  the browser tracks its own keyboard notes with the client transport clock and
  submits them on stop.  `clientCapture: false` keeps full server capture.
* Capture is RT-safe: `jack::process_callback` copies every channel message
  actually written to `midi_out` (queued `/ws/midi` notes and realtime-routed
  hardware/Launchpad transformed notes) into a lock-free 2048-entry queue only
  while recording.  Raw `state.tap_tx` hardware events are parsed as a fallback
  when the capture has no transforming `RouteRule` (0..15 deck channel) and is
  not a Launchpad; routed/Launchpad captures are skipped there to avoid
  duplicates.  SysEx and `dev_out` traffic are never captured.
* The background task drains the queue at ~5 ms and stamps `Instant::now()`
  when observed.  Only Note-On (velocity > 0), Note-Off (including Note-On
  velocity 0), and CC 120/123 are used; other messages are ignored.  Events
  before `countIn * bpb * 60 / tempo` seconds are ignored, but timestamps are
  still measured from transport start (count-in only gates input, so notes
  stay aligned with the running playhead even on multi-bar patterns).
  On note-off both the note **start and end** are quantized to the grid:
  `start = round(raw_start / quantize) * quantize` wrapped modulo lane steps,
  `end = round(raw_end / quantize) * quantize` with a minimum span of one grid
  unit and a maximum of the lane length.  The wrapped start splits into integer
  `step` + `offset` (fraction of a step) and the duration is a grid multiple
  (possibly fractional for sub-step grids), so finer grids record micro-timed
  starts via the engine's note offset.  CC 120/123 finalizes held notes for that channel
  at the CC instant.  Events are filtered to the live deck channels (and
  `chan` when given).  While recording, `GET /api/seq/record` includes the
  normalized `notes` preview (completed notes plus provisional held notes).
* `action:"stop"` may include `notes` (client-captured notes, max 4096
  `{chan,step,note,velocity,duration,offset?}` objects; validated and clamped
  to the lane).  Held notes are finalized at the stop instant, client notes are
  merged after server-captured notes (client timing wins on the same
  `(chan,step,note)`), then all notes are grouped by channel.  For each
  channel with notes it ensures the deck pattern exists, then sends one ordered
  bridge batch: `selectPattern(pattern)`, optional `clearPattern(pattern)` when
  `replace` is true, `addNote(step, note, velocity, duration, offset)` for every
  note (deduplicated/sorted by channel, step, note), and
  `savePatternSnapshot()` so undo/redo sees the whole take.  `addNote` replies
  are verified.  Reply: `{"ok":true,"recorded":u16,"phrase":u8,
  "channels":[u8...],"view":SeqStateView,"notes":[]}` plus the status fields.  The
  recorder is disarmed before finalization, so a finalization error clears
  recording state and surfaces 502/503.  When idle, stop is idempotent and
  answers `recorded:0`, `channels:[]`, `view:null`.  Stop leaves transport
  playing by design (DAW-style: the take ends, playback continues); stop it
  with the normal Play/Stop/scene-stop route.  The web UI mirrors this in the
  record button hint ("save recorded notes and stop recording (Space; playback
  continues)"); pressing Space while a take is active performs the same save.
* `action:"cancel"` discards the take and clears recording state
  (idempotent), returning the status object.
* `POST /api/seq/transport` with `stop`/`toggle`, and
  `POST /api/seq/scene/{play,stop,remove}`, cancel any active take first so
  changing/stopping scenes cannot leave stale capture armed.
* Malformed JSON / unknown action / invalid fields answer the JSON 400 shape;
  bridge failures keep the 502/503 mapping.

## Song arrangement

`/api/seq/arrangement*` plays a persisted chain of scenes:

* Persistence: optional `"arrangement":[{"phrase":u8,"repeats":u8}]` (max 32
  items, repeats `1..=32`) and `"arrangementLoop":bool` in `webui-seq.json`.
  Older documents without the fields parse as empty/false.  Scene metadata
  writes and arrangement writes share a read-modify-write helper under a
  serialization lock, so neither clobbers the other; atomic write + `.bak` are
  unchanged.  `loop` omitted on POST defaults to `false`.
* `POST /api/seq/arrangement` validates every item's `phrase` against the
  current engine phrase count, aborts any running arrangement, persists the
  chain and returns the idle view.  Empty `items` clears the arrangement.
* `POST /api/seq/arrangement/play` requires a non-empty valid chain, aborts
  the old runner, starts item 0's scene from 0 through the shared scene-play
  logic and spawns a bounded runner task.  The cycle duration is computed from
  the current tempo and the phrase's first deck lane:
  `steps / steps_per_beat * 60 / bpm`, falling back to 4 beats when the lane
  shape is unavailable.  At the end of an item's `repeats` cycles the runner
  launches the next phrase; after the last item it either loops to item 0
  (`loop:true`) or stops playback (`seq_scenes::stop`, `playing:false`).
  While waiting it probes the current phrase's live deck `getPlayState` (one
  ordered batch every ~200 ms; `getPlayingSequences()` is the fallback when
  there are no live decks) after a short startup grace, and finishes with
  `playing:false` if every lane was stopped externally or the bridge fails.  `/stop`, a new
  `/play`, a `POST /api/seq/arrangement` update, and task abort all cancel the
  previous runner cleanly.  The reply is returned immediately with
  `playing:true`, `currentIndex:0`, `currentRepeat:1`.
* `POST /api/seq/arrangement/stop` aborts the runner, stops playback through
  `seq_scenes::stop_playback` (stops deck lanes + `transportStop`), clears
  runtime status and returns the idle view.
* Runtime playback status (`playing`/`currentIndex`/`currentRepeat`) is
  in-memory only; items and loop come from the metadata file.  In the web UI
  arrangement editing (add/remove/move/scene/repeats/loop) is disabled while
  the arrangement is playing (or an edit request is pending); stop first to
  edit.

## Scene metadata file

`/zynthian/zynthian-my-data/webui-seq.json` (env override `WEBUI_SEQ_FILE` for
tests; path read at request time):

```json
{
  "names": ["Scene 1", "Verse"],
  "active": 1,
  "arrangement": [{"phrase": 0, "repeats": 2}, {"phrase": 1, "repeats": 1}],
  "arrangementLoop": false
}
```

* `names` is indexed by phrase index; missing/short entries resolve to
  `Scene {index + 1}`, extra stored entries beyond the engine phrase count are
  ignored.  Stored names are trimmed to 64 characters on read.
* `active` is the last launched/selected phrase index, clamped to the phrase
  count (default 0 when missing/invalid).
* `arrangement` and `arrangementLoop` are optional song-arrangement metadata
  (max 32 items, repeats `1..=32`); older files without them read as empty and
  false, and every scene mutation preserves both fields.
* Writes are atomic (`<name>.tmp` + rename) and keep the previous valid
  document as `<name>.bak`; a corrupt main file falls back to `.bak`, then to
  defaults.  A corrupt file never clobbers a good `.bak`.
* Native zynseq remains the source of truth for phrase/pattern existence and
  contents; the metadata file stores product names/active index only.  Native
  phrase names (`getState().scenes[0].phrases[i].name`) are not modified.

## Engine notes (verified against box libzynseq)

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
