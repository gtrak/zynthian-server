# Launchpad MIDI reference (verified against the official manuals)

Committed sources (PDF, in `docs/reference/`):

| file | document | used for |
|---|---|---|
| `Launchpad-X-Programmers-Reference-Manual.pdf` | *Launchpad X — Programmer's Reference Manual* (Novation, 29 pages) | everything about the Launchpad X: layouts, LEDs, palette, SysEx |
| `Launchpad-Programmers-Reference.pdf` | *Launchpad — Programmer's Reference* (Novation, 12 pages) | the original Launchpad: X-Y layout, LED velocity bitfield, top-row CCs |

Official downloads pages: `downloads.novationmusic.com/novation/launchpad-mk3/launchpad-x`
(Launchpad X) and the Launchpad MK1 downloads page (original).  Fetched 2025-12.

> Everything in "Device facts" below is quoted from those two PDFs.  The
> "What this app does" section maps our UI onto them.

---

## 1. Launchpad X

### 1.1 Two USB MIDI interfaces

* **LPX DAW In/Out** — used by DAWs to drive the *Session* layout and the
  DAW Fader / Drum Rack layouts (DAW mode).
* **LPX MIDI In/Out** — Note mode, Custom modes, and **Programmer mode** /
  lighting control.

The device sends Note On (`90h`) with velocity 0 for Note Off and accepts
either `80h` or velocity-0 Note On as Note Off.

### 1.2 Programmer mode layout

> "Note that in Programmer mode, all buttons and pads accept either Note or
> Control Change messages.  The indicated type is which is sent by the device
> on the MIDI interface when the corresponding button or pad is pressed."

| element | count | number sent by the device | pad index (bottom-left = 0) |
|---|---|---|---|
| 8×8 grid | 64 | **Note** `11..88` (`10*(row+1)+(col+1)`, bottom-left 11) | 11 12 … 18 / 21 … 28 / … / 81 … 88 |
| top row (round buttons) | 8 | **CC** `91..98` (left → right) | note equivalent 91..98 |
| right column (round buttons) | 8 | **CC** `89, 79, 69, 59, 49, 39, 29, 19` (top → bottom) | note equivalent same numbers |

```
        top row  (CC 91..98)   →  operator CC
  ┌────┬────┬────┬────┬────┬────┬────┬────┐ ┌────┐
  │ 81 │ 82 │ 83 │ 84 │ 85 │ 86 │ 87 │ 88 │ │ CC │  89
  ├────┼────┼────┼────┼────┼────┼────┼────┤ ├────┤
  │ 71 │ 72 │ 73 │ 74 │ 75 │ 76 │ 77 │ 78 │ │ CC │  79
  ├────┼────┼────┼────┼────┼────┼────┼────┤ ├────┤
  │ 61 │ 62 │ 63 │ 64 │ 65 │ 66 │ 67 │ 68 │ │ CC │  69
  ├────┼────┼────┼────┼────┼────┼────┼────┤ ├────┤
  │ 51 │ 52 │ 53 │ 54 │ 55 │ 56 │ 57 │ 58 │ │ CC │  59
  ├────┼────┼────┼────┼────┼────┼────┼────┤ ├────┤
  │ 41 │ 42 │ 43 │ 44 │ 45 │ 46 │ 47 │ 48 │ │ CC │  49
  ├────┼────┼────┼────┼────┼────┼────┼────┤ ├────┤
  │ 31 │ 32 │ 33 │ 34 │ 35 │ 36 │ 37 │ 38 │ │ CC │  39
  ├────┼────┼────┼────┼────┼────┼────┼────┤ ├────┤
  │ 21 │ 22 │ 23 │ 24 │ 25 │ 26 │ 27 │ 28 │ │ CC │  29
  ├────┼────┼────┼────┼────┼────┼────┼────┤ ├────┤
  │ 11 │ 12 │ 13 │ 14 │ 15 │ 16 │ 17 │ 18 │ │ CC │  19
  └────┴────┴────┴────┴────┴────┴────┴────┘ └────┘
```

### 1.3 LEDs on the X

Two equivalent ways to set LEDs (both only in Programmer mode or Lighting
Custom modes):

**a) By MIDI note / CC — channel selects the *lighting mode*:**

| channel | status | meaning |
|---|---|---|
| 1 | `90h` / `B0h` | static colour |
| 2 | `91h` / `B1h` | flashing colour (alternates with the static/pulsing colour, 1 beat period, MIDI-clock synced) |
| 3 | `92h` / `B2h` | pulsing colour (2 beat period, MIDI-clock synced) |

Note number / CC number = LED (per the table above), **velocity / CC value =
palette entry (0..127)**.  Example from the manual: `90 0B 05` lights the
lower-left pad static **red** (palette 5).  Turning off: velocity 0 (or
`80h` note-off).

**b) LED lighting SysEx (cmd `03h`)** — one message can set up to **81**
LEDs (the whole surface + logo):

```
F0 00 20 29 02 0C 03 <colourspec> [<colourspec> …] F7
```

`<colourspec>` = `type, led index, data…`:

| type | meaning | data |
|---|---|---|
| 0 | static palette colour | `palette` (1 byte) |
| 1 | flashing | `colour B, colour A` (2 bytes) |
| 2 | pulsing | `palette` (1 byte) |
| 3 | RGB | `R, G, B` (0..127 each) |

LED index is the **Programmer mode number** (11..88 grid, 91..98 top row,
19..89 right column) regardless of which layout is displayed.

### 1.4 Colour palette (palette entry → colour)

Extracted from the "Colour palette" chart (pages 12) of the manual.  Handy
landmarks: **0** off/dark, **1** grey, **3** white, **5** red, **9** orange,
**13** yellow, **19** green (mid), **21** bright green, **23** dim green,
**37** cyan, **41** sky blue, **45** blue, **49** purple, **53** magenta,
**57** pink, **72** bright red, **122** bright green.

Full table (entry: swatch from the manual's chart):

| 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
|---|---|---|---|---|---|---|---|
| **0** `#616161` | **1** `#b3b3b3` | **2** `#dddddd` | **3** `#ffffff` | **4** `#ffb3b3` | **5** `#ff6161` | **6** `#dd6161` | **7** `#b36161` |
| **8** `#fff3d5` | **9** `#ffb361` | **10** `#dd8c61` | **11** `#b37661` | **12** `#ffeea1` | **13** `#ffff61` | **14** `#dddd61` | **15** `#b3b361` |
| **16** `#ddffa1` | **17** `#c2ff61` | **18** `#a1dd61` | **19** `#81b361` | **20** `#c2ffb3` | **21** `#61ff61` | **22** `#61dd61` | **23** `#61b361` |
| **24** `#c2ffc2` | **25** `#61ff8c` | **26** `#61dd76` | **27** `#61b36b` | **28** `#c2ffcc` | **29** `#61ffcc` | **30** `#61dda1` | **31** `#61b381` |
| **32** `#c2fff3` | **33** `#61ffe9` | **34** `#61ddc2` | **35** `#61b396` | **36** `#c2f3ff` | **37** `#61eeff` | **38** `#61c7dd` | **39** `#61a1b3` |
| **40** `#c2ddff` | **41** `#61c7ff` | **42** `#61a1dd` | **43** `#6181b3` | **44** `#a18cff` | **45** `#6161ff` | **46** `#6161dd` | **47** `#6161b3` |
| **48** `#ccb3ff` | **49** `#a161ff` | **50** `#8161dd` | **51** `#7661b3` | **52** `#ffb3ff` | **53** `#ff61ff` | **54** `#dd61dd` | **55** `#b361b3` |
| **56** `#ffb3d5` | **57** `#ff61c2` | **58** `#dd61a1` | **59** `#b3618c` | **60** `#ff7661` | **61** `#e9b361` | **62** `#ddc261` | **63** `#a1a161` |
| **64** `#61b361` | **65** `#61b38c` | **66** `#618cd5` | **67** `#6161ff` | **68** `#61b3b3` | **69** `#8c61f3` | **70** `#ccb3c2` | **71** `#8c7681` |
| **72** `#ff6161` | **73** `#f3ffa1` | **74** `#eefc61` | **75** `#ccff61` | **76** `#76dd61` | **77** `#61ffcc` | **78** `#61e9ff` | **79** `#61a1ff` |
| **80** `#8c61ff` | **81** `#cc61fc` | **82** `#ee8cdd` | **83** `#a17661` | **84** `#ffa161` | **85** `#ddf961` | **86** `#d5ff8c` | **87** `#61ff61` |
| **88** `#b3ffa1` | **89** `#ccfcd5` | **90** `#b3fff6` | **91** `#cce4ff` | **92** `#a1c2f6` | **93** `#d5c2f9` | **94** `#f98cff` | **95** `#ff61cc` |
| **96** `#ffc261` | **97** `#f3ee61` | **98** `#e4ff61` | **99** `#ddcc61` | **100** `#b3a161` | **101** `#61ba76` | **102** `#76c28c` | **103** `#8181a1` |
| **104** `#818ccc` | **105** `#ccaa81` | **106** `#dd6161` | **107** `#f9b3a1` | **108** `#f9ba76` | **109** `#fff38c` | **110** `#e9f9a1` | **111** `#d5ee76` |
| **112** `#8181a1` | **113** `#f9f9d5` | **114** `#ddfce4` | **115** `#e9e9ff` | **116** `#e4d5ff` | **117** `#b3b3b3` | **118** `#d5d5d5` | **119** `#f9ffff` |
| **120** `#e96161` | **121** `#aa6161` | **122** `#81f661` | **123** `#61b361` | **124** `#f3ee61` | **125** `#b3a161` | **126** `#eec261` | **127** `#c27661` |

### 1.5 SysEx on the X

Header for every message: `F0 00 20 29 02 0C <cmd> <data…> F7`
(manufacturer id 00 20 29 = Focusrite/Novation, product 02, family 0C).
Readback variant = send the same command with no data and the device
answers with the data bytes.

| cmd | name | data |
|---|---|---|
| `00` | Select layout | `00` Session (DAW mode only), `01` Note, `04..07` Custom 1..4, `0D` DAW Faders (DAW only), `7F` **Programmer mode** |
| `01` | DAW fader setup | `00 <orientation 0=vert/1=horiz> <fader idx, type 0=uni/1=bi, CC, colour> …` |
| `03` | LED lighting | `<colourspec>…` (see 1.3b), max 81 entries |
| `04` | Velocity curve | `<curve 0=low/1=med/2=high/3=fixed> <fixed velocity>` |
| `07` | Text scrolling | `[loop, speed (pads/s, 0x40+ = negative), colourspec (0,palette \| 1,R,G,B), …text]`; empty = stop |
| `08` | Brightness | `0..127` |
| `09` | Sleep | `0` LEDs off, `1` on |
| `0A` | LED feedback | `<internal> <external>` (0/1) |
| `0B` | Aftertouch | `<type 0=poly/1=channel/2=off> <threshold 0..2>` |
| `0D` | Fader velocity | `0/1` |
| `0E` | Programmer / Live mode | `0` Live, `1` Programmer |
| `0F` | DAW note/drum-rack mode | `0` Note, `1` Simple drum rack, `2` Intelligent drum rack |
| `10` | DAW mode | `0` Standalone, `1` DAW (Session / DAW Fader layouts) |
| `12` | DAW state clear | `<session> <drumrack> <controlchanges>` (1 = clear) |
| `13` | Intelligent drum rack position | `0..64` |
| `14` | DAW Session button colours | `<active> <inactive>` palette entries |
| `15` | Note mode mode | `0` Chromatic, `1` Scale |
| `16` | Note mode configuration | `<mode 0=chromatic/1=scale> <octave (signed)> <transposition (signed)> <midi channel 0..15> <width> <scale type 0=preset/1=custom> <scale def>` |
| `17` | DAW Note mode active colour | `palette` (0 = default green) |

### 1.6 DAW mode (`10h 01`) / Session layout (not used by this app)

DAW mode enables the Session layout and lets the DAW side drive it over the
**DAW port**: channel 1 = static, 2 = flashing, 3 = pulsing on Session; ch 9
(`98h..9Ah`) for the Drum Rack layout; ch 5 (`B4h`) DAW Fader positions;
ch 6 (`B5h`) fader colours; ch 16 (`9Fh`) external note injection.  The DAW
sends `10h 00` on exit to return to Standalone.  The manual is explicit that
if you only want to light pads/buttons, **Programmer mode is preferable**,
and that is what we use.

---

## 2. Original Launchpad (MK1)

### 2.1 X-Y layout (mapping mode 1, the default)

> "In this mapping, locations are addressed as follows, with the origin being
> the square button at the **top-left** corner of the grid:
> `Key = (10h x Row) + Column` / decimal `Key = 16 x Row + Column`.
> The **scene launch buttons (the round buttons with printed triangles) are
> column 8.**"

So on the original Launchpad the numbers are **not** `11..88`:

| element | key numbers |
|---|---|
| grid, top row | `0..7` (0 = top-left) |
| grid, bottom row | `112..119` (0x70..0x77) |
| right column (scene launch, column 8) | `8, 24, 40, 56, 72, 88, 104, 120` (top → bottom) |
| top row of round buttons (Automap/Live) | **CC 104..111** (`B0h 68h..6Fh`), left → right, value 7Fh pressed / 0 released |

(Drum-rack mapping mode 2 is different again; we keep the device in X-Y.)

`B0 00 01` = select X-Y layout, `B0 00 02` = drum rack layout,
`B0 00 00` = reset Launchpad (all LEDs off, defaults restored).

### 2.2 LEDs on the original

Note on (`90h`) velocity bitfield:

| bits | name | meaning |
|---|---|---|
| 6 | — | must be 0 |
| 5..4 | Green | brightness 0..3 |
| 3 | Clear | clear the other buffer's copy |
| 2 | Copy | write to both buffers |
| 1..0 | Red | brightness 0..3 |

`velocity = 16*Green + Red + Flags`, **Flags = 12 (0Ch) for normal use**,
**8 for flashing** (with the flash timer configured via `B0 00 20..3D`),
0 for double-buffering.

Pre-calculated normal values:

| colour | low | full |
|---|---|---|
| off | — | **12** (`0Ch`) |
| red | 13 | **15** (`0Fh`) |
| green | **28** (`1Ch`) | **60** (`3Ch`) |
| amber | 29 | **63** (`3Fh`) |
| yellow | — | **62** (`3Eh`) |

Scene buttons (column 8) are lit by the same note-on velocity scheme with
key `8, 24, …, 120`.  **The top row has no per-button note addressing** —
those LEDs are only reachable through the channel-3 "rapid LED update"
(`92h <vel> …` — all 80 LEDs in one stream) or the brightness test
(`B0 00 7D..7F`).

---

## 3. What this app does — hardware-first surface design

The pads view mirrors the Launchpad X's printed layout and semantics instead
of inventing its own control scheme.  Physical labels are drawn on the canvas
and match what the buttons do:

```
           ▲     ▼     ◄     ►    Session  Note  Custom  Capture MIDI
        ┌────────────────────────────────────────────────────────────┐
   Vol  │ 8×8 grid                                                   │  Volume
   Pan  │   Session = stepper:  rows = steps, columns = tracks        │  Pan
  SndA  │   Note    = play:     scale pads for the armed deck        │  Send A
  SndB  │   Custom  = roll:     rows = pitches, columns = steps      │  Send B
  Stop  │   Session (hold ≥0.5 s) = setlist: 64 slots per page        │  Stop Clip
  Mute  │   mixer fader overlays replace the grid (not in setlist)    │  Mute
  Solo  │                                                            │  Solo
   Arm  └────────────────────────────────────────────────────────────┘  Record Arm
```

`src/launchpad.rs` (MIT) implements this surface inside the Rust bridge:
it works with **no browser open** (the browser pads view is only a mirror of
`GET /api/lp/state` and remote of `POST /api/lp/action`).  Pad notes are
mapped for the **armed deck** by the JACK realtime callback (`src/jack.rs`,
`ArcSwap` transform table) straight into `webui:midi_out` at the tap event's
frame offset — the armed deck is independent of the browser's focused deck
and API/UI focus changes.

### Top row (the hardware's mode + nav buttons)

| button | action |
|---|---|
| **▲ / ▼** | vertical navigation: stepper = step page ±1 · note = octave ±1 · roll = pitch window ±8 · setlist = setlist page ±1 (clamped 0..1) |
| **◄ / ►** | horizontal navigation: stepper = previous/next **deck (armed)** · note = root key ∓1 · roll = step page ±1 · setlist = previous/next setlist item (no wrap) |
| **Session** | **STEPPER** on a short press/release: the step sequencer (**columns = tracks (decks)**, **rows = 8 steps** of the current page; pad toggles that deck's step; cells use the deck's track colour; step numbers on the left; playhead row = amber outline; Session LED green, orange while a mixer function is active). **Hold Session ≥ 500 ms and release → SETLIST mode.** |
| **Note** | **NOTES** — play the **armed deck** in the current scale (bottom-left lowest, scale degrees across the grid); lit pads show their note name. Leaves setlist mode. |
| **Custom** | **PIANO ROLL** — 8 pitches × 8 steps of the **armed deck**; tap toggles that pitch at that step. Leaves setlist mode. |
| **Capture MIDI** | transport + record: starts/stops the sequencer (LED red while running); while running in **Note** mode, notes you play are **captured into the armed deck's pattern** at the current step. |

### Setlist mode (hold Session ≥ 500 ms, release)

A hardware-first performance surface for the persistent server setlist
(`/zynthian/zynthian-my-data/webui-setlist.json`, managed by the browser's
Setlist page or `/api/setlist/*`).  No browser is needed on stage:

* **Entry**: hold the **Session** button (top `t=4`) for at least 500 ms (5
  task ticks) and release → `padMode = "setlist"` (Session LED amber).  A
  short Session press still selects stepper, and **Note** / **Custom** leave
  setlist for notes / roll.  The server action endpoint mirrors this as
  `{"action":"set","padMode":"setlist"}` or
  `{"action":"top","t":4,"hold":true}`; a plain `top` is still a short
  click (stepper).
* **Grid**: the 8×8 pads are setlist slots `setlistPage * 64 + pad` (pages 0
  and 1, up to 128 items).  Tapping a lit slot recalls that snapshot/ZS3
  through the shared `setlist_api` load path; releasing a pad only clears its
  feedback state and never reloads.  Empty slots are dark, available items
  teal (palette 39), the active item bright green (palette 21), and a held
  slot white (palette 3).
* **Page / prev / next**: `▲` (t=0) / `▼` (t=1) move `setlistPage` ±1 clamped
  to 0..1; `◄` (t=2) / `►` (t=3) run the shared setlist previous/next
  operations (bounded at the ends: no wrap, no box I/O).  Load errors are
  logged and never crash the task; repeated triggers while a load runs are
  ignored, and ticks resume after the awaited load.
* **Right column**: mixer functions (Volume/Pan/Stop/Mute/Solo/Record Arm) are
  ignored in setlist mode (no fader/overlay changes; `mixFn` stays `none`, the
  right column shows its normal available/dim + Send A/B off LEDs).
* **Live refresh**: `refresh_periodic` re-reads the setlist file so browser
  edits (add/remove/reorder/load) update the pad LEDs and `/api/lp/state`
  (`setlistPage`, `setlistActiveId`, `setlistItems: [{id,title}]`) within ~2 s.

### Right column (the hardware's printed mixer functions)

| button | action |
|---|---|
| **Volume** | grid becomes vertical level faders: column = track, height = level 0..1 (8 rows). Tap sets the Zynthian mixer level. |
| **Pan** | grid becomes horizontal balance faders: row = track, columns = left→right balance −1..+1; centre column dim-marked. |
| **Send A / Send B** | unavailable in Zynthian's per-chain mixer — LED off, ignored. |
| **Stop Clip** | bottom row overlays per-track stop triggers (All Sound Off + All Notes Off on that deck's MIDI channel). |
| **Mute** | bottom row overlays mute toggles per track (red when muted). |
| **Solo** | bottom row overlays solo toggles per track (yellow when soloed). |
| **Record Arm** | bottom row **arms that track for the pads** — the armed deck (green = armed, independent of the web UI's focused deck) |

Selecting a mixer function lights it bright and overlays the grid; pressing
the same function again (or any mode button) returns to the grid.  All of
these are real Zynthian mixer commands (`cmd:"mixer"`), so the on-screen
mixer and the Launchpad stay in sync.  They stay on this ctrldev SysEx path:
`libzynmixer` is an in-process DSP library (process-global strips + its own
JACK client), so linking it into the addon cannot control the live mix — see
`docs/platform.md` §1.4.

### LEDs

| meaning | Launchpad X palette |
|---|---|
| off | 0 |
| available / idle | 1 (dim) |
| active mode / selected function / playlight | 21 bright green |
| Session button with mixer active | 9 orange |
| running / Capture | 5 red |
| tracks (stepper + faders + overlays) | track colours 13, 5, 45, 53, 37, 21, 9, 49 (yellow, red, blue, magenta, cyan, green, orange, purple — same as Session clip columns) |
| notes (Note/Custom modes) | 21 |
| setlist: empty slot | 0 |
| setlist: available item | 39 (teal) |
| setlist: active item | 21 (bright green) |
| setlist: held/pressed slot | 3 (white) |
| setlist mode indicator (Session) | 9 (amber) |
| playhead | pulsing white 3 (channel 3) on active cells |
| mute / solo states | 5 red / 13 yellow |

The whole surface is written with **one LED SysEx** (`03h`, 80 static entries
covering every pad + top + right so clearing works); the playhead uses
single-note channel-3 pulsing messages.  The original Launchpad gets the same
state through its per-key velocity bitfield (top-row LEDs are not
individually addressable there).

No text-scroll SysEx is sent (the scrolling "NOTES" marquee was removed).

### Notes / gotchas### Notes / gotchas

* On the X the **DAW port** and the **MIDI port** both carry pad traffic
  depending on the device's own layout (Session vs Note/Custom).  The bridge
  taps **every** capture port, so either physical layout works.
  The Rust service puts the device in Programmer mode for as long as it runs
  (all buttons/pads then arrive on the MIDI port with the mapping above) and
  returns it to Live mode on service exit (`SIGTERM`/`SIGINT`).  The browser
  pads view no longer switches the device mode or writes LEDs.
* Zynthian's built-in Launchpad X ctrldev driver is disabled for our
  Launchpad(s) (ctrldev `lp_own` → `unload_driver(..., disable=True)`) and the
  raw Launchpad input is unrouted from the chain router so pads cannot
  double-trigger; the Rust RT transform emits the intended notes.
* Persisted settings live in `/zynthian/zynthian-my-data/webui-launchpad.json`
  (`padMode` incl. `setlist`, `mixFn`, `armedChan`, `root`, `scale`, `octave`,
  `padPage`, `rollBase`, `setlistPage`), independent of browser localStorage.
* Programmer mode via SysEx disables the device's Setup menu while active;
  that is expected and reverts on Live mode.
* Unknown/unverified: drum-rack mapping mode 2, channel-3 rapid LED update,
  DAW-mode Session layout (we do not use them).
