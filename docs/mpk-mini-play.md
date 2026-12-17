# Akai MPK mini play — MIDI reference and hardware profile

Verified facts below come from the official Akai documentation committed in
`docs/reference/`; reverse-engineered/observed facts say so explicitly.  Where
the vendor documentation is ambiguous or silent it is marked **NOT VERIFIED**
instead of guessed.

## Sources

| file / page | document | used for |
|---|---|---|
| `docs/reference/MPK-mini-Play-User-Guide-v1.1.pdf` | *MPK Mini Play User Guide* v1.1 (Akai Professional) | panel layout, controls, internal sounds, power/sustain, quick start |
| `docs/reference/MPK-mini-Play-Editor-User-Guide-v1.0.pdf` | *MPK Mini Play Editor User Guide* v1.0 (Akai Professional) | editable controls, default map screenshot, channels, pad notes, knobs, joystick, arpeggiator, favorites |
| `https://www.akaipro.com/mpk-mini-play-mpkminiplay` (legacy product page) | Akai MPK mini Play product/download page | official editor + user guide downloads |
| `https://support.akaipro.com/en/support/solutions/articles/69000798894` | Akai Pro MPK mini Play \| Frequently Asked Questions | default MIDI channels, USB controller mode, internal sounds, favorites, voice count |
| `https://support.akaipro.com/en/support/solutions/articles/69000798941` | Akai Pro MPK Mini Play \| How to use the Editor | editor operations terminology (CC, PC, channels, forks) |
| `https://github.com/sebos69/mpk-mini-play-editor/blob/main/PROTOCOL.md` | reverse-engineered mk3 SysEx protocol (not official) | mk3 default CCs 70–77 (**reverse-engineered, NOT official**) |
| `https://github.com/mungewell/mpd-utils/blob/master/mpk_play.py` | reverse-engineered original preset SysEx decoder (not official) | original model SysEx header `F0 47 00 44 ...` (NOT official; not used as a control dependency) |

PDFs fetched 2026-12-17 from the Akai CDN (URLs recorded in git history of this
file).  The connected test unit enumerates as USB `09e8:0044` (interface name
`MPK mini play`, ALSA card `MPK mini play MIDI 1`); USB IDs are observed facts,
not in the manuals.

---

## 1. Hardware and panel

Original MPK mini play (user guide pp. 5–7, 30):

* 25-note velocity-sensitive mini keybed (C3–C5 at center octave; 10-octave
  range with Octave −/+; pressing both resets the center octave).  The keybed
  range is **NOT VERIFIED** for other firmware/transposition settings; the
  Editor lets you set transpose −12…+12 and octave −4…+4.
* 8 velocity-sensitive drum pads, two banks (Pad Bank A/B) = 16 pad notes.
* 4 assignable 270° knobs, two banks (Knob Bank A/B) = 8 Q-Link knobs.  Knobs
  send a MIDI CC in USB mode; with internal sounds on they control the internal
  synth's filter/amp/FX parameters instead (labels printed on the panel:
  `FILTER / ATTACK`, `RESONANCE / RELEASE`, `REVERB AMT / EQ LOW`,
  `CHORUS AMT / EQ HIGH`).
* 4-axis X-Y joystick: pitch bend and/or CC per axis.
* Arpeggiator (on/off, time division, mode Up/Down/Incl/Excl/Order/Rand,
  octave 0–3, swing 50–64%, latch), Tap Tempo, Note Repeat, Full Level, Sustain
  pedal input (momentary footswitch).
* Display, **Selector Knob**, and buttons **Keys**, **Drums**, **Favorites**,
  **Internal Sounds** (plus Pad Bank A/B and Knob Bank A/B).
* Internal sound engine: 128 keyboard programs, 10 drum kits, 8 favorites
  (User Guide p. 4; FAQ).  Built-in speaker/headphone output; the internal
  speaker is muted when headphones are plugged in (User Guide p. 7).
* Class-compliant USB MIDI (no driver), powered by USB or 3×AA batteries
  (User Guide pp. 4, 7, 30).  Rear switch selects `USB`/`BATT` power.

### Internal sounds vs USB MIDI controller mode

* To play the **internal** sounds, the **Internal Sounds** button must be
  engaged (User Guide p. 4).  In that mode the keys/pads play the internal
  engine and the knobs control internal FX; the internal speaker/headphone out
  is the only audio output (there is no USB audio interface on this model).
* For use with a DAW/software, Akai recommends disabling **Internal Sounds**
  (FAQ; mk3 guide p. 3).  The Play then behaves as a class-compliant USB MIDI
  controller and its keys/pads/knobs send ordinary MIDI over USB.
* **Selector Knob** selects the internal Keys program / Drum kit / menu item
  (User Guide p. 6).  It is **not** listed as an editable control in the
  official Editor (Editor Guide pp. 6–7 show only 8 knobs) and no USB MIDI CC
  or Program Change output is documented for it.  Whether any firmware emits
  an undocumented message is **NOT VERIFIED**.  Zynthian therefore maps its
  instrument-selection role to a regular Q-Link knob (see §3).
* Favorites: 8 slots storing a Keys program, Drums kit and effects knobs;
  recall with Favorites + pad, save with Favorites + Internal Sounds + pad
  (User Guide p. 4).  The Editor saves/loads favorites as `.mpkplay` files.

---

## 2. MIDI mapping (factory / Editor defaults)

### 2.1 Channels

* Keys and knobs/joystick use one channel; pads can use a separate channel
  (FAQ; Editor Guide p. 10).
* FAQ: keys default to **MIDI channel 1**, pads default to **MIDI channel 10**.
  The Editor screenshot (Guide p. 6) shows both channel dropdowns set to `1`,
  so a unit reset to a different firmware/editor state can transmit pads on
  channel 1.  Zynthian's profile treats **channel 1 (0-based 0)** as
  keys/knobs/joystick and **every other channel** as pads, so either factory
  state still plays; only if both are programmed to the same channel can they
  not be routed independently.
* MIDI channel numbers below are 1-based as shown by Akai; the wire nibble is
  0-based.

### 2.2 Pads (Editor Guide p. 6 screenshot)

The Editor shows 16 pad note fields (8 per bank; bottom row = pads 1–4, top
row = pads 5–8):

| bank | bottom row pads 1–4 | top row pads 5–8 |
|---|---|---|
| A | 36 C2, 37 C#2, 38 D2, 39 D#2 | 40 E2, 41 F2, 42 F#2, 43 G2 |
| B | 44 G#2, 45 A2, 46 A#2, 47 B2 | 48 C3, 49 C#3, 50 D3, 51 D#3 |

(Note names use Akai's C2 = MIDI 36 convention.)  Pad notes are configurable
0–127 per pad in the Editor; Pad Bank A/B switches which 8 are active.

### 2.3 Knobs (Editor Guide p. 6 screenshot)

| knob | bank A CC | bank B CC | default min/max | Bank A internal FX | Bank B internal FX |
|---|---|---|---|---|---|
| 1 (Filter/Attack) | 48 | 52 | 0 / 127 | Filter | Attack |
| 2 (Resonance/Release) | 49 | 53 | 0 / 127 | Resonance | Release |
| 3 (Reverb/EQ Low) | 50 | 54 | 0 / 127 | Reverb Amt | EQ Low |
| 4 (Chorus/EQ High) | 51 | 55 | 0 / 127 | Chorus Amt | EQ High |

CC number, min/max, and knob FX assignment are editable per knob (Guide p. 10).
For the **mk3** model, the reverse-engineered web editor protocol lists factory
defaults **CC 70–77** for the same 8 knobs; that is **not** in the official
manuals (mark as reverse-engineered).  Zynthian uses 48–55 for `gen1` units and
70–77 for `mk3` units.

### 2.4 Joystick, keyboard extras, sustain

* X-Y joystick: each axis can be Pitch Bend, Single CC or Dual CC (two CCs
  depending on direction), with editable CC numbers and the shared keybed/
  controls channel (Guide p. 11; FAQ).
* Keyboard: transposition −12…+12 semitones and octave −4…+4, plus the
  hardware Octave −/+ buttons; both reset at the center octave (Guide p. 12;
  User Guide p. 6).
* Arpeggiator: internal/external clock, time division 1/4…1/32T, modes, latch,
  octave range 0–3, swing 50/55/57/59/61/64%, tempo taps 2–4 (Guide pp. 13–14).
  The arpeggiator and Note Repeat generate ordinary MIDI notes on the device;
  Tap Tempo sets the device's internal tempo.  All of this passes through
  Zynthian unchanged.
* Sustain pedal sends sustain (CC 64) on the keys/controls channel.
* Full Level only forces pad velocity to 127; it does not affect the keys
  (FAQ).
* The device has **no** LED/lighting SysEx protocol documented for pads or
  controls; the original editor protocol only replaces favorites/preset data
  and is not used by Zynthian.

---

## 3. Zynthian mapping (hardware-first profile)

The Rust server detects `MPK mini play` (gen1) and `MPK mini play mk3` by their
JACK/ALSA device names and **owns** the device: the ctrldev driver
`mpk_own` unroutes the raw MPK port from ZynMidiRouter and disables any built-in
MPK driver, then the JACK realtime callback applies the profile below with no
browser open.  Replug/hotplug is re-wired automatically.  On a clean service
shutdown `mpk_release` returns the raw port to Zynthian's router.

### 3.1 Input routing

* **Keys/knobs/joystick + sustain** arrive on the keys channel (`1`) and are
  routed to the **keys target**: follow the focused deck by default, or a
  fixed deck selected in More → Devices → MPK mini play.
* **Pads** arrive on any other channel (factory channel `10`, including Bank A
  and Bank B notes) and are routed to the **pads target**: follow the keys
  target by default, or a fixed deck (common: a percussion/drum deck) selected
  in the profile.  Pad note numbers are **not** changed, so drum engines and
  custom Editor pad maps work as programmed.
* Pitch bend, modulation CC, poly/channel aftertouch, sustain and unmapped CCs
  are forwarded on the corresponding target channel.  Arpeggiator, Note Repeat,
  Full Level, Octave, Tap Tempo and the joystick are device-side features and
  simply work through this path.
* No audio is taken from the MPK's built-in speaker/headphone output; turn
  **Internal Sounds OFF** so its internal engine does not double/locally sound
  when using Zynthian.

### 3.2 Q-Link knob actions

Each of the 8 knobs is mapped to a server-side action (persisted in
`webui-mpk.json`; editable in the UI).  Mapped knob CCs are consumed by the
profile (not forwarded to the synth); unmapped (`none`) knobs pass through to
the keys target for Zynthian MIDI learn.

Default mapping:

| knob | CC (gen1 / mk3) | default action | behavior |
|---|---|---|---|
| A1 | 48 / 70 | `presets` | step preset/sound on the focused deck (relative knob; 4 CC units per step) — **the Zynthian instrument/sound selector knob** |
| A2 | 49 / 71 | `focusDeck` | step focused deck (wraps) |
| A3 | 50 / 72 | `rack1` | focused synth parameter 1 (Main page order) |
| A4 | 51 / 73 | `rack2` | focused synth parameter 2 |
| B1 | 52 / 74 | `rack3` | focused synth parameter 3 |
| B2 | 53 / 75 | `rack4` | focused synth parameter 4 |
| B3 | 54 / 76 | `level` | focused deck mixer level |
| B4 | 55 / 77 | `balance` | focused deck mixer balance |

Available actions: `none`, `presets`, `focusDeck`, `rack1`…`rack8`, `level`,
`balance`.  Absolutes map CC `0..127` onto the controller's min/max range
(toggles: ≥64 = max); `level` maps 0..1; `balance` maps −1..+1.  Knob actions
target the **focused deck**.

The hardware **Selector Knob** itself remains internal-only (see §1); because
its menu controls the MPK's own 128 sounds and is not sent over USB, Knob A1
is the Zynthian instrument/preset selector.  (On the mk3, where the internal
engine is also controlled by the Editor, the same mapping applies to its
default CC 70–77.)

### 3.3 Persistence, API and backup

* `GET /api/mpk/state` — live profile snapshot: devices (`name`, `capture`,
  `zmip`, `kind`, `ccs`), `owned`, saved **channel** targets `keysChan` /
  `padsChan` (`null` or 0..15), resolved `keysTarget` / `padsTarget` channels
  and titles, focused deck summary, `knobActions`, `knobCcs`, `knobValues`,
  `lastAction`, and deck list.
* `POST /api/mpk/action` — `set` (`keysChan`/`padsChan`/`knobActions`),
  `preset` (step ±1), `focus` (step ±1), or `cc` (inject a knob CC for
  remote/automation; same path as hardware).  Invalid bodies return 400
  `{"ok":false,"error":...}`; success returns the full state snapshot.
* Settings persist atomically in `/zynthian/zynthian-my-data/webui-mpk.json`
  (`WEBUI_MPK_SETTINGS` test override):
  `{"keysChan":null,"padsChan":null,"knobActions":[...8...]}`.  Targets are
  stable MIDI channels, not deck/chain ids, so they survive deck recovery and
  chain recreation; a fixed channel with no live deck resolves to that channel
  with a null title.  Old `keysDeck`/`padsDeck` files are migrated once by
  resolving the deck id against the live decks and rewriting the file in the
  channel format (including files whose legacy fields were `null`).  The file
  is included in backups; a restore reports it in `restart_required` because
  the running MPK task owns its in-memory settings.

### 3.4 Gotchas

* **Internal Sounds** button ON keeps the device in standalone mode (internal
  sounds; knobs control internal FX instead of assigned CCs).  Turn it OFF for
  Zynthian.
* If a pad produces no sound, check the pads target: default is the focused
  deck; choose a drum/percussion deck's channel as the pads target for
  drum-kit pads.  Channel targets remain valid even if decks are recreated from
  the recovery snapshot.
* The Selector Knob's display/menu and Favorites/Keys/Drums buttons are
  internal-only; the Editor (`.mpkplay` favorites) is a computer-side tool and
  is not required for using the MPK with Zynthian.
* The manual's editor screenshot shows pads channel 1 while the FAQ says pads
  default to channel 10; the profile's "keys channel = 1, any other channel =
  pads" rule tolerates both.  If you reprogram both to the same channel, they
  cannot be split.
* Pad Bank B notes (44–51) overlap keybed notes; routing is by MIDI channel,
  not note range.
* MIDI-channel numbering in Akai's documentation is 1-based; the wire nibble
  is 0-based.
