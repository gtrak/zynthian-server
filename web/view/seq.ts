// Pure view builder for the sequencer workspace: transport toolbar, timing
// drawer, scene rail and the full-size step/roll editor.

import type { Html } from "effect/ui/html"
import type { AppModel, Deck, SeqLane, SeqSceneSummary } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { focusDeck, decksOf, deckTitle } from "../core/decks.js"
import { isWhite, noteLabel } from "../core/pitch.js"
import {
  MAX_ARRANGEMENT_REPEATS,
  SEQ_HINT,
  SEQ_RECORD_COUNTIN_CHOICES,
  SEQ_RECORD_QUANTIZE_CHOICES,
  laneForDeck,
  notesAt,
  seqArrangementStatusText,
  seqLengthChoices,
  seqRecordStatusText,
  seqTimingFieldText,
  stepsFor,
} from "../core/sequencer.js"
import { isCompactViewport } from "../core/navigation.js"
import { FocusInputMount } from "../mounts/focus.js"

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
  1: "step",
  2: "2 steps",
  4: "beat",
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
  compact: boolean,
) => {
  const busy = model.seq.scenesBusy
  const busyOrPending = busy || model.seq.pending > 0
  const canUndo = focus !== null && !busyOrPending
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
      .class("btn", compact && model.seqClearArmed && "danger")
      .attrs({ type: "button", title: "clear pattern" })
      .on("click", () => AppMessage.ClickedSeqClear())
      .children(compact && model.seqClearArmed ? "confirm clear?" : "clear"),
    h.button
      .id("seq-timing-btn")
      .class("btn", model.seqTimingOpen && "on")
      .attrs({ type: "button", title: "timing controls" })
      .on("click", () => AppMessage.ClickedSeqTimingButton())
      .children("timing"),
    h.button
      .id("seq-scenes-refresh")
      .class("btn tiny")
      .attrs({ type: "button", title: "refresh scenes and timing" })
      .disabled(busy)
      .on("click", () => AppMessage.ClickedSeqSceneRefresh())
      .children("↻"),
    recordControls(h, model),
    h.span
      .id("seq-hint")
      .class("hint", model.seq.error !== null && "seq-hint-err")
      .children(model.seq.error !== null ? `engine unavailable — ${model.seq.error}` : SEQ_HINT),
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
          ? "stop recording (playback continues)"
          : "record MIDI into the selected scene",
        "aria-label": recording
          ? "stop recording (playback continues)"
          : "record MIDI into the selected scene",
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
        .attrs({ title: "record quantize grid" })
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
  return h.div.id("seq-arrangement").class("seq-arrangement").children(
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

const deckCells = (h: H, model: AppModel, deck: Deck, cols: number, lane: SeqLane) => {
  const nodes = [
    h.div.class("seq-row-head").children(
      h.span.class("seq-deck").children(deckTitle(deck)),
      h.input
        .class("seq-note")
        .attrs({
          type: "number",
          min: "0",
          max: "127",
          title: "note for this row",
          "aria-label": `${deckTitle(deck)} note`,
        })
        .value(String(lane.note))
        .on("change", ({ value }) =>
          AppMessage.UpdatedSeqRowNote({ deckId: deck.id, value }),
        ),
    ),
  ]
  for (let step = 0; step < cols; step++) {
    const beyond = lane.steps > 0 && step >= lane.steps
    const on = notesAt(lane, step).length > 0
    const playing = model.seq.playing && model.seq.step === step
    nodes.push(
      h.button
        .class(
          "seq-cell",
          on && "on",
          step % 4 === 0 && "beat",
          beyond && "out",
          playing && "playing",
        )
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

  const gridChildren: unknown[] = []
  if (ds.length === 0) {
    gridChildren.push(h.div.class("hint").children("add a deck to start a pattern"))
  } else if (roll && focus !== null) {
    const low = Math.max(0, model.octave - 12)
    const high = Math.min(127, model.octave + 24)
    const lane = laneForDeck(model.seq, ds, focus.id).lane
    const nodes: unknown[] = []
    for (let note = high; note >= low; note--) {
      const black = !isWhite(note)
      nodes.push(
        h.div.class("roll-key", black && "black").children(rollKeyLabel(note)),
      )
      for (let step = 0; step < steps; step++) {
        const on = notesAt(lane, step).includes(note)
        const playing = model.seq.playing && model.seq.step === step
        nodes.push(
          h.button
            .class(
              "roll-cell",
              on && "on",
              black && "black",
              step % 4 === 0 && "beat",
              playing && "playing",
            )
            .attrs({
              type: "button",
              "data-step": String(step),
              "data-note": String(note),
              "aria-label": `${deckTitle(focus)} step ${step + 1} note ${rollKeyLabel(note)} ${on ? "on" : "off"}`,
              "aria-pressed": `${on}`,
            })
            .on("click", () =>
              AppMessage.ClickedSeqRollCell({ deckId: focus.id, step, note }),
            ),
        )
      }
    }
    gridChildren.push(...nodes)
  } else {
    const cols = Math.max(model.seq.length, 1)
    for (const d of ds) {
      const lane = laneForDeck(model.seq, ds, d.id).lane
      gridChildren.push(...deckCells(h, model, d, cols, lane))
    }
  }

  const grid = roll
    ? h.div
        .id("seq-grid")
        .class("seq-grid roll")
        .style({ gridTemplateColumns: `44px repeat(${steps}, ${compact ? 40 : 30}px)` })
        .children(...(gridChildren as never[]))
    : h.div
        .id("seq-grid")
        .class("seq-grid")
        .style({
          gridTemplateColumns: `minmax(${compact ? 96 : 140}px, ${compact ? 116 : 180}px) repeat(${Math.max(model.seq.length, 1)}, ${compact ? 40 : 32}px)`,
        })
        .children(...(gridChildren as never[]))

  const editor = h.div.class("seq-editor").children(
    h.div.class("seq-editor-head").children(
      h.span.class("seq-editor-scene").children(`Scene ${model.seqScene + 1}`),
      h.span.class("seq-editor-name").children(selectedName),
      model.seq.record.recording
        ? h.span.class("seq-editor-rec").children("● recording")
        : null,
      h.span.class("spacer"),
      h.span.class("seq-editor-deck").children(focus !== null ? deckTitle(focus) : "no deck focused"),
      h.span.class("seq-editor-view").children(roll && focus !== null ? "piano roll" : "steps"),
    ),
    h.div.class("seq-grid-scroll").children(grid),
  )

  return h.section.id("seq").class("seq-workspace").children(
    toolbar(h, model, focus, steps, choices, compact),
    timingPanel(h, model),
    h.div.class("seq-body").children(
      h.aside.class("seq-rail").children(sceneBar(h, model), arrangementPanel(h, model)),
      editor,
    ),
  )
}
