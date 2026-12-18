// Pure view builders for the parameter rack.

import type { Html } from "effect/ui/html"
import { AppMessage } from "../domain/messages.js"
import type { AppModel, Controller, Processor } from "../domain/model.js"
import {
  allProcessors,
  focusDeck,
  formatControllerValue,
  fxOf,
  rackControllers,
  selectedProcessor,
  synthOf,
} from "../core/decks.js"
import { KnobDraw } from "../mounts/knob.js"
import { FX_ADD_DESKTOP, fxAddNode } from "./fx.js"

type H = Html.H<AppMessage>

export const knobNode = (h: H, procId: number, ctrl: Controller) => {
  const display = formatControllerValue(ctrl)
  const titleValue = formatControllerValue({ ...ctrl, labels: null })
  const titleMin = formatControllerValue({ ...ctrl, value: ctrl.min, labels: null })
  const titleMax = formatControllerValue({ ...ctrl, value: ctrl.max, labels: null })
  return h.div
    .class("knob")
    .attr("title", `${ctrl.name}\n${titleValue} [${titleMin}..${titleMax}]`)
    .on(
      "pointerdown",
      (p) =>
        AppMessage.KnobPointerDown({
          procId,
          symbol: ctrl.symbol,
          pointerId: p.pointerId,
          y: p.y,
        }),
      { capturePointer: true, preventDefault: true },
    )
    .on("pointermove", (p) =>
      AppMessage.KnobPointerMove({ pointerId: p.pointerId, y: p.y, shift: p.shift }),
    )
    .on("pointerup", (p) => AppMessage.KnobPointerUp({ pointerId: p.pointerId }))
    .on("pointercancel", (p) => AppMessage.KnobPointerUp({ pointerId: p.pointerId }))
    .on("click", () => AppMessage.KnobClicked({ procId, symbol: ctrl.symbol }))
    .on("dblclick", () => AppMessage.KnobDoubleClicked({ procId, symbol: ctrl.symbol }))
    .children(
      h.canvas
        .attrs({ width: "48", height: "48" })
        .onMount(
          KnobDraw({
            knob: {
              value: ctrl.value,
              min: ctrl.min,
              max: ctrl.max,
              toggle: ctrl.toggle,
            },
          }),
        ),
      h.div.class("label").children(ctrl.name),
      h.div.class("val").children(display),
    )
}

export const knobRow = (h: H, model: AppModel, proc: Processor) => {
  const ctrls = rackControllers(proc, model.rackPage)
  return h.div.class("knobs").children(ctrls.map((c) => knobNode(h, proc.id, c)))
}

export const rackTabsNode = (
  h: H,
  model: AppModel,
  procs: ReadonlyArray<Processor>,
  proc: Processor,
  showProcs = true,
) =>
  h.div.class("rack-tabs").children(
    showProcs
      ? procs.map((p) =>
          h.button
            .class("tab", p.id === proc.id && "on")
            .attrs({ type: "button" })
            .on("click", () => AppMessage.SelectedRackProc({ procId: p.id }))
            .children(p.name),
        )
      : null,
    h.span.class("spacer"),
    (["Main", "Env", "All"] as const).map((pg) =>
      h.button
        .class("tab", model.rackPage === pg && "on")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.SelectedRackPage({ page: pg }))
        .children(pg),
    ),
  )

const emptyRack = (h: H, deckId: number | null, text: string, className: string) =>
  deckId === null
    ? h.div.class(className).children(text)
    : h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedDeckCardInstrument({ deckId }))
        .children("choose instrument")

export const rackNodes = (h: H, model: AppModel) => {
  const deck = focusDeck(model)
  if (deck === null) return [emptyRack(h, null, "Pick or create a deck", "hint")]
  const procs = allProcessors(deck)
  if (procs.length === 0) return [emptyRack(h, deck.id, "no instrument", "hint")]
  const proc = selectedProcessor(model, deck) ?? procs[0]
  if (proc === undefined) return []
  // Desktop FX removal shares the compact `pendingRemove` confirmation flow:
  // the first click only arms removal, a second click on `confirm` sends it.
  const fxs = fxOf(deck)
  const syn = synthOf(deck)
  // The effect-add button and picker are shared with compact Sound→FX
  // (`web/view/fx.ts`), so both surfaces drive the same messages/catalog.
  const fxBarChildren: unknown[] = fxs.map((p) => {
    const children: unknown[] = [
      h.span.class("rack-fx-name", p.bypassed && "bypassed").children(
        p.bypassed ? `${p.name} · bypassed` : p.name,
      ),
      h.button
        .class("mini danger")
        .attrs({ type: "button", title: `remove ${p.name}`, "aria-label": `remove ${p.name}` })
        .disabled(model.sound.fx.busy)
        .on("click", () => AppMessage.ClickedFxRemove({ procId: p.id }))
        .children("remove"),
    ]
    if (model.sound.fx.pendingRemove === p.id) {
      children.push(
        h.span.class("snap-warn").children(`Remove ${p.name} from this deck?`),
        h.button
          .class("mini danger")
          .attrs({ type: "button" })
          .disabled(model.sound.fx.busy)
          .on("click", () =>
            AppMessage.ClickedFxRemoveConfirm({ deckId: deck.id, procId: p.id }),
          )
          .children("confirm remove"),
        h.button
          .class("mini")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedFxRemoveCancel())
          .children("cancel"),
      )
    }
    return h.div.class("rack-fx-item").children(...(children as never[]))
  })
  if (syn !== null) fxBarChildren.push(fxAddNode(h, model, deck, FX_ADD_DESKTOP))
  const fxBar = h.div.class("rack-fx").children(...(fxBarChildren as never[]))
  const pickingFx = model.sound.fx.add._tag === "Open"
  return [
    rackTabsNode(h, model, procs, proc),
    fxBar,
    ...(pickingFx ? [] : [knobRow(h, model, proc)]),
  ]
}

export const rackCompact = (h: H, model: AppModel) => {
  const deck = focusDeck(model)
  if (deck === null) return [emptyRack(h, null, "No deck", "m-empty")]
  const procs = allProcessors(deck)
  if (procs.length === 0) return [emptyRack(h, deck.id, "no instrument", "m-empty")]
  const proc = selectedProcessor(model, deck) ?? procs[0]
  if (proc === undefined) return []
  // A single processor is already named in the pane header; hide the redundant chip.
  return [rackTabsNode(h, model, procs, proc, procs.length > 1), knobRow(h, model, proc)]
}
