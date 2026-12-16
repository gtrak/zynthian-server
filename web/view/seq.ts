// Pure view builder for the step sequencer / piano roll panel.

import type { Html } from "effect/ui/html"
import type { AppModel, Deck, SeqLane } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { focusDeck, decksOf, deckTitle } from "../core/decks.js"
import { isWhite, noteLabel } from "../core/pitch.js"
import {
  SEQ_HINT,
  laneForDeck,
  notesAt,
  seqLengthChoices,
  stepsFor,
} from "../core/sequencer.js"
import { isCompactViewport } from "../core/navigation.js"

type H = Html.H<AppMessage>

const rollKeyLabel = (n: number): string => (n % 12 === 0 ? `C${Math.floor(n / 12) - 1}` : noteLabel(n).slice(0, -1))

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
      grid,
    )
}
