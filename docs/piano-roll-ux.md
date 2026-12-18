# Piano roll UX reference — FL Studio

Reference used to design the sequencer Roll view, taken from the official
Image-Line FL Studio manual pages:

- [Piano roll](https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/pianoroll.htm)
  (tools, note editing, selecting, moving & resizing notes)
- [Piano roll menu](https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/pianoroll_menu.htm)
  (Edit / Select commands, copy/paste/duplicate semantics)
- [Keyboard shortcuts](https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/basics_shortcuts.htm)
  (transport and Piano roll bindings)

## What FL Studio does

### Tools and pointers

FL Studio separates **Draw (P)** and **Select (E)** tools. In Draw mode the
left mouse button adds a note on empty grid cells, **right-click deletes a
note**, and **Ctrl+drag** makes a selection rectangle even while Draw is
active. Select mode turns a left drag on the grid into a selection rectangle;
clicking a note selects it, and Shift/Ctrl adds or removes notes from the
selection.

The **time ruler** along the top is a second selection surface: Ctrl+click or
double-click and drag along it selects a time range, which selects every note
in that range. Clicking a note and dragging moves it; the **right edge** of a
note is a resize grip (the pointer becomes a double-headed arrow) that changes
the note's length. Both operations apply to the whole selection when several
notes are selected, snap to the grid, and clamp to valid positions. Horizontal
zoom scales the step columns independently of pitch (toolbar zoom controls,
Page Up/Page Down, or Ctrl+right-click drag in FL Studio).

### Selection, copy and paste

The manual's Edit menu is selection-first:

| Action | FL Studio binding | Behaviour |
|---|---|---|
| Select note / rectangle | Ctrl+click / Ctrl+drag, or Select tool | Ctrl+Shift adds to the selection |
| Select all | Ctrl+A | all notes in the Piano roll |
| Deselect all | Ctrl+D | also right-click empty grid |
| Copy / Cut | Ctrl+C / Ctrl+X | copies the selected notes |
| Paste | Ctrl+V | pastes from the clipboard (FL pastes from the leftmost visible bar) |
| Duplicate | Ctrl+B | duplicates the selection (or all notes) to the right; a time selection defines the repeat interval |
| Delete | Del / Backspace | deletes the selected notes (FL deletes all when nothing is selected) |
| Nudge / transpose | Shift+Arrows, Ctrl+Up/Down | moves the selection by grid units / one octave |

### Transport

Global FL Studio transport shortcuts: **Space = Start/Stop Playback**,
Ctrl+Space = Start/Pause, **Ctrl+H = Stop sound (panic)**, R = record.

## Our adaptation

The web Roll view keeps the FL Studio mental model but maps it to the
step-grid engine (one note per step/pitch, integer step grid, no PPQ zoom,
ghost notes, slides, colour groups or velocity lanes yet):

### Tools and gestures

- **Draw** (default) — drag empty cells to paint with the `vel` / `gate`
  defaults; the stroke previews locally and commits as one atomic
  `/api/seq/notes` batch on release. A plain click/tap on an existing note (or
  its tail) **selects** it without deleting; drag a note body to **translate**
  it (or the whole selection when the note is part of one); drag a note's
  **right-edge handle** to **resize** its length (and the rest of the selection
  by the same delta).
  **Right-click** a note erases it immediately; holding the right button and
  dragging across notes erases every note the pointer touches (previewed
  locally, committed as one atomic `/api/seq/notes` batch on release).
  Right-click empty grid clears the selection.
- **Select** — switch via the `draw | select | erase` control (or Ctrl+drag in
  Draw): drag across empty grid space to make a **marquee**; notes whose pitch
  is in the rectangle and whose span overlaps it are selected. A plain click on
  a note selects it without deleting; Ctrl/Shift+click a note toggles it in the
  selection in either tool. The Select tool is the touch-friendly equivalent of
  FL's Ctrl modifier.
- **Erase** — the erase tool turns left-click/drag on notes (or resize handles)
  into the same erase gesture as right-click, for touch and trackpad use.
- **Time ruler** — drag across the ruler to select an inclusive step range;
  notes overlapping that range are selected and the range is the paste anchor
  and duplicate interval (the FL time-selection model).
- **Horizontal zoom** — `− zoom` / `+ zoom` in the roll header (plus
  `PageDown` / `PageUp`) scale the step columns over 50%–200% with a percentage
  readout; the level persists in `seqRollZoom`. **Ctrl+wheel** (and meta+wheel /
  trackpad pinch) over the grid steps the zoom and is captured with
  `preventDefault`, so the browser does not page-zoom. The resize-handle hit
  zone is a percentage of the column so it stays usable at every zoom.
- **Right-click / Erase tool** removes the note (or every note crossed by a
  right-button drag); empty-space right-click clears the selection. On touch
  use the Erase tool or Delete button.
- **Delete / Backspace** deletes the selection. Unlike FL, Delete with no
  selection is a no-op so the two-step Clear confirmation is still the only
  way to erase a whole lane by accident.
- **Nudge**: arrow keys move the selection one step / semitone; Ctrl+Up/Down
  transposes one octave. Moves clamp inside the lane length and MIDI 0–127.
- Paint, move, resize and erase all **preview locally** during the drag (no
  per-cell network chatter or undo spam) and commit one atomic
  `/api/seq/notes` batch on release, so one undo restores the whole gesture.
  Pointer-cancel, window blur, view change or scene change cancels the preview.
- Touch grids use `touch-action: none`; scroll from the key column or edges as
  before. On compact screens the roll tools collapse into one horizontally
  scrollable touch-sized strip so the grid keeps a usable height; the empty
  arrangement controls share a single inline row instead of consuming the rail.

### Selection and clipboard

- Toolbar actions mirror the shortcuts: `all`, `invert`, `none`, `copy`, `cut`,
  `paste`, `dup`, `delete`.
- Copy copies the selected notes (or the whole lane when nothing is selected).
- Cut copies and removes only the selection.
- Paste anchors the clipboard's earliest step at the **time-range start** if a
  ruler range is set, otherwise at the playhead step (step 0 when stopped).
  Notes pasted past the lane end are clipped/dropped.
- Invert (Shift+I) flips the selection across all notes in the lane.
- Duplicate (Ctrl+B) shifts the selection (or whole lane) right by the time
  range width, or by the selection span when no time range is set.
- Multi-note edits are one atomic batch (one undo snapshot) and collide with
  an existing `(step, pitch)` by replacing it, matching the engine's
  `addNote` replace semantics.

### Transport shortcuts

- **Space** toggles sequencer play/stop anywhere the keyboard is not in a text
  field (FL's global transport binding); repeat key-down events are ignored.
  While a take is recording, Space saves/finalizes the recorded notes and
  leaves transport playing (the same action as `■ stop`).
- **Ctrl+H** is panic / all-notes-off (FL's "Stop sound"); the top-bar and
  health-panel Panic buttons remain.
- **R** toggles sequencer recording while the Seq workspace is active
  (FL's global Record binding); repeat key-down events are ignored.
- **Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y** undo/redo the focused lane while on the Seq
  workspace.
- Enter on a roll cell still toggles that cell from the keyboard; Space is
  reserved for transport (so it no longer toggles a focused roll cell).
- `Escape` closes overlays/dialogs first, then clears a roll selection or time
  range.

### Recording from a keyboard

- **Arm / save** — click `● rec` or press **R** in `#/seq` while the roll or
  steps view is active. The take records into the selected scene; `■ stop`,
  R again, or **Space while recording** saves/finalizes the recorded notes and
  leaves transport playing, while `cancel` discards it.
- **Keyboard sources** — play the routed hardware MIDI keyboard (or Launchpad
  / MPK notes routed to a live deck channel), or use the computer keyboard
  (`a w s e d f t g y h u j k o l p`; `z`/`x` shift octave) while the Seq
  workspace is open. Input is captured at the engine's MIDI output, so every
  source lands on the same deck channels.
- **Quantize grid** — the `grid` selector chooses `¼ step`, `½ step`, `step`,
  `2 steps`, `3 steps`, `beat`, `6 steps`, `2 beats`, or `bar`
  (0.25/0.5/1/2/3/4/6/8/16 engine steps). The sub-step grids provide 1/64 and
  1/32-note quantization via engine note offsets. Recorded note **starts and
  durations** snap to that grid: start rounds to the nearest grid line, wraps
  into the lane, and keeps a fractional offset when the grid is finer than one
  step; end also rounds to a grid line with a minimum one grid unit (fractional
  for sub-step grids), so every recorded note aligns to the quantize grid and
  its duration is a grid multiple. Fractional notes render as partial fills
  inside their roll cells. Count-in bars only gate input; timestamps stay
  aligned with the running transport playhead.
- **Client-side clock & live preview** — the roll playhead is animated
  client-side: `/api/seq/playhead` supplies a fractional step + tempo +
  steps-per-beat, which anchors a local `performance.now()` clock; a
  requestAnimationFrame overlay moves the cursor smoothly between sparse syncs.
  High-RTT/jittery polls do not re-anchor, small phase corrections are slewed
  rather than snapped, and the cursor subtracts the browser monitor's stable
  output latency (jitter target + base + device latency) so it matches the
  audible beat. Browser keyboard/pointer notes use the same latency-compensated
  clock for note-on/off timestamps and grid quantization, so quantized preview
  cells (including held notes) appear immediately and stay aligned with the
  visible cursor. On stop the client sends its notes with the request; the
  server merges them with hardware-captured notes and commits one undoable
  take. Hardware/routed MIDI remains server-captured and reported through the
  status preview. Held notes are finalized at stop/CC/blur instead of being
  dropped.
- **Overdub / replace and undo** — takes overdub by default (or clear the lane
  first / use the API `replace` flag); each finalized take is one undoable
  engine snapshot.

### Deliberate differences from FL Studio

| FL Studio | Here | Why |
|---|---|---|
| Ctrl+V pastes at leftmost visible bar | pastes at the ruler time-range start, else playhead | the grid has no horizontal viewport anchor in the model |
| Del with nothing selected deletes all | no-op | Clear already requires a two-step confirm |
| Free PPQ input quantize (start only, snap none/line/cell) | record grid snaps both start and duration, with sub-step (¼/½ step) grids via engine note offsets | engine events use integer step positions plus a fractional offset |
| Free PPQ grid / zoom, slices, glue, slides, ghost notes, colour groups, mute | not implemented | engine is step-grid with note velocity/duration only |
| Shift locks pitch / Ctrl locks timing while dragging | not implemented | step-grid movement is already discrete in both axes |
| Ctrl+Alt resizing from the left | not implemented | keeps note starts fixed (right-edge resize only) |
| Ctrl+right-drag zoom / quick zoom levels | header buttons + PageUp/PageDown + captured Ctrl+wheel / pinch, persisted | touch-friendly controls on both desktop and compact |
| Note properties pop-up / double-click | not implemented | velocity/gate are edited through defaults and the engine metadata |
