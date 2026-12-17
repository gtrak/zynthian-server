// Pure view builder for the step sequencer / piano roll panel.

import type { Html } from "effect/ui/html"
import type { AppModel, Deck, SeqLane, SeqSceneSummary } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { focusDeck, decksOf, deckTitle } from "../core/decks.js"
import { isWhite, noteLabel } from "../core/pitch.js"
import {
  SEQ_HINT,
  laneForDeck,
  notesAt,
  seqLengthChoices,
  seqTimingFieldText,
  stepsFor,
} from "../core/sequencer.js"
import { isCompactViewport } from "../core/navigation.js"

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

/** Scene chips always include the legacy scene 0 fallback before the list loads. */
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

const sceneBar = (h: H, model: AppModel) => {
  const scenes = sceneListOf(model)
  const busy = model.seq.scenesBusy
  const busyOrPending = busy || model.seq.pending > 0
  const selected = model.seqScene
  const playing = model.seq.playing
  const selectedScene = scenes.find((s) => s.index === selected)
  const selectedName = selectedScene?.name ?? `Scene ${selected + 1}`
  const canUndo = focusDeck(model) !== null && !busyOrPending
  const status = model.seq.sceneError ?? model.seq.sceneNotice
  const nodes: unknown[] = [
    h.div.class("seq-scene-chips").attrs({ role: "tablist", "aria-label": "Scenes" }).children(
      ...(scenes.map((scene) => {
        const active = scene.index === selected
        const scenePlaying = active ? playing : scene.playing
        return h.button
          .class("seq-scene", active && "on", scenePlaying && "playing")
          .attrs({
            type: "button",
            role: "tab",
            "data-scene": String(scene.index),
            "aria-selected": `${active}`,
            title: `scene ${scene.index + 1}: ${scene.name}`,
          })
          .disabled(busyOrPending)
          .on("click", () => AppMessage.ClickedSeqScene({ index: scene.index }))
          .children(
            h.span.class("seq-scene-name").children(scene.name),
            scenePlaying
              ? h.span.class("seq-scene-play-ind").attrs({ "aria-label": "playing" }).children("▶")
              : null,
          )
      }) as never[]),
    ),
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
      h.button
        .id("seq-scenes-refresh")
        .class("btn tiny")
        .attrs({ type: "button", title: "refresh scenes and timing" })
        .disabled(busy)
        .on("click", () => AppMessage.ClickedSeqSceneRefresh())
        .children("↻"),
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
        .id("seq-timing-btn")
        .class("btn tiny", model.seqTimingOpen && "on")
        .attrs({ type: "button", title: "timing controls" })
        .on("click", () => AppMessage.ClickedSeqTimingButton())
        .children("timing"),
    ),
  ]
  if (model.seqSceneDialog._tag === "Rename") {
    const dialog = model.seqSceneDialog
    nodes.push(
      h.div.class("seq-scene-dialog").children(
        h.input
          .id("seq-scene-rename-input")
          .attrs({ type: "text", placeholder: "scene name", maxlength: "64", autocomplete: "off" })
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
    nodes.push(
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
    nodes.push(
      h.span
        .id("seq-scene-status")
        .class("seq-scene-status", model.seq.sceneError !== null && "err")
        .children(status),
    )
  }
  return h.div.id("seq-scenes").class("seq-scenes").children(...(nodes as never[]))
}

const deckCells = (h: H, model: AppModel, deck: Deck, cols: number, lane: SeqLane) => {
  const nodes = [
    h.div.class("seq-row-head").children(
      h.span.class("seq-deck").children(deckTitle(deck)),
      h.input
        .class("seq-note")
        .attrs({ type: "number", min: "0", max: "127", title: "note for this row" })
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
        .style({ gridTemplateColumns: `44px repeat(${steps}, ${compact ? 26 : 22}px)` })
        .children(...(gridChildren as never[]))
    : h.div
        .id("seq-grid")
        .class("seq-grid")
        .style({
          gridTemplateColumns: `minmax(${compact ? 96 : 120}px, ${compact ? 116 : 160}px) repeat(${Math.max(model.seq.length, 1)}, ${compact ? 32 : 26}px)`,
        })
        .children(...(gridChildren as never[]))

  // Keep the timing panel in the tree (hidden when closed) so toggling it
  // never reorders children and moves the grid's DOM/scroll state.
  const extraNodes: unknown[] = [sceneBar(h, model), timingPanel(h, model)]

  return h.section
    .id("seq")
    .class("panel", model.seqCollapsed && "collapsed")
    .children(
      h.div.class("seq-head").children(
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
                h.option.attrs({ value: String(n) }).selected(n === (focus !== null ? steps : model.seq.length)).children(String(n)),
              ),
            ),
        ),
        h.div
          .class("seg seq-views")
          .attrs({ role: "tablist", "aria-label": "Sequencer view" })
          .children(
            h.button
              .id("seq-steps-btn")
              .class("tab", !roll && "on")
              .attrs({
                type: "button",
                role: "tab",
                "aria-selected": `${!roll}`,
              })
              .on("click", () => AppMessage.ClickedSeqView({ view: "steps" }))
              .children("Steps"),
            h.button
              .id("seq-roll-btn")
              .class("tab", roll && "on")
              .attrs({
                type: "button",
                role: "tab",
                "aria-selected": `${roll}`,
                title: "piano roll (focused deck)",
              })
              .on("click", () => AppMessage.ClickedSeqView({ view: "roll" }))
              .children("Roll"),
          ),
        h.button
          .id("seq-clear")
          .class("btn", compact && model.seqClearArmed && "danger")
          .attrs({ type: "button", title: "clear pattern" })
          .on("click", () => AppMessage.ClickedSeqClear())
          .children(compact && model.seqClearArmed ? "confirm clear?" : "clear"),
        h.span.class("spacer"),
        h.span
          .id("seq-hint")
          .class("hint")
          .children(model.seq.error !== null ? `engine unavailable — ${model.seq.error}` : SEQ_HINT),
      ),
      ...(extraNodes as never[]),
      grid,
    )
}
