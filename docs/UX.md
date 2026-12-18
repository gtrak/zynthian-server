# UX — playing a headless Zynthian from a browser

The goal: pick up the phone/laptop, play the box as an instrument with the
kept-hardware (LPK25, Launchpad X, original Launchpad), swap instruments
without stopping, tweak sound on the fly, and never *need* a monitor.

Design rule that keeps everything else simple:

> **One input owns one Deck. One Deck owns one instrument.**
> **Focus follows the hand.**

Everything below follows from those two lines.

---

## 1. The model

| Unit | What it is | Hardware / software |
|---|---|---|
| **Input** | thing that produces notes | LPK25, Launchpad X, original Launchpad, Akai MPK mini play (keys + pads + Q-Link knobs), on-screen keyboard/touch |
| **Deck** | a lane for one performer's hand | = one Zynthian chain |
| **Instrument** | engine + preset loaded on a Deck | Zynthian engine + preset |
| **Surface** | how a Deck is played | piano keys, 8×8 pads, drum pads |
| **Rack** | parameters of the focused Deck (engine params, envelope, FX params) | Zynthian controllers |
| **Mixer** | faders / pan / mute / solo of all Decks | Zynthian zynmixer |

A **Deck** card is the atomic UI object. It shows: input name, its surface
icon, the instrument chip (`ZynAddSubFX · Brass/Trumpet`), FX chips, level
fader + mute. It never shows anything else.

Decks are created automatically: one per detected MIDI input (plus one for the
on-screen keyboard). No setup screen, no configuration.

---

## 2. Screen

One screen, three zones, no navigation hierarchy except two overlays.

```
┌──────────────────────────────────────────────────────────────────────┐
│  DECKS                                              [Mixer] [Screen]  │
│                                                                      │
│ ┌──────────────┐  ┌─────────────────────────┐   ┌─────────────────┐  │
│ │ ● LPK25      │  │   SURFACE (canvas)      │   │                 │  │
│ │  ZynAddSubFX │  │   piano keys  /  pads   │   │  VNC pane       │  │
│ │  Brass/Trump │  │                         │   │  (zynthian UI)  │  │
│ │  vol ▓▓▓▓░░  │  │─────────────────────────│   │  collapsible    │  │
│ │  M  S        │  │   RACK (knobs)          │   │                 │  │
│ │              │  │  [Attack][Decay][Sust]  │   │                 │  │
│ ├──────────────┤  │  [Release][Cutoff][Res] │   │                 │  │
│ │ ○ Launchpad X│  └─────────────────────────┘   └─────────────────┘  │
│ │  FluidSynth  │                                                      │
│ │  Piano       │      focused deck = the Deck the rack edits         │
│ └──────────────┘                                                      │
└──────────────────────────────────────────────────────────────────────┘
```

* **Deck rail** (left, always visible): the whole "who plays what" picture.
  Tap a card's main area to focus it. Every card shows the deck title, an
  instrument summary that never repeats the title (`no preset` or
  `engine · preset`), channel + level meter, an FX strip (`＋ fx` plus one
  button per effect) and an `M` mute toggle; the focused card is outlined and
  adds preset `‹ ›` steppers (`previous preset`/`next preset`, disabled while
  the deck has no instrument) that step the focused deck's preset without
  leaving the surface, plus `presets`, `instrument`, `rename` and `delete`.
  MIDI activity flashes the card's LED dot, so you can see which hardware is
  talking.
* **Focus follows the box too**: each `/api/state` snapshot carries Zynthian's
  active chain (`active_chain_id`). The UI focuses that deck on first boot
  and whenever it changes from outside (the MPK focus knob, VNC, another
  client); a local deck tap stays authoritative while the box reports the
  same active chain, and only a real focus change resets the selected
  processor and sound pane.
* **Centre**: the focused Deck's **Surface** (canvas) on top, its **Rack**
  (knobs) below.
* **Right**: **VNC pane**, collapsible (`Screen` button). It is the escape
  hatch to the real Zynthian UI, not the main path.
* Top bar: `Mixer` (overlay), `Screen` (VNC), `Panic` (all notes off), a
  **monitor** control (speaker icon + level meter + latency readout) and a
  status dot for audio/MIDI health.

**Responsive**: desktop (≥ 900px) keeps the three-zone workspace above.
Phones/small screens (portrait < 900px, or phone landscape up to 1099px wide
with a short ≤520px viewport) use the single-screen navigation shell in
"Mobile layout (compact screens)" at the end of this document: one function
per screen, a persistent deck/monitor/panic header, and a five-item top tab
bar (`Play · Sound · Seq · Mix · More`) immediately below it.

---

## 3. Flows

### 3.1 Pick an instrument for a controller (the core loop)

1. Tap the Deck card (e.g. `LPK25`).
2. Tap the instrument chip → **Instrument browser** slides in full-screen.
3. Left column: families (`Synth`, `Sampler`, `Piano`, `Organ`, `Drums`,
   `Special`). Right: engines + presets, with a search box.
4. **One tap on a preset loads it into that Deck and auditions it
   immediately** — no OK button. The Deck keeps sounding while you browse;
   tapping another preset just swaps it. `←` returns to the Deck.
5. The chip now reads `FluidSynth · Piano/Acoustic Grand`.

Fast path while playing: the chip's `‹ ›` arrows step through presets of the
*current* engine without opening the browser (one tap = next sound). A 🎲
button loads a random preset — for when you just want to find something.

### 3.2 Tweak it (parameters / envelope)

The **Rack** is always bound to the focused Deck, and shows the focused
processor (the instrument, or a selected FX).

* Pages: **Main** (first 8 engine params) · **Env** (attack/decay/sustain/
  release and anything else matching envelope names) · **FX** (focused
  processor) · **All** (everything, in a scrollable grid).
* Gesture: **drag up/down on a knob** (relative, 300 px = full sweep).
  Shift-drag or two-finger drag = fine (×10). Double-tap = default value.
  Click-and-hold shows name, range, and value.
* **Learn**: long-press a knob → "Learn MIDI CC", then move a knob on that
  Deck's hardware. (Zynthian's own MIDI learn underneath.)
* Values are big and live (`Attack 12 ms`), so the Rack works under a
  finger without looking closely.

### 3.3 Process it (FX)

* Each Deck card has an **FX strip**: `＋ fx` and one button per processor.
* Tap `＋ fx` → effect browser (the same browser, filtered to effects). Pick
  one → it is added to the chain, and its knobs fall into the Rack.
* On desktop the rack shows the same flow: a `＋ fx` button (visible on every
  deck with a synth, even with no FX yet) opens the shared effect picker
  inline — search, engine-catalog loading/failed/retry, the **Audio Effects**
  list in a bounded scroller, cancel and busy/error feedback. Opening it
  focuses the search field, `Escape` closes it, and the knob row is hidden
  while choosing so the list never overlaps it. Compact Sound → FX renders
  the identical picker.
* Tap an FX chip → Rack edits that processor; long-press → bypass / remove.
* Removing an FX asks for a second click (`confirm remove`) on desktop and
  compact alike.
* FX chips show bypass state (strike-through) so the live picture is honest.

### 3.4 Remix (mixer)

`Mixer` in the top bar overlays a classic strip view: one column per Deck —
vertical fader (touch drag, double-tap = 0 dB), pan, **M**ute, **S**olo, and
the Deck's name/instrument. Master fader + meter on the right. Same
interaction language (drag, double-tap reset) as the Rack.

### 3.5 Play (surfaces)

The Surface depends on how the focused Deck's input is played:

* **Keyboard** (LPK25, on-screen): canvas piano, up to 2.5 octaves. On narrow
  portrait screens the visible range shrinks automatically (to about one
  octave at 390px) so every white key stays at least 44px wide for reliable
  touch playing; use the octave controls to move the window. Touch: press =
  note, Y position = velocity, two fingers = no accidental slide-off.
  Mouse: click/drag. Computer keyboard: `a w s e d f t g y h u j k o l p` =
  a 16-semitone chromatic run from the octave's C (velocity comes from the
  on-screen Y position, not `c`/`v` keys), `z`/`x` = octave down/up.
  The surface bar carries the same octave controls on desktop and compact:
  `− oct` · current octave (`C4`) · `+ oct` and the **Launchpad help** button.
* **Launchpad** (X or original): a canvas mirror of the physical 8×8 grid.
  Pads produce notes in the Deck's current **scale** (root + scale selector
  in the surface header, e.g. `C minor`), lowest pad bottom-left; the canvas
  lights exactly what the hardware LEDs light. Tapping a pad on screen does
  the same as pressing it; the physical LED is driven back.
  Side buttons: octave up/down, scale next, preset next/prev.
* Both surfaces show held notes lighting up from **hardware input** too (our
  MIDI tap), so the screen is a faithful "what's happening" display.

### 3.6 Escape hatch: the VNC pane

`Screen` slides over the real Zynthian UI (1024×768, x11vnc) with pointer
input. Use it for anything outside this UI (zynseq, snapshots, admin,
engine-native GUIs on display :1). Toggle it with the `Screen` button (top
bar on desktop; More → Screen on compact screens).

---

## 4. Interaction language (one set of rules everywhere)

| Gesture | Meaning |
|---|---|
| tap | select / load / press |
| drag vertical | change a value (knob, fader) |
| drag horizontal | pan, scroll lists |
| double-tap knob/fader | reset to default |
| long-press | context menu (learn MIDI, remove, bypass) |
| two-finger drag | fine adjust |

Keyboard: `a w s e d f t g y h u j k o l p` play chromatic notes on the
focused deck (there are no `c`/`v` velocity keys) · `z`/`x` octave down/up ·
**`Space` play/stop** (FL Studio transport binding; ignored while typing; while
recording, `Space` saves/finalizes the recorded take and keeps playback running) ·
**`Ctrl+H` panic** (all notes off) · `Escape` closes the active sheet/modal
overlay (decks, health, setlist, Launchpad help, preset/engine/device
browsers, mixer, snapshots, and the sequencer's scene rename/remove dialogs),
then clears a roll selection · `m` toggles notes/piano-roll pad mode only
while the pads surface is active · Enter / Escape save or cancel inline
rename inputs. In the Roll view: `Ctrl`+drag marquee, `Ctrl`+click / Shift
add or remove notes, `Ctrl+A` select all, `Ctrl+D` deselect, `Ctrl+C`/`X`/`V`
copy/cut/paste, `Ctrl+B` duplicate right, `Del` delete selection, arrow keys
nudge, `Ctrl+Up/Down` transpose an octave. Deck focus, preset stepping,
mixer, snapshots, VNC and rack pages are controlled by their buttons and
on-screen controls (or the Launchpad); `Tab` keeps normal browser focus
navigation and `f` is the piano key F, not an FX shortcut.

**Safety**: every path that can lose a note-off releases it — window blur,
WebSocket drop, Deck switch → `All Notes Off` on that Deck's channel. Panic
is always one tap away.

---

## 5. Hearing it: low-latency monitoring in the browser

The box usually has no speakers/screen attached to it, so the browser can
**play the mix out of its own speakers** — the instrument is then complete in
one tab.

* **What is streamed**: the Zynthian master bus, tapped from
  `system:playback_1/2` (post-mixer, post-FX) as 48 kHz stereo PCM.
* **Transport**: `/ws/audio`, binary WebSocket frames — 8-byte header
  (`seq`, `frames`, `flags`) + interleaved `i16` stereo. No encoder, no extra
  library, ~1.5 Mbit/s on the LAN; a 512-frame block per JACK period.
* **Playback**: an `AudioWorklet` with a small jitter buffer. Target buffer
  is selectable in the monitor menu: **Low** (~20 ms) · **Balanced** (~40 ms,
  default) · **Safe** (~80 ms). The worklet reports underruns and the buffer
  is nudged up only when it actually starves, never below target.
* **Honest latency**: the readout shows measured buffer + JACK period
  (`512×3 @48k ≈ 21 ms`), so you know what you are feeling.
* **Failure behaviour**: dropped blocks (slow client) are skipped rather than
  queued — late audio is worse than a gap. When monitoring is off the server
  does not stream anything (the socket is simply not opened).
* **Local vs remote**: if you do have speakers on the box, toggle the monitor
  off — you do not want both.

Monitor control in the top bar: speaker on/off, volume (its own fader,
independent of the mixer), buffer mode, level meter, latency readout.

---

## 6. What maps to what (feasibility)

This UX assumes we can read/write Zynthian's live state. Concretely:

| UX concept | Zynthian API (via a small `ctrldev_user` driver) |
|---|---|
| Deck = chain | `state_manager.chain_manager.add_chain(...)` / `remove_chain` |
| Instrument | engine code + `processor.set_preset` |
| Rack knobs | focused `processor.controllers` (name/value/min/max) |
| FX | `chain_manager.add_processor(chain_id, eng_code)` |
| Mixer | zynmixer: chain level / balance / mute / solo |
| Delegate per input | `chain_manager.set_chain_midi_inputs(chain_id, [zmip…)`) |
| Note injection | our JACK client → `ZynMidiRouter:devN_in` |
| Hardware LED feedback | our JACK client → `system:midi_playback_N` |
| VNC | RFB proxy → x11vnc :5900 |
| Monitor audio | JACK client audio inputs ← `system:playback_1/2`, PCM over `/ws/audio` |

The driver is the only Python we add (≈200 lines, runs inside the existing
Zynthian UI process), because Zynthian has no external state API. The Rust
binary remains the only long-running process we own: it serves the SPA, the
MIDI bridge and the VNC proxy.

---

## 7. Build order (coherent first, complete later)

1. **Monitor audio** (hear the box in the tab) + MIDI bridge (play it).
2. Deck rail + focus + **instrument browser → chain** (the core loop).
3. Canvas keyboard surface + Rack (params + envelope page).
4. Preset `‹ ›` fast path.
5. Mixer overlay.
6. FX strip + effect browser.
7. Launchpad surface mirrors (X, then original) with LED round-trip.
8. VNC pane.
9. Learn MIDI + fine gestures + polish.

Each step leaves a usable instrument; nothing depends on a later step.

## Launchpad surface (pads view)

The Launchpad is **hardware-first**: the Rust bridge (`src/launchpad.rs`)
owns the Launchpad with no browser open (input taps, LEDs, Programmer mode,
transport, mixer).  The browser pads view is a **mirror/remote** of that
state: it renders the LED surface from `GET /api/lp/state` and every click /
pad press posts a `POST /api/lp/action` to the same state machine the
hardware uses.  The browser never drives LED SysEx or handles hardware taps
itself anymore.

The pads view mirrors the Launchpad X's printed layout 1:1 (see
`docs/launchpad.md` for the full table): top row **▲ ▼ ◄ ► / Session / Note /
Custom / Capture MIDI**, right column **Volume / Pan / Send A / Send B /
Stop Clip / Mute / Solo / Record Arm**, and the 8×8 grid between them.

* **Session = STEPPER**: rows are steps, columns are tracks (decks); a pad
  toggles that deck's step, each track has its own colour (same palette as
  Ableton's Session clip columns). ▲▼ = step page, ◄► = select deck.
* **Note = NOTES**: pads play the **armed deck** in the selected scale (the
  note transform runs in the JACK realtime callback at the tap event's frame
offset).  ▲▼ = octave, ◄► = root key.  While the sequencer runs, played
  notes are captured into the armed deck's pattern at the current step
  (Capture MIDI).
* **Custom = PIANO ROLL**: 8 pitches × 8 steps of the armed deck.
  ▲▼ = pitch window, ◄► = step page.
* **Right column = the hardware's Mixer functions**: Volume and Pan replace
  the grid with per-track faders (vertical / horizontal); Stop Clip, Mute,
  Solo and Record Arm overlay the bottom row with per-track triggers
  (stop / mute / solo / **arm the deck for the pads**).  Selecting a function
  again closes it.
* **Capture MIDI** (`●`) starts/stops the sequencer (red LED while running).

**In the web UI**: Play → Pads shows whether a Launchpad is detected on USB
(warning in amber when not) and has a `?` **Launchpad help** sheet/modal with
the full top-row/right-column/grid reference and live mode/armed-deck info.
The on-screen pads are a touch mirror — tapping them does exactly what the
hardware does.

**Armed deck**: the Launchpad's pads (Note/Custom) and RT note transform
target the *armed deck*, which is independent of the browser's focused deck
and the web UI's active chain.  Record Arm selects it; the choice persists in
`/zynthian/zynthian-my-data/webui-launchpad.json` together with the pad mode,
mixer function, scale, root, octave and page (survives restarts and is
independent of browser localStorage).

While the bridge runs, Rust keeps the Launchpad in Programmer mode and
returns it to Live mode on service exit; Zynthian's built-in Launchpad X
driver is unloaded and the raw Launchpad input is unrouted from the chains so
pads cannot double-trigger (see `docs/DEPLOYMENT.md`).

## MPK mini play profile (More → Devices)

The Akai MPK mini play (gen1 and mk3) is also **hardware-first**: `src/mpk.rs`
owns the device with no browser open and the JACK realtime callback splits it
onto decks.  Turn **Internal Sounds OFF** on the keyboard for Zynthian use.

* **Keys / joystick / sustain / arpeggiator** (hardware channel 1) play the
  **keys target** — follow the focused deck by default, or pick a fixed deck.
* **Pads** (any other hardware channel; Bank A/B notes are forwarded unchanged)
  play the **pads target** — follow keys by default, or select a percussion
  deck's MIDI channel for drum pads.  Keys/pads targets are stable MIDI
  channels (not deck IDs), so they survive deck recovery and chain recreation.
* **Q-Link knobs** (default CC 48–55 on gen1, 70–77 on mk3): A1 selects
  presets/sounds on the focused deck (the Zynthian instrument selector), A2
  steps the focused deck, A3/A4/B1/B2 adjust focused synth params 1–4, B3/B4
  adjust focused deck level/balance.  Each knob can be remapped to `none`
  (pass through), another rack param or another action.
* The hardware **Selector Knob** selects the MPK's own internal 128 sounds and
  is not sent over USB MIDI; use Knob A1 or the panel's preset buttons instead.

**In the web UI**: More → Devices → MPK mini play (and the desktop device
dialog) shows connection/ownership status, the focused deck and preset with
prev/next buttons mirroring knobs A1/A2, keys/pads target selectors, the 8
knob-action selectors with live CC values, and the verified hardware
reference.  The panel is a remote of `GET /api/mpk/state` /
`POST /api/mpk/action`; settings persist in `webui-mpk.json`.  Full reference:
`docs/mpk-mini-play.md`.


---

## Mobile layout (compact screens)

Small screens do one job at a time. Below `900px` the workspace is replaced
by a single-screen shell; desktop keeps the multi-zone workspace unchanged.
The same state and components back both presentations.

```
┌─────────────────────────────────┐
│ [● LPK25 · ZynAddSubFX ▾] 🔊21ms │  deck pill      monitor pill
│                              [panic]│
├─────────────────────────────────┤
│ ▶Play ♪Sound ▦Seq 🎚Mix ⋯More   │  top tab bar
├─────────────────────────────────┤
│                                 │
│          one screen             │
│                                 │
│                                 │
└─────────────────────────────────┘
```

### Persistent shell

- **Deck pill** (left): activity dot + focused deck title · instrument. Tap
  opens the **Deck sheet** (bottom sheet): every deck card (input dot, name,
  instrument, channel, level, focus), tap to focus, `presets` /
  `instrument` actions, and `＋ deck`.
- **Monitor pill** (right): speaker on/off + compact latency readout. Tap
  opens the **Monitor sheet**: monitor toggle, latency/underrun detail,
  jitter-buffer mode, output device.
- **Panic**: always one tap, on every screen.
- **Fullscreen** (`⛶`): enters/exits browser fullscreen (also in the desktop top
  bar); hosts a clean instrument view with the browser chrome hidden.
- The shell is hidden only while the VNC screen is open full-bleed.

### The five screens

| Tab | One job | Contents |
|---|---|---|
| **Play** | Make sound with the focused deck | Full-height canvas surface; `keys │ pads` toggle; contextual strip (pads: Launchpad mode/scale/page and an explicit "Launchpad plays: *deck*" label since the hardware armed deck is independent of web focus; keys: octave ±). No rack, deck rail, mixer or sequencer; follow-focus lives in More → Devices. |
| **Sound** | Shape the focused deck's sound | Sub-tabs `Presets │ Params │ FX`. **Presets:** bank/search/list, one-tap load & audition, change-instrument picker, preset ‹ ›. **Params:** full-height knob grid for the selected processor with Main/Env/All pages and large values. **FX:** synth + FX slots for the focused deck (bypass state shown), add effect (searchable Audio Effect catalog), remove with confirm; tap a slot to edit its params. |
| **Seq** | Operate and edit the pattern | Header: play/stop, BPM, length, Clear (confirm; clears the focused deck in Roll, the whole pattern in Steps). `Steps │ Roll` sub-tabs: steps grid with deck rows and playhead; FL-style piano roll for the focused deck with draw/select tools, drag-move / edge-resize notes, marquee and ruler-range selection, copy/cut/paste/duplicate/delete, octave/range controls, new-note velocity and gate. On compact screens the scenes rail stays compact (arrangement controls share one row when empty), the roll toolbar scrolls horizontally as one touch-sized strip, and the grid gets the remaining height. Transport persists across tabs. |
| **Mix** | Balance the decks | One channel strip per deck in a horizontal snap-scrolling carousel (peek of next): tall fader, pan, mute, solo, level readout, name/instrument. Double-tap fader resets. |
| **More** | Orchestration / secondary pages | Push-list of full-screen pages with a back button: **Snapshots & ZS3**, **Screen (VNC)**, **Devices & routing**, **About/status**. |

`Step │ Roll` and `Presets │ Params │ FX` are modes of one screen, not
navigation levels. Top tabs switch jobs; state (focused deck, transport,
scroll, search) is preserved. Switching away from Play releases held notes.

**Clear asks first, everywhere.** The sequencer's `clear` button is a
two-step confirm on desktop and compact alike: the first click only arms it
(danger styling; the timer disarms it after a moment), the second click applies
the clear. In **Steps** view it clears every lane of the scene (`clear` →
`confirm clear?`). In **Roll** view it clears only the focused deck's lane
(`clear deck` → `confirm clear deck?`, sending `POST /api/seq/clear` with that
deck's channel). Both targets snapshot the mutated lane pattern(s) server-side,
so undo/redo on the focused deck applies to clears just like note edits.
Switching view or scene, or leaving the Seq workspace, resets the armed state.

### Sequencer piano roll

The Roll view edits the focused deck as a grid of pitch rows × step columns
with a time ruler, playhead and beat lines. Its interaction model is adapted
from FL Studio's Piano roll — see `docs/piano-roll-ux.md` for the source
reference and the exact mapping/adaptations.

- **Draw tool (default).** Pointer-down on an empty cell paints a note using
the current velocity and gate defaults; dragging across further empty cells
paints a run (idempotent, no duplicate/overlapping starts). The whole stroke
is previewed locally and committed as one atomic `POST /api/seq/notes` batch on
release (no per-cell request flood). A plain left click/tap on an existing note
(or its tail) **selects** it without deleting. Dragging a note body
**translates** it (or the current selection when the dragged note is in it);
dragging a note's right-edge **resize handle** changes its length (and the rest
of the selection by the same delta). Moves and resizes clamp to the lane and
MIDI 0–127, preview locally while dragging, and commit one atomic
`POST /api/seq/notes` batch on release so undo restores the whole drag.
- **Erase / right-click.** Right-click a note erases it immediately; holding
the right button and dragging across notes erases every note touched (local
preview, one atomic batch on release). Right-click empty space deselects. The
`erase` tool makes left-click/drag erase for touch, and also erases when a
resize handle is touched.
- **Select tool / marquee.** Switch to `select` (touch-friendly) or hold
Ctrl and drag in Draw to make a marquee; notes whose pitch is inside and
whose span overlaps the rectangle are selected. A plain click on a note
selects it; Ctrl/Shift+click a note adds/removes it in either tool. Toolbar
`all` / `invert` / `none` / `copy` / `cut` / `paste` / `dup` / `delete` mirror
the keyboard shortcuts `Ctrl+A`, `Shift+I`, `Ctrl+D`, `Ctrl+C`, `Ctrl+X`,
`Ctrl+V`, `Ctrl+B`, `Del`; arrow keys nudge the selection one step/semitone
and `Ctrl+Up/Down` transposes an octave.
- **Time ruler & clipboard.** Drag across the ruler to select an inclusive
step range; notes overlapping it are selected. Paste anchors the clipboard's
earliest step at the range start (or the playhead when no range is set);
Duplicate shifts the selection (or whole lane) right by the range width, or
by the selection span without a range.
- **Transport.** `Space` starts/stops the sequencer transport (`Ctrl+H` is
panic), `R` toggles recording, and `Ctrl+Z`/`Ctrl+Shift+Z` undo/redo on the
Seq workspace; roll cells keep `Enter` to toggle the cell. Release,
pointer-cancel, window blur, view change or scene change ends/cancels a gesture
and clears selection/time range (the clipboard survives scene changes). Roll
cells use `touch-action: none`, so touch drags edit rather than scroll; scroll
the grid from its key column or edges.
- **Velocity and note length defaults.** The roll header's `vel` input
(1–127, default 100) and `gate` select (1, 2, 4, 8, or 16 steps, default 1)
set the velocity and duration for newly painted notes. Both values persist in
browser prefs (`seqRollVelocity`, `seqRollDuration`); notes already on the
engine keep their own server metadata (velocity and duration).
- **Sustain bars & selection.** A note start cell shows as `on`; cells covered
by its duration render as `tail` with the owning start step in `data-start`;
selected notes add `selected` and the ruler/marquee (`roll-ruler-cell`,
`roll-marquee`) shows range and marquee state. Each cell's title/aria-label
reports the note name, step, velocity and duration (or that it is empty and
which defaults a paint would use). Resize handles expose
`data-resize-step`/`data-resize-note`.
- **Pitch window.** `− oct` / `+ oct` shift the persisted `octave` preference
(shared with the Play keyboard), moving the visible pitch window low–high
range (e.g. `C2–C5`, shown in `#seq-roll-range`).
- **Horizontal zoom.** `− zoom` / `+ zoom` change the step column width over
50%–200% (persisted as `seqRollZoom`, readout in `#seq-roll-zoom`, and also
`PageDown` / `PageUp` while the Roll view is active). **Ctrl+wheel** (or
meta+wheel / trackpad pinch) over the grid zooms in/out and is captured so the
browser page does not zoom. Zooming only changes the horizontal step scale;
the grid scrolls inside its own scroller. The same controls are present on
desktop and compact layouts and wrap without horizontal overflow.

### Sequencer recording

The seq toolbar records a keyboard/MIDI take into the selected scene. Play a
routed hardware MIDI keyboard, or use the computer-keyboard piano keys
(`a w s e d f t g y h u j k o l p`, `z`/`x` octave) while the Seq workspace is
open; **R** or `● rec` toggles recording (FL Studio's record binding), and
**Space while recording saves/finalizes the take** (same as `■ stop`, playback
continues). The `grid` selector (`¼ step`, `½ step`, `step`, `2 steps`,
`3 steps`, `beat`, `6 steps`, `2 beats`, `bar` = 0.25/0.5/1/2/3/4/6/8/16 engine
steps) sets the quantize grid: finer sub-step grids use engine note offsets so
recorded note starts can land at 1/64 and 1/32-note positions; starts and
durations snap to grid multiples and wrap into the lane, and count-in bars gate
input without shifting timestamps off the transport playhead. Fractional
notes render as partial fills inside their piano-roll cells.

The playhead is tracked **client-side**: the server pushes fractional engine
step anchors plus tempo/steps-per-beat on transport changes and ~8 Hz while
playing over `/ws/events`, anchoring a local `performance.now()` clock, and a
requestAnimationFrame overlay animates the cursor continuously between syncs.
Jittery or high-RTT update timing is ignored for re-anchoring, small phase
corrections are slewed instead of snapped, and
when the browser monitor is on the cursor subtracts the monitor's stable
output latency (jitter target + base + device latency) so it matches the sound
actually heard. Browser keyboard/on-screen key input uses that same
latency-compensated local clock for note-on/off timestamps and quantization,
so the quantized live preview cells (including held notes) appear immediately
and stay visually aligned with the cursor; stopping sends the client take with
the existing server-captured hardware notes and finalizes them together. The
roll preview is therefore live rather than waiting on recorder polling, and
held notes are finalized on stop/blur too.

**Save/stop recording** (`■ stop`, `R`, or **Space** while recording)
finalizes the take and keeps the transport playing — DAW-style, so you can
audition the recorded pattern straight away; stop playback with the normal
Play/Stop (or scene play/stop) button. **Cancel** discards the take and stops
the transport. The record button's tooltip/label notes this while a take is
active, and the finalized take is one undoable edit.

### Deck sheet and cross-links

- The Deck sheet is the universal focused-deck switcher (Play/Sound/Seq).
- Instrument chip → **Sound → Presets**; `＋ deck` opens the engine picker;
  FX actions → **Sound → FX**.
- The Launchpad's armed deck is shown separately in Play→Pads (`Launchpad
  plays: …`) so the adult knows what the child's hardware pads target.
- Mix columns identify decks; Seq steps rows show each deck's title.

### More pages and navigation rules

- **Snapshots & ZS3** — current snapshot, save with inline overwrite confirm
  (`Enter` in the name field saves), snapshot list with two-step load confirm,
  ZS3 prev/next/save/load.
- **Screen (VNC)** — full-bleed RFB view with a floating `← back` chip; closing
  destroys the VNC client; top nav/header are hidden while open.
- **Devices & routing** — physical inputs with follow state, follow-focus
  toggle, Launchpad read-only note and the MPK mini play profile panel (keys/
  pads targets, knob actions, preset/focus controls); tap any other device to
  configure its port assignment/note-range rules; back returns to the list.
- **About/status** — connection status, deck/processor summary, engine
  bridge/sequencer latency hint.
- **Back behaviour:** browser/Android back closes an open sheet or exits VNC,
  then pops a More sub-page, then returns to the previous top tab.
  Hash routes (`#/play`, `#/sound/params`, `#/seq`, `#/mix`,
  `#/more/snapshots`, `#/more/screen`, `#/more/devices`, `#/more/about`)
  keep reloads and deep links predictable.
- **Sheets** (deck, monitor) are transient: backdrop tap, close button, Esc,
  or Back closes them.
- **Touch rules:** primary controls (header, tabs, nav, sheets, lists) are
  ≥ 44px tall (40px in short landscape chrome); dense grids (step cells,
  piano-roll cells) stay compact and scroll horizontally where needed;
  safe-area insets on the top chrome and content edges; no hover-only actions;
  one primary scroll container per screen; the surface canvas resizes when
  returning to Play or rotating the device.
- **Landscape phones** (≤1099px wide, ≤520px high) keep the compact shell:
  top chrome shrinks slightly, nav tabs stay a single horizontal row, Mix
  shows two strips per width, and the active screen survives rotation.

### Existing elements on compact

| Desktop element | Compact home |
|---|---|
| deck rail | Deck sheet from the deck pill |
| surface + rack stacked | Play (surface) and Sound→Params (rack) |
| instrument/preset modal | Sound→Presets (engine picker for `＋ deck` stays a full-screen sheet) |
| mixer overlay | Mix tab |
| seq + roll combined | Seq tab with `Steps │ Roll` |
| snapshots modal | More → Snapshots & ZS3 |
| VNC side pane | More → Screen (full-bleed) |
| top-bar monitor/latency/buffer | monitor pill → Monitor sheet |
| top-bar mixer/steps/snapshots/screen buttons | top tabs / More (desktop buttons unchanged) |
| `#modebar` focus sheets / `⤢` expand buttons | removed; replaced by the compact shell |
