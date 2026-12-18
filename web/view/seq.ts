// Pure view builder for the sequencer workspace: transport toolbar, timing
// drawer, scene rail and the full-size step/roll editor.

import type { Html } from "effect/ui/html"
import type { AppModel, Deck, SeqLane, SeqSceneSummary } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { focusDeck, decksOf, deckTitle } from "../core/decks.js"
import { deckChannel, isWhite, noteLabel } from "../core/pitch.js"
import {
  MAX_ARRANGEMENT_REPEATS,
  SEQ_HINT,
  SEQ_RECORD_COUNTIN_CHOICES,
  SEQ_RECORD_QUANTIZE_CHOICES,
  SEQ_ROLL_HINT,
  laneForDeck,
  noteCovering,
  noteOffset,
  notesAt,
  noteSpan,
  seqArrangementStatusText,
  seqLaneNotes,
  seqRecordClientPreview,
  seqLengthChoices,
  seqRecordStatusText,
  seqTimingFieldText,
  stepsFor,
} from "../core/sequencer.js"
import {
  SEQ_ROLL_DURATIONS,
  SEQ_ROLL_ZOOMS,
  seqRollStepPx,
  seqRollZoomPercent,
} from "../core/prefs.js"
import { isCompactViewport } from "../core/navigation.js"
import { monitorPlaybackLatencyMs } from "../core/monitor.js"
import { FocusInputMount } from "../mounts/focus.js"
import { RollDragMount, SeqPlayheadMount, rollEventToMessage } from "../mounts/roll.js"
import { Mount } from "effect/ui"

type H = Html.H<AppMessage>

const rollKeyLabel = (n: number): string => (n % 12 === 0 ? `C${Math.floor(n / 12) - 1}` : noteLabel(n).slice(0, -1))

const METRONOME_MODES: ReadonlyArray<readonly [string, string]> = [
  ["0", "off"],
  ["1", "transport"],
  ["2", "on"],
  ["3", "intro"],
  ["4", "no peep"],
  ["5", "silent"],
]
const QUANTIZE_CHOICES: ReadonlyArray<number> = [0, 1, 2, 3, 4, 6, 8, 16]
const RECORD_COUNTIN_LABELS: Readonly<Record<number, string>> = {
  0: "0 bars",
  1: "1 bar",
  2: "2 bars",
  4: "4 bars",
}
const RECORD_QUANTIZE_LABELS: Readonly<Record<number, string>> = {
  0.25: "¼ step",
  0.5: "½ step",
  1: "step",
  2: "2 steps",
  3: "3 steps",
  4: "beat",
  6: "6 steps",
  8: "2 beats",
  16: "bar",
}

/** The scene rail always includes the legacy scene 0 fallback before the list loads. */
const sceneListOf = (model: AppModel): ReadonlyArray<SeqSceneSummary> =>
  model.seq.scenes.length > 0
    ? model.seq.scenes
    : [{ index: 0, name: "Scene 1", playing: model.seq.playing }]

const timingPanel = (h: H, model: AppModel) => {
  const timing = model.seq.timing
  const quantizeChoices = QUANTIZE_CHOICES.includes(timing.quantize)
    ? QUANTIZE_CHOICES
    : [...QUANTIZE_CHOICES, timing.quantize].sort((a, b) => a - b)
  const modeText = seqTimingFieldText(model.seq, "metronomeMode")
  const quantizeText = seqTimingFieldText(model.seq, "quantize")
  const numberInput = (
    id: string,
    field: "metronomeVolume" | "swingAmount" | "swingDiv",
    min: string,
    max: string,
    step: string,
    title: string,
  ) =>
    h.input
      .id(id)
      .attrs({ type: "number", min, max, step, title, inputmode: "decimal" })
      .value(seqTimingFieldText(model.seq, field))
      .on("input", ({ value }) => AppMessage.UpdatedSeqTimingDraft({ field, value }))
      .on("change", ({ value }) => AppMessage.UpdatedSeqTiming({ field, value }))
  return h.div
    .id("seq-timing")
    .class("seq-timing", !model.seqTimingOpen && "hidden")
    .children(
      h.label.class("seq-field").children(
        "metro ",
        h.select
          .id("seq-met-mode")
          .attrs({ title: "metronome mode" })
          .value(modeText)
          .on("change", ({ value }) =>
            AppMessage.UpdatedSeqTiming({ field: "metronomeMode", value }),
          )
          .children(
            METRONOME_MODES.map(([value, label]) =>
              h.option.attrs({ value }).selected(value === modeText).children(label),
            ),
          ),
      ),
      h.label.class("seq-field").children(
        "vol ",
        numberInput("seq-met-vol", "metronomeVolume", "0", "1", "0.05", "metronome volume"),
      ),
      h.label.class("seq-field").children(
        "swing ",
        numberInput("seq-swing", "swingAmount", "0", "1", "0.05", "swing amount"),
      ),
      h.label.class("seq-field").children(
        "div ",
        numberInput("seq-swing-div", "swingDiv", "1", "16", "1", "swing division"),
      ),
      h.label.class("seq-field").children(
        "quantize ",
        h.select
          .id("seq-quantize")
          .attrs({ title: "quantize" })
          .value(quantizeText)
          .on("change", ({ value }) =>
            AppMessage.UpdatedSeqTiming({ field: "quantize", value }),
          )
          .children(
            quantizeChoices.map((n) =>
              h.option
                .attrs({ value: String(n) })
                .selected(String(n) === quantizeText)
                .children(n === 0 ? "off" : String(n)),
            ),
          ),
      ),
    )
}

const toolbar = (
  h: H,
  model: AppModel,
  focus: Deck | null,
  steps: number,
  choices: ReadonlyArray<number>,
) => {
  const busy = model.seq.scenesBusy
  const busyOrPending = busy || model.seq.pending > 0
  const canUndo = focus !== null && !busyOrPending
  const roll = model.seqView === "roll"
  const clearTitle = roll
    ? model.seqClearArmed
      ? "confirm clear deck (tap again)"
      : "clear deck pattern"
    : model.seqClearArmed
      ? "confirm clear (tap again)"
      : "clear pattern"
  const clearAria = roll
    ? model.seqClearArmed
      ? "confirm clear deck"
      : "clear deck"
    : model.seqClearArmed
      ? "confirm clear"
      : "clear pattern"
  const clearText = roll
    ? model.seqClearArmed
      ? "confirm clear deck?"
      : "clear deck"
    : model.seqClearArmed
      ? "confirm clear?"
      : "clear"
  const hint = roll ? SEQ_ROLL_HINT : SEQ_HINT
  return h.header.class("seq-toolbar").children(
    h.button
      .id("seq-close")
      .class("btn")
      .attrs({ type: "button", title: "back to play", "aria-label": "Close sequence workspace" })
      .on("click", () => AppMessage.ClickedNavTab({ tab: "play" }))
      .children("← back"),
    h.button
      .id("seq-play")
      .class("btn", model.seq.playing && "on")
      .attrs({ type: "button", title: "play/stop" })
      .on("click", () => AppMessage.ClickedSeqPlay())
      .children(model.seq.playing ? "■" : "▶"),
    h.label.class("bpm").children(
      "bpm ",
      h.input
        .id("seq-bpm")
        .attrs({ type: "number", min: "30", max: "300", step: "1" })
        .value(model.seq.tempoDraft ?? String(model.seq.tempo))
        .on("input", ({ value }) => AppMessage.UpdatedSeqTempoDraft({ value }))
        .on("change", ({ value }) => AppMessage.UpdatedSeqTempo({ value })),
    ),
    h.label.class("bpm").children(
      "steps ",
      h.select
        .id("seq-len")
        .value(String(focus !== null ? steps : model.seq.length))
        .on("change", ({ value }) => AppMessage.UpdatedSeqLength({ steps: Number(value) }))
        .children(
          choices.map((n) =>
            h.option
              .attrs({ value: String(n) })
              .selected(n === (focus !== null ? steps : model.seq.length))
              .children(String(n)),
          ),
        ),
    ),
    h.div
      .class("seg seq-views")
      .attrs({ role: "tablist", "aria-label": "Sequencer view" })
      .children(
        h.button
          .id("seq-steps-btn")
          .class("tab", model.seqView !== "roll" && "on")
          .attrs({
            type: "button",
            role: "tab",
            "aria-selected": `${model.seqView !== "roll"}`,
          })
          .on("click", () => AppMessage.ClickedSeqView({ view: "steps" }))
          .children("Steps"),
        h.button
          .id("seq-roll-btn")
          .class("tab", model.seqView === "roll" && "on")
          .attrs({
            type: "button",
            role: "tab",
            "aria-selected": `${model.seqView === "roll"}`,
            title: "piano roll (focused deck)",
          })
          .on("click", () => AppMessage.ClickedSeqView({ view: "roll" }))
          .children("Roll"),
      ),
    h.button
      .id("seq-undo")
      .class("btn tiny")
      .attrs({ type: "button", title: "undo on the focused deck" })
      .disabled(!canUndo)
      .on("click", () => AppMessage.ClickedSeqUndo())
      .children("undo"),
    h.button
      .id("seq-redo")
      .class("btn tiny")
      .attrs({ type: "button", title: "redo on the focused deck" })
      .disabled(!canUndo)
      .on("click", () => AppMessage.ClickedSeqRedo())
      .children("redo"),
    h.button
      .id("seq-clear")
      .class("btn", model.seqClearArmed && "danger")
      .attrs({
        type: "button",
        title: clearTitle,
        "aria-label": clearAria,
      })
      .on("click", () => AppMessage.ClickedSeqClear())
      .children(clearText),
    h.button
      .id("seq-timing-btn")
      .class("btn", model.seqTimingOpen && "on")
      .attrs({ type: "button", title: "timing controls" })
      .on("click", () => AppMessage.ClickedSeqTimingButton())
      .children("timing"),
    recordControls(h, model),
    h.span
      .id("seq-hint")
      .class("hint", model.seq.error !== null && "seq-hint-err")
      .children(model.seq.error !== null ? `engine unavailable — ${model.seq.error}` : hint),
  )
}

const recordControls = (h: H, model: AppModel) => {
  const record = model.seq.record
  const recording = record.recording
  const pending = record.pending > 0
  const locked = pending || model.seq.scenesBusy
  const countInValues = SEQ_RECORD_COUNTIN_CHOICES.includes(record.countIn)
    ? SEQ_RECORD_COUNTIN_CHOICES
    : [...SEQ_RECORD_COUNTIN_CHOICES, record.countIn].sort((a, b) => a - b)
  const quantizeValues = SEQ_RECORD_QUANTIZE_CHOICES.includes(record.quantize)
    ? SEQ_RECORD_QUANTIZE_CHOICES
    : [...SEQ_RECORD_QUANTIZE_CHOICES, record.quantize].sort((a, b) => a - b)
  const countText = String(record.countIn)
  const quantizeText = String(record.quantize)
  return h.div.class("seq-record").children(
    h.button
      .id("seq-record")
      .class("btn", recording && "on")
      .attrs({
        type: "button",
        title: recording
          ? "save recorded notes and stop recording (Space; playback continues)"
          : "record keys or MIDI into this scene, quantized to the selected grid (R)",
        "aria-label": recording
          ? "save recorded notes and stop recording (Space; playback continues)"
          : "record keys or MIDI into this scene, quantized to the selected grid (R)",
        "aria-pressed": `${recording}`,
      })
      .disabled(locked || (!recording && model.seq.arrangement.playing))
      .on("click", () => AppMessage.ClickedSeqRecord())
      .children(recording ? "■ stop" : "● rec"),
    h.button
      .id("seq-record-cancel")
      .class("btn tiny", !recording && "hidden")
      .attrs({ type: "button", title: "discard the current take" })
      .disabled(!recording || pending)
      .on("click", () => AppMessage.ClickedSeqRecordCancel())
      .children("cancel"),
    h.label.class("bpm seq-rec-field").children(
      "count-in ",
      h.select
        .id("seq-record-countin")
        .attrs({ title: "count-in bars before recording starts" })
        .value(countText)
        .disabled(recording || pending)
        .on("change", ({ value }) => AppMessage.UpdatedSeqRecordCountIn({ value }))
        .children(
          countInValues.map((value) =>
            h.option
              .attrs({ value: String(value) })
              .selected(String(value) === countText)
              .children(RECORD_COUNTIN_LABELS[value] ?? `${value} bars`),
          ),
        ),
    ),
    h.label.class("bpm seq-rec-field").children(
      "grid ",
      h.select
        .id("seq-record-quantize")
        .attrs({
          title:
            "record quantize grid (¼/½ step = 1/64 / 1/32 note at 4 steps/beat)",
        })
        .value(quantizeText)
        .disabled(recording || pending)
        .on("change", ({ value }) => AppMessage.UpdatedSeqRecordQuantize({ value }))
        .children(
          quantizeValues.map((value) =>
            h.option
              .attrs({ value: String(value) })
              .selected(String(value) === quantizeText)
              .children(RECORD_QUANTIZE_LABELS[value] ?? String(value)),
          ),
        ),
    ),
    h.span
      .id("seq-record-status")
      .class("seq-rec-status", record.error !== null && "err")
      .children(seqRecordStatusText(record)),
  )
}

const sceneBar = (h: H, model: AppModel) => {
  const scenes = sceneListOf(model)
  const busy = model.seq.scenesBusy
  const recording = model.seq.record.recording
  const sceneLoading = model.seq.sceneLoading
  const busyOrPending = busy || model.seq.pending > 0 || recording
  // Scene loads keep the cards tappable so rapid taps can queue the latest
  // scene; other busy mutations and pending edits keep them disabled.
  const cardsDisabled = model.seq.pending > 0 || recording || (busy && !sceneLoading)
  const selected = model.seqScene
  const playing = model.seq.playing
  const selectedScene = scenes.find((s) => s.index === selected)
  const selectedName = selectedScene?.name ?? `Scene ${selected + 1}`
  const status = model.seq.sceneError ?? model.seq.sceneNotice
  const dialogNodes: unknown[] = []
  if (model.seqSceneDialog._tag === "Rename") {
    const dialog = model.seqSceneDialog
    dialogNodes.push(
      h.div.class("seq-scene-dialog").children(
        h.input
          .id("seq-scene-rename-input")
          .attrs({
            type: "text",
            placeholder: "scene name",
            "aria-label": "scene name",
            autofocus: "",
            maxlength: "64",
            autocomplete: "off",
          })
          .onMount(FocusInputMount({}))
          .value(dialog.value)
          .on("input", ({ value }) => AppMessage.UpdatedSeqSceneRename({ value }))
          .on(
            "keydown",
            ({ key }) =>
              key === "Enter"
                ? AppMessage.ClickedSeqSceneRenameSave()
                : key === "Escape"
                  ? AppMessage.ClickedSeqSceneRenameCancel()
                  : undefined,
            { preventDefault: true },
          ),
        h.button
          .id("seq-scene-rename-save")
          .class("btn tiny on")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedSeqSceneRenameSave())
          .children("save"),
        h.button
          .id("seq-scene-rename-cancel")
          .class("btn tiny")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedSeqSceneRenameCancel())
          .children("cancel"),
        dialog.error !== null
          ? h.span.id("seq-scene-rename-error").class("seq-scene-error").children(dialog.error)
          : null,
      ),
    )
  }
  if (model.seqSceneDialog._tag === "ConfirmRemove") {
    dialogNodes.push(
      h.div.class("seq-scene-dialog").children(
        h.span.class("seq-scene-confirm").children(`remove “${selectedName}”?`),
        h.button
          .id("seq-scene-remove-confirm")
          .class("btn tiny danger")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedSeqSceneRemoveConfirm())
          .children("remove"),
        h.button
          .id("seq-scene-remove-cancel")
          .class("btn tiny")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedSeqSceneRemoveCancel())
          .children("cancel"),
      ),
    )
  }
  if (status !== null) {
    dialogNodes.push(
      h.span
        .id("seq-scene-status")
        .class("seq-scene-status", model.seq.sceneError !== null && "err")
        .children(status),
    )
  }
  const cards = scenes.map((scene) => {
    const active = scene.index === selected
    const scenePlaying = active ? playing : scene.playing
    const recordingHere = recording && model.seq.record.phrase === scene.index
    return h.button
      .class("seq-scene", active && "on", scenePlaying && "playing", recordingHere && "recording")
      .attrs({
        type: "button",
        role: "tab",
        "data-scene": String(scene.index),
        "aria-selected": `${active}`,
        title: `scene ${scene.index + 1}: ${scene.name}${recordingHere ? " (recording)" : ""}`,
      })
      .disabled(cardsDisabled)
      .on("click", () => AppMessage.ClickedSeqScene({ index: scene.index }))
      .children(
        h.span.class("seq-scene-index").children(String(scene.index + 1)),
        h.span.class("seq-scene-name").children(scene.name),
        recordingHere
          ? h.span
              .class("seq-scene-rec-ind")
              .attrs({ "aria-label": "recording" })
              .children("● REC")
          : scenePlaying
            ? h.span.class("seq-scene-play-ind").attrs({ "aria-label": "playing" }).children("▶")
            : null,
      )
  })
  return h.div.id("seq-scenes").class("seq-scenes").children(
    h.div.class("seq-rail-head").children(
      h.span.class("seq-rail-title").children("Scenes"),
      h.span.class("spacer"),
      h.button
        .id("seq-scenes-refresh")
        .class("btn tiny")
        .attrs({ type: "button", title: "refresh scenes and timing", "aria-label": "refresh scenes and timing" })
        .disabled(busy)
        .on("click", () => AppMessage.ClickedSeqSceneRefresh())
        .children("↻"),
    ),
    h.div
      .class("seq-scene-list")
      .attrs({
        role: "tablist",
        "aria-label": "Scenes",
        "aria-busy": sceneLoading ? "true" : undefined,
      })
      .children(...(cards as never[])),
    h.div.class("seq-scene-actions").children(
      h.button
        .id("seq-scene-add")
        .class("btn tiny")
        .attrs({ type: "button", title: "add scene" })
        .disabled(busyOrPending)
        .on("click", () => AppMessage.ClickedSeqSceneAdd())
        .children("＋"),
      h.button
        .id("seq-scene-dup")
        .class("btn tiny")
        .attrs({ type: "button", title: "duplicate selected scene" })
        .disabled(busyOrPending)
        .on("click", () => AppMessage.ClickedSeqSceneDuplicate())
        .children("dup"),
      h.button
        .id("seq-scene-rename")
        .class("btn tiny")
        .attrs({ type: "button", title: "rename selected scene" })
        .disabled(busy)
        .on("click", () => AppMessage.ClickedSeqSceneRename())
        .children("rename"),
      h.button
        .id("seq-scene-remove")
        .class("btn tiny danger")
        .attrs({ type: "button", title: "remove selected scene" })
        .disabled(busy || model.seq.pending > 0 || selected === 0)
        .on("click", () => AppMessage.ClickedSeqSceneRemove())
        .children("remove"),
      h.button
        .id("seq-scene-play")
        .class("btn tiny", playing && "on")
        .attrs({
          type: "button",
          title: playing ? "stop selected scene" : "play selected scene",
          "aria-label": playing ? "stop selected scene" : "play selected scene",
        })
        .disabled(busy)
        .on("click", () => AppMessage.ClickedSeqScenePlay())
        .children(playing ? "■" : "▶"),
    ),
    ...(dialogNodes as never[]),
  )
}

const arrangementPanel = (h: H, model: AppModel) => {
  const arrangement = model.seq.arrangement
  const scenes = sceneListOf(model)
  const playing = arrangement.playing
  const pending = arrangement.pending > 0
  const locked = playing || pending
  const full = arrangement.items.length >= 32
  const recordBusy = model.seq.record.recording
  const rows = arrangement.items.map((item, index) => {
    const current = playing && arrangement.currentIndex === index
    const sceneOptions = scenes.some((s) => s.index === item.phrase)
      ? scenes
      : [...scenes, { index: item.phrase, name: `Scene ${item.phrase + 1}`, playing: false }].sort(
          (a, b) => a.index - b.index,
        )
    return h.div
      .class("seq-arr-row", current && "on", current && "playing")
      .attrs({ "data-arr-index": String(index) })
      .children(
        h.span.class("seq-arr-num").children(String(index + 1)),
        h.select
          .class("seq-arr-scene")
          .attrs({ title: "arrangement scene" })
          .value(String(item.phrase))
          .disabled(locked)
          .on("change", ({ value }) =>
            AppMessage.UpdatedSeqArrScene({ index, value }),
          )
          .children(
            sceneOptions.map((scene) =>
              h.option
                .attrs({ value: String(scene.index) })
                .selected(scene.index === item.phrase)
                .children(scene.name),
            ),
          ),
        h.input
          .class("seq-arr-repeats")
          .attrs({
            type: "number",
            min: "1",
            max: String(MAX_ARRANGEMENT_REPEATS),
            step: "1",
            title: "repeats",
          })
          .value(String(item.repeats))
          .disabled(locked)
          .on("change", ({ value }) =>
            AppMessage.UpdatedSeqArrRepeats({ index, value }),
          ),
        h.button
          .class("btn tiny seq-arr-up")
          .attrs({ type: "button", title: "move up", "aria-label": "Move arrangement item up" })
          .disabled(locked || index === 0)
          .on("click", () => AppMessage.ClickedSeqArrMove({ index, delta: -1 }))
          .children("↑"),
        h.button
          .class("btn tiny seq-arr-down")
          .attrs({
            type: "button",
            title: "move down",
            "aria-label": "Move arrangement item down",
          })
          .disabled(locked || index === arrangement.items.length - 1)
          .on("click", () => AppMessage.ClickedSeqArrMove({ index, delta: 1 }))
          .children("↓"),
        h.button
          .class("btn tiny danger seq-arr-remove")
          .attrs({ type: "button", title: "remove item", "aria-label": "Remove arrangement item" })
          .disabled(locked)
          .on("click", () => AppMessage.ClickedSeqArrRemove({ index }))
          .children("✕"),
      )
  })
  return h.div.id("seq-arrangement").class("seq-arrangement", arrangement.items.length === 0 && "seq-arr-empty").children(
    h.div.class("seq-rail-head").children(
      h.span.class("seq-rail-title").children("Arrangement"),
      h.span.class("spacer"),
      h.button
        .id("seq-arr-play")
        .class("btn tiny", playing && "on")
        .attrs({ type: "button", title: "play arrangement", "aria-label": "Play arrangement" })
        .disabled(playing || pending || arrangement.items.length === 0 || recordBusy)
        .on("click", () => AppMessage.ClickedSeqArrPlay())
        .children("▶"),
      h.button
        .id("seq-arr-stop")
        .class("btn tiny")
        .attrs({ type: "button", title: "stop arrangement", "aria-label": "Stop arrangement" })
        .disabled(!playing || pending)
        .on("click", () => AppMessage.ClickedSeqArrStop())
        .children("■"),
      h.button
        .id("seq-arr-add")
        .class("btn tiny")
        .attrs({ type: "button", title: "add arrangement item", "aria-label": "Add arrangement item" })
        .disabled(locked || full || recordBusy)
        .on("click", () => AppMessage.ClickedSeqArrAdd())
        .children("＋"),
    ),
    h.label.class("seq-arr-loop").children(
      h.input
        .id("seq-arr-loop")
        .attrs({ type: "checkbox", title: "loop the arrangement" })
        .checked(arrangement.loop)
        .disabled(playing)
        .on("change", ({ checked }) => AppMessage.UpdatedSeqArrLoop({ loop: checked })),
      " loop",
    ),
    h.div
      .id("seq-arr-list")
      .class("seq-arr-list")
      .attrs({ role: "list" })
      .children(...(rows as never[])),
    h.span
      .id("seq-arr-status")
      .class("seq-arr-status", arrangement.error !== null && "err")
      .children(seqArrangementStatusText(arrangement)),
  )
}

const rollTools = (h: H, model: AppModel, low: number, high: number, lane: SeqLane) => {
  const durations = SEQ_ROLL_DURATIONS.includes(model.seq.rollDuration)
    ? SEQ_ROLL_DURATIONS
    : [...SEQ_ROLL_DURATIONS, model.seq.rollDuration].sort((a, b) => a - b)
  const durationText = String(model.seq.rollDuration)
  const hasNotes = seqLaneNotes(lane).length > 0
  const hasSelection = model.seq.rollSelection.length > 0
  const hasClipboard = model.seq.rollClipboard.length > 0
  const tool = model.seq.rollTool
  const draw = tool === "draw"
  const select = tool === "select"
  const erase = tool === "erase"
  const zoomPct = seqRollZoomPercent(model.seq.rollZoom)
  return h.div.class("seq-roll-tools").children(
    h.div
      .class("seg seq-roll-modes")
      .attrs({ role: "group", "aria-label": "Piano roll tool" })
      .children(
        h.button
          .id("seq-roll-draw")
          .class("tab", draw && "on")
          .attrs({
            type: "button",
            title: "draw tool: paint empty cells, drag notes to move, drag a note edge to resize",
            "aria-pressed": `${draw}`,
          })
          .on("click", () => AppMessage.ClickedSeqRollTool({ tool: "draw" }))
          .children("draw"),
        h.button
          .id("seq-roll-select")
          .class("tab", select && "on")
          .attrs({
            type: "button",
            title: "select tool: click notes or drag a marquee",
            "aria-pressed": `${select}`,
          })
          .on("click", () => AppMessage.ClickedSeqRollTool({ tool: "select" }))
          .children("select"),
        h.button
          .id("seq-roll-erase")
          .class("tab", erase && "on")
          .attrs({
            type: "button",
            title: "erase tool: click or drag notes to remove (right-click erases in any tool)",
            "aria-pressed": `${erase}`,
          })
          .on("click", () => AppMessage.ClickedSeqRollTool({ tool: "erase" }))
          .children("erase"),
      ),
    h.div.class("seq-roll-actions").children(
      h.button
        .id("seq-roll-select-all")
        .class("btn tiny")
        .attrs({ type: "button", title: "select all notes (ctrl+a)", "aria-label": "select all notes" })
        .disabled(!hasNotes)
        .on("click", () => AppMessage.ClickedSeqRollSelectAll())
        .children("all"),
      h.button
        .id("seq-roll-invert")
        .class("btn tiny")
        .attrs({ type: "button", title: "invert selection (shift+i)", "aria-label": "invert selection" })
        .disabled(!hasNotes)
        .on("click", () => AppMessage.ClickedSeqRollInvertSelection())
        .children("invert"),
      h.button
        .id("seq-roll-deselect")
        .class("btn tiny")
        .attrs({ type: "button", title: "clear selection (ctrl+d / esc)", "aria-label": "clear selection" })
        .disabled(!hasSelection && model.seq.rollTimeRange === null)
        .on("click", () => AppMessage.ClickedSeqRollClearSelection())
        .children("none"),
      h.button
        .id("seq-roll-copy")
        .class("btn tiny")
        .attrs({ type: "button", title: "copy selection (ctrl+c)", "aria-label": "copy notes" })
        .disabled(!hasNotes)
        .on("click", () => AppMessage.ClickedSeqRollCopy())
        .children("copy"),
      h.button
        .id("seq-roll-cut")
        .class("btn tiny")
        .attrs({ type: "button", title: "cut selection (ctrl+x)", "aria-label": "cut notes" })
        .disabled(!hasSelection)
        .on("click", () => AppMessage.ClickedSeqRollCut())
        .children("cut"),
      h.button
        .id("seq-roll-paste")
        .class("btn tiny")
        .attrs({ type: "button", title: "paste at the time range start or playhead (ctrl+v)", "aria-label": "paste notes" })
        .disabled(!hasClipboard)
        .on("click", () => AppMessage.ClickedSeqRollPaste())
        .children("paste"),
      h.button
        .id("seq-roll-duplicate")
        .class("btn tiny")
        .attrs({ type: "button", title: "duplicate selection to the right (ctrl+b)", "aria-label": "duplicate notes" })
        .disabled(!hasNotes)
        .on("click", () => AppMessage.ClickedSeqRollDuplicate())
        .children("dup"),
      h.button
        .id("seq-roll-delete")
        .class("btn tiny danger")
        .attrs({ type: "button", title: "delete selected notes (del)", "aria-label": "delete selected notes" })
        .disabled(!hasSelection)
        .on("click", () => AppMessage.ClickedSeqRollDelete())
        .children("delete"),
    ),
    h.button
      .id("seq-roll-oct-down")
      .class("btn tiny")
      .attrs({ type: "button", title: "pitch octave down", "aria-label": "pitch octave down" })
      .on("click", () => AppMessage.ClickedOctaveShift({ delta: -12 }))
      .children("− oct"),
    h.span
      .id("seq-roll-range")
      .class("seq-roll-range")
      .children(`${noteLabel(low)}–${noteLabel(high)}`),
    h.button
      .id("seq-roll-oct-up")
      .class("btn tiny")
      .attrs({ type: "button", title: "pitch octave up", "aria-label": "pitch octave up" })
      .on("click", () => AppMessage.ClickedOctaveShift({ delta: 12 }))
      .children("+ oct"),
    h.button
      .id("seq-roll-zoom-out")
      .class("btn tiny")
      .attrs({
        type: "button",
        title: "zoom out horizontally (page down)",
        "aria-label": "zoom out horizontally",
      })
      .disabled(model.seq.rollZoom <= 0)
      .on("click", () => AppMessage.ClickedSeqRollZoom({ delta: -1 }))
      .children("− zoom"),
    h.span
      .id("seq-roll-zoom")
      .class("seq-roll-range")
      .attrs({ title: "horizontal zoom" })
      .children(zoomPct),
    h.button
      .id("seq-roll-zoom-in")
      .class("btn tiny")
      .attrs({
        type: "button",
        title: "zoom in horizontally (page up)",
        "aria-label": "zoom in horizontally",
      })
      .disabled(model.seq.rollZoom >= SEQ_ROLL_ZOOMS.length - 1)
      .on("click", () => AppMessage.ClickedSeqRollZoom({ delta: 1 }))
      .children("+ zoom"),
    h.label.class("seq-roll-field").children(
      "vel ",
      h.input
        .id("seq-roll-velocity")
        .attrs({
          type: "number",
          min: "1",
          max: "127",
          step: "1",
          title: "velocity for new notes",
          "aria-label": "note velocity",
          inputmode: "numeric",
        })
        .value(String(model.seq.rollVelocity))
        .on("input", ({ value }) => AppMessage.UpdatedSeqRollVelocity({ value }))
        .on("change", ({ value }) => AppMessage.UpdatedSeqRollVelocity({ value })),
    ),
    h.label.class("seq-roll-field").children(
      "gate ",
      h.select
        .id("seq-roll-gate")
        .attrs({ title: "note length (steps)", "aria-label": "note length (steps)" })
        .value(durationText)
        .on("change", ({ value }) =>
          AppMessage.UpdatedSeqRollDuration({ value: Number(value) }),
        )
        .children(
          durations.map((n) =>
            h.option
              .attrs({ value: String(n) })
              .selected(String(n) === durationText)
              .children(n === 1 ? "1 step" : `${n} steps`),
          ),
        ),
    ),
  )
}

const deckCells = (h: H, deck: Deck, cols: number, lane: SeqLane) => {
  const nodes = [
    h.div.class("seq-row-head").children(
      h.span.class("seq-deck").children(deckTitle(deck)),
      h.span.class("seq-note-wrap").children(
        h.span.class("seq-note-label").attrs({ "aria-hidden": "true" }).children(noteLabel(lane.note)),
        h.input
          .class("seq-note")
          .attrs({
            type: "number",
            min: "0",
            max: "127",
            title: `note for this row (MIDI ${lane.note})`,
            "aria-label": `${deckTitle(deck)} note`,
          })
          .value(String(lane.note))
          .on("change", ({ value }) =>
            AppMessage.UpdatedSeqRowNote({ deckId: deck.id, value }),
          ),
      ),
    ),
  ]
  for (let step = 0; step < cols; step++) {
    const beyond = lane.steps > 0 && step >= lane.steps
    const on = notesAt(lane, step).length > 0
    nodes.push(
      h.button
        .class("seq-cell", on && "on", step % 4 === 0 && "beat", beyond && "out")
        .attrs({
          type: "button",
          "data-deck": String(deck.id),
          "data-step": String(step),
          "aria-label": `${deckTitle(deck)} step ${step + 1} ${on ? "on" : "off"}`,
          "aria-pressed": `${on}`,
        })
        .disabled(beyond)
        .on("click", () => AppMessage.ClickedSeqCell({ deckId: deck.id, step })) as never,
    )
  }
  return nodes
}

interface NoteCellVisual {
  readonly offset: number
  readonly fractional: boolean
  readonly startPct: string
  readonly endPct: string
}

const noteCellVisual = (
  n: { readonly step: number; readonly duration: number; readonly offset?: number | undefined },
  step: number,
): NoteCellVisual => {
  const offset = noteOffset(n)
  const absStart = n.step + offset
  const absEnd = absStart + Math.max(0, Number.isFinite(n.duration) ? n.duration : 1)
  const localStart = Math.max(0, Math.min(1, absStart - step))
  const localEnd = Math.max(localStart, Math.min(1, absEnd - step))
  return {
    offset,
    fractional: localStart > 0.0001 || localEnd < 0.9999,
    startPct: `${Math.round(localStart * 1000) / 10}%`,
    endPct: `${Math.round(localEnd * 1000) / 10}%`,
  }
}

export const seqNode = (h: H, model: AppModel) => {
  const compact = isCompactViewport(model.viewport)
  const ds = decksOf(model)
  const focus = focusDeck(model)
  const roll = model.seqView === "roll"
  const steps = focus !== null ? stepsFor(model.seq, ds, focus.id) : model.seq.length
  const choices = seqLengthChoices(focus !== null ? steps : model.seq.length)
  const scenes = sceneListOf(model)
  const selectedScene = scenes.find((s) => s.index === model.seqScene)
  const selectedName = selectedScene?.name ?? `Scene ${model.seqScene + 1}`

  const rollLow = Math.max(0, model.octave - 12)
  const rollHigh = Math.min(127, model.octave + 24)
  const rollStepPx = seqRollStepPx(model.seq.rollZoom, compact)
  const gridChildren: unknown[] = []
  if (ds.length === 0) {
    gridChildren.push(h.div.class("hint").children("add a deck to start a pattern"))
  } else if (roll && focus !== null) {
    const low = rollLow
    const high = rollHigh
    const lane = laneForDeck(model.seq, ds, focus.id).lane
    const laneNotes = seqLaneNotes(lane)
    const drag = model.seq.rollDrag
    const erase = model.seq.rollTool === "erase"
    const select = model.seq.rollTool === "select"
    const previewNotes =
      model.seq.record.recording && model.seq.record.phrase === model.seqScene
        ? seqRecordClientPreview(model.seq.record).filter((n) => n.chan === deckChannel(focus))
        : []
    const previewLane: SeqLane | null =
      previewNotes.length > 0 ? { ...lane, meta: previewNotes } : null
    const nodes: unknown[] = []
    const colFor = (step: number): string => `${2 + step}`
    const rowFor = (note: number): string => `${2 + (high - note)}`
    const flowActive = (pointerId: number): boolean =>
      drag !== null && drag.pointerId === pointerId
    const selectedRef = (ref: { readonly step: number; readonly note: number }): boolean =>
      model.seq.rollSelection.some((s) => s.step === ref.step && s.note === ref.note)
    const inRange = (step: number): boolean =>
      model.seq.rollTimeRange !== null &&
      step >= model.seq.rollTimeRange.start &&
      step <= model.seq.rollTimeRange.end

    // Time ruler: drag across steps to select a range (FL Studio time selection).
    nodes.push(
      h.div
        .class("roll-key roll-corner")
        .style({ gridColumn: "1", gridRow: "1" })
        .children(""),
    )
    for (let step = 0; step < steps; step++) {
      const range = inRange(step)
      nodes.push(
        h.button
          .class("roll-ruler-cell", step % 4 === 0 && "beat", range && "range")
          .style({ gridColumn: colFor(step), gridRow: "1" })
          .attrs({
            type: "button",
            "data-step": String(step),
            "aria-label": `step ${step + 1} time ruler`,
            "aria-pressed": `${range}`,
            title: `step ${step + 1} · drag to select a time range`,
          })
          .on(
            "pointerdown",
            ({ pointerId, button }) =>
              button !== 0
                ? undefined
                : AppMessage.SeqRollRangeStart({ deckId: focus.id, step, pointerId }),
            { preventDefault: true },
          )
          .on("pointerenter", ({ pointerId }) =>
            flowActive(pointerId)
              ? AppMessage.SeqRollDragEnter({ deckId: focus.id, step, note: 0, pointerId })
              : undefined,
          )
          .on("pointerup", ({ pointerId }) =>
            flowActive(pointerId) ? AppMessage.SeqRollDragEnd({ pointerId }) : undefined,
          )
          .on("pointercancel", ({ pointerId }) =>
            flowActive(pointerId) ? AppMessage.SeqRollDragCancel({ pointerId }) : undefined,
          )
          .children(step % 4 === 0 ? String(Math.floor(step / 4) + 1) : ""),
      )
    }

    for (let note = high; note >= low; note--) {
      const black = !isWhite(note)
      const row = rowFor(note)
      nodes.push(
        h.div
          .class("roll-key", black && "black")
          .style({ gridColumn: "1", gridRow: row })
          .children(rollKeyLabel(note)),
      )
      for (let step = 0; step < steps; step++) {
        const covering = noteCovering(lane, step, note)
        const start = covering !== null && covering.step === step
        const tail = covering !== null && covering.step < step
        const covered = covering !== null
        const selected = covering !== null && selectedRef(covering)
        const previewCovering = previewLane === null ? null : noteCovering(previewLane, step, note)
        const preview = previewCovering !== null
        const previewTail = preview && previewCovering.step < step
        const visualSource = previewCovering ?? covering
        const visual = visualSource === null ? null : noteCellVisual(visualSource, step)
        const coveringOffset = covering !== null ? noteOffset(covering) : 0
        const offsetText = coveringOffset > 0 ? ` offset ${Math.round(coveringOffset * 100)}%` : ""
        const ariaLabel =
          covering !== null
            ? `${deckTitle(focus)} step ${step + 1} note ${noteLabel(note)} ${start ? "start on" : "tail on"} velocity ${covering.velocity} duration ${covering.duration}${offsetText}`
            : `${deckTitle(focus)} step ${step + 1} note ${noteLabel(note)} off · new note velocity ${model.seq.rollVelocity} duration ${model.seq.rollDuration}`
        const title =
          covering !== null
            ? `${noteLabel(note)} · step ${step + 1} · ${start ? "note" : `tail of step ${covering.step + 1}`} · velocity ${covering.velocity} · duration ${covering.duration}${offsetText}`
            : `${noteLabel(note)} · step ${step + 1} · empty · paints velocity ${model.seq.rollVelocity}, duration ${model.seq.rollDuration}`
        nodes.push(
          h.button
            .class(
              "roll-cell",
              start && "on",
              tail && "tail",
              visual?.fractional && "fractional",
              black && "black",
              step % 4 === 0 && "beat",
              selected && "selected",
              preview && "preview",
              previewTail && "preview-tail",
              inRange(step) && "in-range",
            )
            .style({
              gridColumn: colFor(step),
              gridRow: row,
              ...(visual?.fractional
                ? {
                    "--note-start": visual.startPct,
                    "--note-end": visual.endPct,
                  }
                : {}),
            })
            .attrs({
              type: "button",
              "data-step": String(step),
              "data-note": String(note),
              "data-start": covering !== null ? String(covering.step) : undefined,
              "data-offset": coveringOffset > 0 ? String(coveringOffset) : undefined,
              "aria-label": ariaLabel,
              "aria-pressed": `${covered}`,
              title,
            })
            .on(
              "pointerdown",
              ({ pointerId, button, ctrl, meta, shift }) => {
                if (button === 2) {
                  return covering !== null
                    ? AppMessage.SeqRollEraseStart({ deckId: focus.id, step, note, pointerId })
                    : AppMessage.ClickedSeqRollClearSelection()
                }
                if (button !== 0) return undefined
                if (erase) {
                  return AppMessage.SeqRollEraseStart({ deckId: focus.id, step, note, pointerId })
                }
                if (covering !== null) {
                  if (ctrl || meta || shift) {
                    return AppMessage.SeqRollSelectNote({
                      deckId: focus.id,
                      step: covering.step,
                      note: covering.note,
                      additive: true,
                    })
                  }
                  return AppMessage.SeqRollMoveStart({
                    deckId: focus.id,
                    step,
                    note,
                    pointerId,
                  })
                }
                if (select || ctrl || meta) {
                  return AppMessage.SeqRollMarqueeStart({
                    deckId: focus.id,
                    step,
                    note,
                    pointerId,
                    additive: shift,
                  })
                }
                return AppMessage.SeqRollDragStart({ deckId: focus.id, step, note, pointerId })
              },
              { preventDefault: true },
            )
            .on("pointerenter", ({ pointerId }) =>
              flowActive(pointerId)
                ? AppMessage.SeqRollDragEnter({ deckId: focus.id, step, note, pointerId })
                : undefined,
            )
            .on("pointerup", ({ pointerId }) =>
              flowActive(pointerId) ? AppMessage.SeqRollDragEnd({ pointerId }) : undefined,
            )
            .on("pointercancel", ({ pointerId }) =>
              flowActive(pointerId) ? AppMessage.SeqRollDragCancel({ pointerId }) : undefined,
            )
            .on(
              "keydown",
              ({ key, repeat }) =>
                !repeat && key === "Enter"
                  ? AppMessage.ClickedSeqRollCell({ deckId: focus.id, step, note })
                  : undefined,
              { preventDefault: true },
            ),
        )
      }
    }

    // Right-edge resize handles sit above the last cell of every visible note.
    for (const n of laneNotes) {
      if (n.note < low || n.note > high) continue
      if (n.step < 0 || n.step >= steps) continue
      const endStep = Math.min(steps - 1, n.step + noteSpan(n) - 1)
      const selected = selectedRef(n)
      nodes.push(
        h.button
          .class("roll-resize", selected && "selected")
          .style({ gridColumn: colFor(endStep), gridRow: rowFor(n.note) })
          .attrs({
            type: "button",
            "data-resize-step": String(n.step),
            "data-resize-note": String(n.note),
            "aria-label": `resize ${noteLabel(n.note)} note`,
            title: `drag to resize ${noteLabel(n.note)} (${noteSpan(n)} steps)`,
          })
          .on(
            "pointerdown",
            ({ pointerId, button }) => {
              if (button === 2 || (button === 0 && erase)) {
                return AppMessage.SeqRollEraseStart({
                  deckId: focus.id,
                  step: n.step,
                  note: n.note,
                  pointerId,
                })
              }
              if (button !== 0) return undefined
              return AppMessage.SeqRollResizeStart({
                deckId: focus.id,
                step: n.step,
                note: n.note,
                pointerId,
              })
            },
            { preventDefault: true },
          )
          .on("pointerenter", ({ pointerId }) =>
            flowActive(pointerId)
              ? AppMessage.SeqRollDragEnter({
                  deckId: focus.id,
                  step: endStep,
                  note: n.note,
                  pointerId,
                })
              : undefined,
          )
          .on("pointerup", ({ pointerId }) =>
            flowActive(pointerId) ? AppMessage.SeqRollDragEnd({ pointerId }) : undefined,
          )
          .on("pointercancel", ({ pointerId }) =>
            flowActive(pointerId) ? AppMessage.SeqRollDragCancel({ pointerId }) : undefined,
          ),
      )
    }

    if (drag !== null && drag._tag === "Marquee") {
      const loStep = Math.max(0, Math.min(steps - 1, Math.min(drag.anchorStep, drag.step)))
      const hiStep = Math.max(0, Math.min(steps - 1, Math.max(drag.anchorStep, drag.step)))
      const topNote = Math.min(high, Math.max(drag.anchorNote, drag.note))
      const bottomNote = Math.max(low, Math.min(drag.anchorNote, drag.note))
      if (topNote >= bottomNote) {
        nodes.push(
          h.div
            .class("roll-marquee")
            .style({
              gridColumn: `${colFor(loStep)} / span ${hiStep - loStep + 1}`,
              gridRow: `${rowFor(topNote)} / span ${topNote - bottomNote + 1}`,
            })
            .children(),
        )
      }
    }
    gridChildren.push(...nodes)
  } else {
    const cols = Math.max(model.seq.length, 1)
    for (const d of ds) {
      const lane = laneForDeck(model.seq, ds, d.id).lane
      gridChildren.push(...deckCells(h, d, cols, lane))
    }
  }

  const focusChan = focus !== null ? deckChannel(focus) : -1
  const clock = model.seq.clock
  const playheadAnchor =
    clock.anchors.find((a) => a.chan === focusChan) ?? clock.anchors[0]
  const playheadPlaying =
    model.seq.playing &&
    clock.playing &&
    clock.synced &&
    playheadAnchor !== undefined
  if (ds.length > 0 && playheadPlaying) {
    gridChildren.push(
      h.div
        .id("seq-playhead")
        .class("seq-playhead")
        .attrs({ "aria-hidden": "true" })
        .onMount(
          SeqPlayheadMount({
            playing: playheadPlaying,
            anchorStep: playheadAnchor?.step ?? 0,
            anchorAtMs: clock.atMs,
            stepMs: clock.stepMs,
            length: playheadAnchor?.len ?? steps,
            latencyMs: monitorPlaybackLatencyMs(model.monitorState),
          }),
        ),
    )
  }
  const grid = roll
    ? h.div
        .id("seq-grid")
        .class("seq-grid roll", model.seq.rollTool === "erase" && "erase", model.seq.rollTool === "select" && "select")
        .style({ gridTemplateColumns: `44px repeat(${steps}, ${rollStepPx}px)` })
        .children(...(gridChildren as never[]))
        .on("contextmenu", () => undefined, { preventDefault: "always" })
        .onMount(
          (focus !== null
            ? RollDragMount({ deckId: focus.id })
            : RollDragMount({ deckId: 0 })
          ).pipe(Mount.map(rollEventToMessage)),
        )
    : h.div
        .id("seq-grid")
        .class("seq-grid")
        .style({
          gridTemplateColumns: `minmax(${compact ? 96 : 140}px, ${compact ? 116 : 180}px) repeat(${Math.max(model.seq.length, 1)}, ${compact ? 40 : 32}px)`,
        })
        .children(...(gridChildren as never[]))

  const defaultSceneName = `Scene ${model.seqScene + 1}`
  const editor = h.div.class("seq-editor").children(
    h.div.class("seq-editor-head").children(
      selectedName === defaultSceneName
        ? null
        : h.span.class("seq-editor-scene").children(defaultSceneName),
      h.span.class("seq-editor-name").children(selectedName),
      model.seq.record.recording
        ? h.span.class("seq-editor-rec").children("● recording")
        : null,
      h.span.class("spacer"),
      h.span.class("seq-editor-deck").children(focus !== null ? deckTitle(focus) : "no deck focused"),
      h.span.class("seq-editor-view").children(roll && focus !== null ? "piano roll" : "steps"),
      roll ? rollTools(h, model, rollLow, rollHigh, laneForDeck(model.seq, ds, focus?.id ?? 0).lane) : null,
    ),
    h.div.class("seq-grid-scroll").children(grid),
  )

  return h.section.id("seq").class("seq-workspace").children(
    toolbar(h, model, focus, steps, choices),
    timingPanel(h, model),
    h.div.class("seq-body").children(
      h.aside.class("seq-rail").children(sceneBar(h, model), arrangementPanel(h, model)),
      editor,
    ),
  )
}
