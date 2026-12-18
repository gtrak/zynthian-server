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
  defaults; a plain click/tap on an existing note (or its tail) toggles it off;
  drag a note body to **translate** it (or the whole selection when the note is
  part of one); drag a note's **right-edge handle** to **resize** its length
  (and the rest of the selection by the same delta). A gesture that crossed a
  cell and returned to its origin is still a drag, not a toggle.
- **Select** — switch via the `draw | select` control (or Ctrl+drag in Draw):
  drag across empty grid space to make a **marquee**; notes whose pitch is in
  the rectangle and whose span overlaps it are selected. A plain click on a
  note in Select mode selects it without deleting; Ctrl/Shift+click a note
  toggles it in the selection in either tool. The Select tool is the
  touch-friendly equivalent of FL's Ctrl modifier.
- **Time ruler** — drag across the ruler to select an inclusive step range;
  notes overlapping that range are selected and the range is the paste anchor
  and duplicate interval (the FL time-selection model).
- **Horizontal zoom** — `− zoom` / `+ zoom` in the roll header (plus
  `PageDown` / `PageUp`) scale the step columns over 50%–200% with a percentage
  readout; the level persists in `seqRollZoom`. **Ctrl+wheel** (and meta+wheel /
  trackpad pinch) over the grid steps the zoom and is captured with
  `preventDefault`, so the browser does not page-zoom. The resize-handle hit
  zone is a percentage of the column so it stays usable at every zoom.
- **Right-click** a note deletes it (or the selection when the clicked note is
  selected); right-click empty space clears the selection. On touch use the
  Delete button.
- **Delete / Backspace** deletes the selection. Unlike FL, Delete with no
  selection is a no-op so the two-step Clear confirmation is still the only
  way to erase a whole lane by accident.
- **Nudge**: arrow keys move the selection one step / semitone; Ctrl+Up/Down
  transposes one octave. Moves clamp inside the lane length and MIDI 0–127.
- Move and resize **preview locally** during the drag (no network chatter or
  undo spam) and commit one atomic `/api/seq/notes` batch on release, so one
  undo restores the whole drag. Pointer-cancel, window blur, view change or
  scene change cancels the preview.
- Touch grids use `touch-action: none`; scroll from the key column or edges as
  before.

### Selection and clipboard

- Toolbar actions mirror the shortcuts: `all`, `none`, `copy`, `cut`, `paste`,
  `dup`, `delete`.
- Copy copies the selected notes (or the whole lane when nothing is selected).
- Cut copies and removes only the selection.
- Paste anchors the clipboard's earliest step at the **time-range start** if a
  ruler range is set, otherwise at the playhead step (step 0 when stopped).
  Notes pasted past the lane end are clipped/dropped.
- Duplicate (Ctrl+B) shifts the selection (or whole lane) right by the time
  range width, or by the selection span when no time range is set.
- Multi-note edits are one atomic batch (one undo snapshot) and collide with
  an existing `(step, pitch)` by replacing it, matching the engine's
  `addNote` replace semantics.

### Transport shortcuts

- **Space** toggles sequencer play/stop anywhere the keyboard is not in a text
  field (FL's global transport binding); repeat key-down events are ignored.
- **Ctrl+H** is panic / all-notes-off (FL's "Stop sound"); the top-bar and
  health-panel Panic buttons remain.
- Enter on a roll cell still toggles that cell from the keyboard; Space is
  reserved for transport (so it no longer toggles a focused roll cell).
- `Escape` closes overlays/dialogs first, then clears a roll selection or time
  range.

### Deliberate differences from FL Studio

| FL Studio | Here | Why |
|---|---|---|
| Ctrl+V pastes at leftmost visible bar | pastes at the ruler time-range start, else playhead | the grid has no horizontal viewport anchor in the model |
| Del with nothing selected deletes all | no-op | Clear already requires a two-step confirm |
| Left click on an existing note selects it in Draw mode | plain click in Draw mode toggles the note off; drag moves it | preserves the existing click-to-toggle roll behaviour alongside drag-move (Select tool / Ctrl+click selects) |
| Free PPQ grid / zoom, slices, glue, slides, ghost notes, colour groups, mute | not implemented | engine is step-grid with note velocity/duration only |
| Shift locks pitch / Ctrl locks timing while dragging | not implemented | step-grid movement is already discrete in both axes |
| Ctrl+Alt resizing from the left | not implemented | keeps note starts fixed (right-edge resize only) |
| Ctrl+right-drag zoom / quick zoom levels | header buttons + PageUp/PageDown + captured Ctrl+wheel / pinch, persisted | touch-friendly controls on both desktop and compact |
| Note properties pop-up / double-click | not implemented | velocity/gate are edited through defaults and the engine metadata |
