// Shared "add effect" controls: the `＋ add effect` / `＋ fx` button and the
// picker it opens. The compact Sound→FX pane and the desktop rack render the
// same builder so both drive `ClickedFxAdd` / `UpdatedFxQuery` /
// `ClickedFxAddEngine` / `ClickedRetryEngineCatalog` and the engine catalog.

import type { Html } from "effect/ui/html"
import type { AppModel, Deck } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { fxEngines } from "../core/decks.js"
import { FocusInputMount } from "../mounts/focus.js"

type H = Html.H<AppMessage>

/** How a surface dresses the shared FX add button and picker. */
export interface FxAddStyle {
  /** Class of the closed-state button. */
  readonly buttonClass: string
  /** Visible button label. */
  readonly buttonLabel: string
  /** Wrapper class of the open picker. */
  readonly pickerClass: string
}

/** Compact Sound→FX pane styling. */
export const FX_ADD_COMPACT: FxAddStyle = {
  buttonClass: "btn",
  buttonLabel: "＋ add effect",
  pickerClass: "m-card",
}

/** Desktop rack styling (inline panel in the `#rack` column). */
export const FX_ADD_DESKTOP: FxAddStyle = {
  buttonClass: "mini",
  buttonLabel: "＋ fx",
  pickerClass: "rack-fx-add",
}

const fxAddButton = (h: H, model: AppModel, style: FxAddStyle): unknown =>
  h.button
    .class(style.buttonClass)
    .attrs({ type: "button", title: "add an effect to this deck", "aria-label": "add effect" })
    .disabled(model.sound.fx.busy)
    .on("click", () => AppMessage.ClickedFxAdd())
    .children(style.buttonLabel)

const fxAddPicker = (h: H, model: AppModel, deckId: number, style: FxAddStyle): unknown => {
  const fx = model.sound.fx
  const query = fx.add._tag === "Open" ? fx.add.query : ""
  const catalog = model.engineCatalog
  const q = query.trim().toLowerCase()
  const allFx = catalog._tag === "Ready" ? fxEngines(catalog.engines) : []
  const items =
    q === ""
      ? allFx
      : allFx.filter(
          (e) =>
            e.name.toLowerCase().includes(q) ||
            e.code.toLowerCase().includes(q) ||
            e.cat.toLowerCase().includes(q),
        )
  const children: unknown[] = [
    h.div.class("m-row").children(
      h.b().children("Add effect"),
      h.span.class("m-spacer"),
      h.button
        .class("btn tiny")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedFxAddCancel())
        .children("cancel"),
    ),
  ]
  if (fx.error !== null) {
    children.push(
      h.div.class("m-row").children(
        h.span.style({ color: "var(--danger)" }).children(fx.error),
      ),
    )
  }
  if (catalog._tag === "Failed") {
    children.push(
      h.div.class("m-row").children(
        h.span.style({ color: "var(--danger)" }).children(catalog.message),
        h.span.class("m-spacer"),
        h.button
          .class("btn tiny")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedRetryEngineCatalog())
          .children("retry"),
      ),
    )
  }
  children.push(
    h.input
      .class("search")
      .attrs({
        type: "search",
        placeholder: "search effects…",
        "aria-label": "search effects",
        autocomplete: "off",
      })
      .value(query)
      .onMount(FocusInputMount({}))
      .on("input", ({ value }) => AppMessage.UpdatedFxQuery({ query: value })),
    h.div.class("m-col fx-pick-list").children(
      catalog._tag === "Idle" || catalog._tag === "Loading"
        ? h.div.class("m-empty").children("loading effects…")
        : catalog._tag === "Failed"
          ? null
          : items.length === 0
            ? h.div.class("m-empty").children("no effects match")
            : [
                ...items.slice(0, 80).map((e) =>
                  h.button
                    .class("browser-item")
                    .attrs({ type: "button" })
                    .disabled(fx.busy)
                    .on("click", () =>
                      AppMessage.ClickedFxAddEngine({
                        deckId,
                        engineCode: e.code,
                        engineName: e.name,
                      }),
                    )
                    .children(
                      h.span.class("bi-name").children(e.name),
                      h.span.class("bi-cat").children(e.cat || "Audio Effect"),
                    ),
                ),
                items.length > 80
                  ? h.div.class("hint").children(`${items.length - 80} more — refine the search`)
                  : null,
              ],
    ),
  )
  return h.div
    .class(style.pickerClass)
    .attrs({ role: "dialog", "aria-label": "Add effect" })
    .children(...(children as never[]))
}

/** The `＋ add effect` button when closed, the shared picker while open. */
export const fxAddNode = (h: H, model: AppModel, deck: Deck, style: FxAddStyle): unknown =>
  model.sound.fx.add._tag === "Closed"
    ? fxAddButton(h, model, style)
    : fxAddPicker(h, model, deck.id, style)
