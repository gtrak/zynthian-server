> **Research notes** — an exploration of what Zynthian already provides and why this
> project builds on its engine/router/ctrldev layers.  For the implemented design see
> [ARCHITECTURE.md](ARCHITECTURE.md).

# Making the most of Zynthian out of the box (headless instrument + Launchpad console)

Findings from inspecting the box (`/zynthian/zynthian-ui`, Vangelis branch
`vangelis-2612.2`) and how they map onto our form factor:

* **headless by default** — the box is a headless instrument.  The Launchpad
  is the performance/management surface; the web UI is the advanced console
  (observability, deep editing, recording, file/snapshot management).
* **the Launchpad manages everything, including other controllers.**

Everything below is real API already present on the box — we don't need to
reimplement it, only expose it through our ctrldev driver (`SysEx RPC` →
`/api/state`) and drive it from our Launchpad surface.

---

## 1. What Zynthian already ships

### 1.1 Sequencer: `zynseq` (C++ lib + Python bindings)

`zynlibs/zynseq/` — a full step sequencer / clip launcher, persisted on disk
(`/zynthian/zynthian-my-data/zynseq/`, factory content in `000-Factory`):

* hierarchy: **phrase** (bank) → **sequence** (per MIDI channel) → **track**
  → **pattern** → step events (start, duration, MIDI cmd/value(s), stutter,
  interpolation);
* timebase/bpb/tempo, transport (`transport_start/stop/toggle`, `set_tempo`,
  `tap_tempo`), phrase/scene select, phrase insert/duplicate/remove/nudge;
* pattern editing (get/set note data, add/remove pattern, load/save pattern
  files, `set_sequence_param`, `get_pattern`, `get_pattern_event`);
* `getState()` JSON: `scenes → phrases → sequences → tracks/patns`, plus
  play state per sequence and tempo/bpb;
* **MIDI learn for sequence params** (`enable_midi_learn`), signals for
  play-state/state/beat/tempo changes.

State is exposed as `zynseq.py` module-level `zynseq` object (already imported
by Zynthian's own Launchpad driver: `from zynlibs.zynseq import zynseq`).

### 1.2 Control-surface framework: `ctrldev` drivers

`zyngine/ctrldev/` has **~25 built-in per-device drivers** (Launchpad X /
Mini / Pro MK2/MK3, APC40/Key25, Launchkey, MPK, nanoKONTROL, Mackie
Control, SooperLooper pedals, …) on top of base classes:

* `zynthian_ctrldev_base` — `midi_event(ev)`, `refresh()`, light_off/sleep,
  scroll modes, state save/restore, per-device `dev_ids` + autoload,
  `get_state`/`set_state` (so driver UI state is persisted in snapshots!);
* `zynthian_ctrldev_zynpad` — ZynPad launcher on an 8×8 grid: tracks as
  columns, phrases/scenes as rows, right column = phrase launcher, registers
  for `SS_SEQ_PLAY_STATE` / `SS_SEQ_STATE` / `SS_SEQ_SELECT_PHRASE` and draws
  pad state from `zynseq.state`;
* `zynthian_ctrldev_zynmixer` — mixer strip control (registers for
  `SS_ZYNMIXER_SET_VALUE`), scrolls chains, mute/solo/level/balance;
* `zynthian_ctrldev_launchpad_x.py` already exists: sets DAW session layout
  (`F0 00 20 29 02 0C 10 01`, layout `00 00`) and drives ZynPad.

**Important**: this built-in driver auto-loads for our Launchpad X
(`dev_ids = ["Launchpad X IN 1"]`).  That is what put the device in **Session
layout** ("session mixer mode") before we even touched it, and it competes
with our pads surface for the device.  Its base class was also throwing in
`update_seq_state` during our session (see journal).  We should own the
Launchpad and explicitly manage/disable the built-in driver per device.

Our own driver lives in the GPL addon (`addons/zynthian-bridge/zynthian_ctrldev_webui.py`
in this repo, installed to `zyngine/ctrldev_user/` on the box), so we can
read the same `state_manager.ctrldev_manager` and `zynseq` objects directly.

### 1.3 MIDI devices & routing (the "other controllers" part)

`zynthian_state_manager.get_midi_capture_state()` already returns, per input
device:

* `zmip_input_mode` — follow active chain / routed chains;
* `routed_chains` — which chain slots (decks) the device feeds;
* `disable_ctrldev` + `ctrldev_driver` — which Zynthian ctrldev driver is
  attached (and whether it's disabled);
* `ctrldev_state` — that driver's UI state;
* `midi_learn` — learned CC → controller mappings.

And `ctrldev_manager` offers `load_driver(izmip, driver_name)`,
`unload_driver(izmip, disable=True)`, `get_driver_class_name(izmip)`, plus the
list of available drivers/descriptions.  `lib_zyncore` has the router flags
(`zmip_set_flag_active_chain`, `zmip_set_route_chains`, channel filters …).
`zynthian_midi_filter.py` provides a scriptable MIDI filter engine;
`zynautoconnect` owns device discovery.

This is exactly what "manage other controllers from the Launchpad" needs: a
device matrix (device × function: driver on/off, follow-focus, route to
deck/channel, note range, learn) that we already have half of in the Rust
bridge (routing + note ranges) and in our driver (`follow`, `unroute`).

### 1.4 Mixer, engines, effects, presets, MIDI learn

* `zynmixer` (`zynthian_engine_audio_mixer` / libzynmixer): per-chain level,
  balance, mute, solo (+ main mixbus, sends `chain_manager.get_send_id`,
  `refresh_mixbus_sends`).  We already drive `set_level/set_balance/set_mute/
  set_solo` from our Launchpad Mixer functions.

  **libzynmixer is an in-process DSP library, not a shareable control API
  (issue 06 finding).**  Its state is process-global C memory and each loaded
  instance owns its own JACK client, so linking it into another process cannot
  touch the live mix:

  ```c
  /* zynlibs/zynmixer/mixer.c */
  struct channel_strip* g_channelStrips[MAX_CHANNELS];   /* process-global */
  const char* g_jackname = "zynmixer_chan";              /* MIXBUS: "zynmixer_bus" */

  int init() {                                           /* __attribute__((constructor)) */
      ...
      if ((g_jackClient = jack_client_open(g_jackname, nOptions, &nStatus, sServerName)) == 0) {
          fprintf(stderr, "libzynmixer: Failed to start channel jack client: %d\n", nStatus);
          exit(1);
      }
      ...
      jack_set_process_callback(g_jackClient, onJackProcess, NULL);
      jack_activate(g_jackClient);
  }

  void setLevel(uint8_t channel, float level) {
      if (channel >= MAX_CHANNELS || g_channelStrips[channel] == NULL) return;
      g_channelStrips[channel]->reqlevel = level;        /* only this instance's memory */
  }
  ```

  `setBalance`/`setMute`/`setSolo` likewise mutate `g_channelStrips[channel]`
  in the loading process, and `onJackProcess` of that same instance is the
  only reader.  Zynthian's live mixer runs inside the zynthian-ui process
  (`state_manager.zynmixer_chan = ctypes.CDLL(.../libzynmixer.so)`,
  `zynmixer_bus = .../libzynmixer_mixbus.so`); the addon loading
  `libzynmixer.so` would create a second, silent `zynmixer_chan` instance
  with its own empty strip table (and a duplicate JACK client name) and could
  never change the live mix.  Mixer control therefore stays on the existing
  ctrldev SysEx `{"cmd":"mixer"}` path (Rust-originated for the Launchpad —
  no browser in the path; control-plane latency only, audio never crosses
  the hop).  No libzynmixer FFI is added to the addon.
* `chain_manager`: add/remove/rename/nudge chains (decks), routing
  (`get/set_chain_midi_inputs`, audio inputs/outputs, midi/audio thru),
  processors (LV2 synths/effects, `add_processor`, `remove_processor`,
  `nudge_processor`), presets/banks (engine preset APIs), engine catalog
  (`engine_config.json`), **MIDI learn** (`add_midi_learn`, `print_midi_learn`,
  `add_zynstep_midi_learn`).
* `zynthian_midi_filter.py`, `zynsmf` (SMF player/recorder), `zynaudioplayer`,
  `clippy` audio clips, SooperLooper engine, `zynseq`.

### 1.5 Snapshots & ZS3 — set lists for a headless box

`zynthian_state_manager`:

* `save_snapshot(fpath)`, `load_snapshot(fpath)`, `save_default_snapshot`,
  `save_last_state_snapshot` (the box already keeps
  `/zynthian/zynthian-my-data/snapshots/last_state.zss`);
* **ZS3** sub-snapshots inside a snapshot: `save_zs3(title)`,
  `load_zs3(id)`, `load_next_zs3()`, `load_prev_zs3()`, `set_snapshot_midi_bank`,
  `load_snapshot_by_prog(program)` — recallable via MIDI Program Change.
  Perfect for headless *song/set* recall from the Launchpad.
* `zynthian-my-data/snapshots/000-Factory` exists; a `capture/` dir for
  recordings.

### 1.6 Audio recorder

`zyngine/zynthian_audio_recorder.py`: `start_recording(processor=None)`,
`stop_recording()`, `toggle_recording()`; writes WAV to
`/zynthian/zynthian-my-data/capture/` (or attached USB storage), filename
derived from current snapshot.  Signals `SS_AUDIO_RECORDER_STATE` /
`SS_AUDIO_RECORDER_ARM`.

### 1.7 Signal manager (event bus) — for observability

`zyngine/zynthian_signal_manager.py` (queued signal bus) publishes:
`S_STEPSEQ` (play state, seq state, progress, select phrase, tempo, timesig,
beat), `S_MIXER` (`SS_ZYNMIXER_SET_VALUE`), `S_CHAIN_CHANGE` (`SS_SET_ACTIVE_CHAIN`,
add/remove/rename chain, add/remove processor), `S_MIDI` (CC/PC/note on/off/
sysex), `S_AUDIO_RECORDER_STATE`, `S_AUDIO_PLAYER_STATE`, `S_PROCESSOR`,
`S_GUI_*`, `S_STATE_MAN` (load snapshot/zs3, busy, all-notes-off).  A driver
can register callbacks and push live deltas to the browser → true real-time
observability without polling.

### 1.8 Headless entry point already exists

`/zynthian/zynthian-ui/zynthian_headless.py`: initialises zyncore, the state
manager, diamond restore of `last_state.zss`, MIDI services, autoconnect, and
just idles (no X11/GUI process).  Zynthian's own `zynthian.service` runs the
full X11 GUI.  A real headless setup would run this instead of the X11 UI
(and keep the web UI + Launchpad driver as the front panel); the X11 UI can
be started on demand if someone wants its screens over VNC.

### 1.9 Other sensors & status

`state_manager` monitors SoC temperature, undervoltage, throttling, JACK
blocksize (already computed in our audio tap), xruns, CPU etc. — cheap
sources for the web UI status strip.

---

## 2. Design: how to use this for our form factor

### Layer model

| layer | role |
|---|---|
| **Launchpad** (hardware, no screen) | first-class headless instrument: play, step-edit, mixer, capture, controller manager, snapshot/set recall, recorder |
| **Our Rust bridge** (`zynthian-webui`, 1.5 MB) | low-level MIDI tap/routing with note-ranges, audio tap, VNC, WebSocket fan-out, TLS |
| **ctrldev driver** (`zynthian_ctrldev_webui`) | thin, privileged proxy inside Zynthian: zynseq, zynmixer, chain manager, ctrldev manager, snapshots/ZS3, audio recorder, MIDI learn, signal-manager events |
| **Web UI** (browser) | advanced console: deep editing, observability, files, learning, recording, multi-device routing matrix, VNC (`screen`) |

### Launchpad as a headless instrument (what's already done)

* **Session** = stepper (`rows = steps`, `columns = tracks`), **Note** = play,
  **Custom** = piano roll, **Capture** = play + record notes into pattern.
* **Right column** = the hardwares' Mixer functions: Volume/Pan (per-track
  faders in Zynthian mixer), Stop Clip (all-notes-off per track), Mute, Solo,
  Record Arm (focus track).  Already wired to `cmd:"mixer"` → real zynmixer.
* **▲▼◄►** navigate (page / track / octave / pitch), track colours.

### Proposals (build in this order)

1. **Own the Launchpad; manage the built-in driver.**
   Our driver's `init`/state gets the `ctrldev_manager` device table; detect
   the built-in `zynthian_ctrldev_launchpad_x` and keep it disabled while our
   surface owns the device (or offer a switch in the web UI: "use Zynthian's
   built-in Launchpad driver" vs "Zynthian WebUI surface").  Also removes the
   background noise and layout fights.

2. **Zynthian-native sequencer option (`zynseq`)**.
   Today our sequencer is browser-local (`localStorage`) — great for offline
   editing, but not persisted on the box / not synced with JACK transport /
   not visible to Zynthian's own tools.  Bridge it to `zynseq`:
   * add driver commands (`seq_state`, `seq_toggle`, `seq_set_pattern`,
     `seq_transport`, `seq_tempo`, `seq_select_phrase`, `seq_ls`…) that
     operate the real `zynseq` (library already loaded in the UI process);
   * browser keeps a mirror (and localStorage fallback) and renders the
     ZynPad launcher grid (scenes/phrases × tracks) alongside our step grid;
   * the Launchpad **Session** mode could toggle between "stepper" and
     "ZynPad launcher" (long press / second press), using Zynthian's own
     phrase/scene model and transport, so patterns survive everything and
     stay visible to zynseq tools.
   Alternative: keep local stepper and add "export to zynseq" — choose after
   user testing.  Recommendation: make `zynseq` the source of truth with the
   browser as mirror/editor (it also gives tempo sync and MIDI player).

3. **Set list / snapshots from the Launchpad** (`snapshot_list`,
   `load_snapshot`, `save_snapshot`, `zs3_list`, `load_zs3`, `next_zs3`,
   `prev_zs3`, `save_zs3`):
   * **Done (issue 06, web side):** ctrldev commands `snapshot_list`,
     `snapshot_save`, `snapshot_load`, `zs3_list`, `zs3_save`, `zs3_load`,
     `zs3_next`, `zs3_prev`; MIT endpoints `GET /api/snapshots`,
     `POST /api/snapshots/{save,load}`, `POST /api/zs3/{save,load,next,prev}`;
     web UI **snapshots** panel (top bar) with full-snapshot save/load (inline
     confirm) and ZS3 save/load/prev/next.  Destructive operations stay in the
     web UI, never on the Launchpad.
   * Launchpad page (still proposed): hold **Session+Note** → set-list mode:
     pads = snapshots, right column = prev/next/recall; **Capture** + pad =
     save ZS3.

4. **Audio / MIDI recording** (`rec_start`, `rec_stop`, `rec_state`,
   `rec_list`; zynsmf equivalents):
   * Launchpad: **Capture** double-tap or Note+Capture = arm/start recording;
     LED blinks red while recording; files listed in web UI with download.
   * Web UI: transport row with record button, elapsed time, file list
     (served from `capture/`), open/play in browser.

5. **Controller manager (other controllers!) driven by the Launchpad**:
   * Extend our driver state with `get_midi_capture_state()` —
     per device: uid/name, zmip, midi chan, routed chains, follow flag,
     driver class + description, disabled flag, `midi_learn` entries.
   * Add commands: `ctrldev_list`, `ctrldev_set(dev, driver)`,
     `ctrldev_disable(dev)`, `midi_channel(dev)`, `midi_route(dev, chains)`,
     `midi_learn_*`, `midi_filter_*`.
   * Launchpad controller page (e.g. hold **Session** 0.5 s → "controllers"):
     8 rows = up to 8 input devices (pads or row = select device), columns =
     functions: follow-focus, route to deck 1..n, driver on/off, enable/disable
     MIDI learn; LEDs show current state (from `get_midi_capture_state()`).
     This is literally "manage other controllers with the Launchpad".
   * Web UI: routing matrix table (device × deck, note ranges, channel),
     driver picker per device, MIDI learn list, MIDI monitor per device
     (we already tap every device in the bridge), MIDI filter script editor.

6. **MIDI learn & controller bindings** (web UI + Launchpad):
   `add_midi_learn(midi_chan, cc, zctrl)`, `add_zynstep_midi_learn`,
   `print_midi_learn`; UI: click knob → "learn", wiggle CC; list/clear
   mappings; works for both deck processors and zynseq parameters.

7. **Real-time observability (web UI)**: register driver callbacks on the
   signal manager (`S_STEPSEQ`, `S_MIXER`, `S_CHAIN_CHANGE`, `S_MIDI`,
   `S_AUDIO_RECORDER_STATE`, `S_STATE_MAN`) and push compact JSON events over
   a new `/ws/events` (or reuse `/ws/midi` tap channel) → live playhead in
   zynseq view, live mixer values, chain changes with no 1.5 s polling,
   snapshot-loaded toasts, recorder state; plus box health (temp/undervoltage/
   throttle/xruns) and bridge status.

8. **Truly headless service**: switch Zynthian unit to
   `zynthian_headless.py` (no X11 / VNC by default), keep `zynthian-webui`
   as the only UI; make the X11 UI an on-demand unit (optional "screen"
   toggle) so VNC is still available as a fallback.  Add `ops/upsert-headless.sh`
   (idempotent) + check.sh verification.

9. **Deeper editing in the web UI** (advanced use-cases): FX add/remove (driver
   already has `add_fx`/`remove_fx`), preset search + favourites, deck
   rename/delete (chain_manager has everything), MIDI player (`zynsmf`) file
   browser, mixer sends/buses, chain audio/MIDI routing matrix.

---

## 3. Mapping table: feature → where it lives on the box

| need | Zynthian API | our driver / bridge |
|---|---|---|
| decks = chains | `chain_manager.add_chain/remove_chain/set_chain_title/add_processor/remove_processor` | `add_chain`, `remove_chain`, `set_engine`, `add_fx`, `remove_fx` (done) |
| presets | `engine` preset APIs / banks | `presets`, `banks`, `set_preset` (done) |
| parameters | `zctrl.value` / `set_value` | `set_param` (done) |
| mixer | `zynmixer.set_level/set_balance/set_mute/set_solo` (in-process only; libzynmixer is not shareable — see §1.4) | `cmd:"mixer"` via ctrldev (only live path; Rust-originated for Launchpad Volume/Pan/Mute/Solo) |
| transport/sequencer | `zynseq.transport_*`, `state`, `set_sequence_param` | `/api/seq/*` + Launchpad surface (done) |
| snapshots / ZS3 | `state_manager.save_snapshot/load_snapshot/save_zs3/load_zs3/get_zs3_ids/get_zs3_title/load_next_zs3/load_prev_zs3` | ctrldev `snapshot_*`/`zs3_*` → `GET /api/snapshots`, `POST /api/snapshots/{save,load}`, `POST /api/zs3/{save,load,next,prev}` + web UI snapshots panel (done) |
| audio recorder | `state_manager.audio_recorder.start/stop` | not yet |
| controller mgmt | `state_manager.get_midi_capture_state()`, `ctrldev_manager.load_driver/unload_driver` | partial (`follow`, `unroute`) |
| MIDI learn | `chain_manager.add_midi_learn/print_midi_learn` | not yet |
| live events | `zynsigman` signals | not yet |
| health | state_manager sensors, xruns | audio peak + latency (done) |

---

## 4. Open questions / caveats found

* Built-in `zynthian_ctrldev_launchpad_x` vs our pads surface: two owners for
  one device.  Decide "webui owns it" (disable built-in) or "ZynPad owns it
  except when pads view open".
* Our browser sequencer vs `zynseq`: maintaining both is waste; `zynseq`
  wins on persistence/transport/tempo, our local one wins on zero-latency
  editing and offline.  Bridge is the right answer.
* The built-in zynpad driver's `update_seq_state` errors in journal — not our
  code, another reason to disable it when we own the Launchpad.
* ZS3 MIDI bank/program recall could also be triggered directly by our
  Launchpad via MIDI (notes/CCs → zynseq/zynthian) once we route through
  `absolute_midi_cc_binding` / midi bank tables.
* `zynthian_headless.py` doesn't start ctrldev drivers itself?  It creates
  `zynthian_state_manager` (which creates `ctrldev_manager`) and calls
  `init_midi/init_midi_services/autoconnect` — needs verification before
  switching the service; `reload_midi_config()` + driver load path may need
  an explicit call (check in `zynthian_state_manager.init_midi()`).
