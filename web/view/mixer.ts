// Pure view builders for mixer strips (desktop overlay + compact Mix screen).

import type { Html } from "effect/ui/html"
import type { AppModel } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { deckTitle, decksOf, synthOf } from "../core/decks.js"
import { ModalFocusMount } from "../mounts/focus.js"

type H = Html.H<AppMessage>

export const mixerStrips = (h: H, model: AppModel) =>
  h.div.class("strips").children(
    decksOf(model).map((d) => {
      const syn = synthOf(d)
      const m = d.mixer
      return h.div.class("strip").children(
        h.div.class("strip-name").children(deckTitle(d)),
        h.div.class("strip-inst").children(syn?.name || "—"),
        h.input
          .class("fader")
          .attrs({
            type: "range",
            min: "0",
            max: "1",
            step: "0.01",
            "aria-label": `${deckTitle(d)} level`,
          })
          .value(String(m.level))
          .on("input", ({ value }) =>
            AppMessage.UpdatedMixerLevel({ chainId: d.id, level: Number(value) }),
          )
          .on("dblclick", () => AppMessage.ResetMixerLevel({ chainId: d.id })),
        h.div.class("strip-level").children(`${Math.round(m.level * 100)}%`),
        h.input
          .class("bal")
          .attrs({
            type: "range",
            min: "-1",
            max: "1",
            step: "0.01",
            "aria-label": `${deckTitle(d)} pan`,
          })
          .value(String(m.balance))
          .on("input", ({ value }) =>
            AppMessage.UpdatedMixerBalance({ chainId: d.id, balance: Number(value) }),
          )
          .on("dblclick", () => AppMessage.ResetMixerBalance({ chainId: d.id })),
        h.div.class("strip-btns").children(
          h.button
            .class("btn tiny", m.mute && "on")
            .attrs({
              type: "button",
              "aria-pressed": `${m.mute}`,
              title: "mute",
            })
            .on("click", () => AppMessage.ClickedMixerMute({ chainId: d.id }))
            .children("M"),
          h.button
            .class("btn tiny", m.solo && "on")
            .attrs({
              type: "button",
              "aria-pressed": `${m.solo}`,
              title: "solo",
            })
            .on("click", () => AppMessage.ClickedMixerSolo({ chainId: d.id }))
            .children("S"),
        ),
      )
    }),
  )

export const mixerOverlayNode = (h: H, model: AppModel) => {
  const open = model.mixerOpen
  const node = h
    .div()
    .id("mixer-overlay")
    .class("overlay", !open && "hidden")
    .attrs({
      role: open ? "dialog" : undefined,
      "aria-modal": open ? "true" : undefined,
      "aria-labelledby": open ? "mixer-overlay-title" : undefined,
      tabindex: open ? "-1" : undefined,
    })
    .children(
      open
        ? h.div.class("modal").attrs({ tabindex: "-1" }).children(
            h.div.class("modal-head").children(
              h.b.id("mixer-overlay-title").children("Mixer"),
              h.span.class("spacer"),
              h.button
                .class("btn")
                .attrs({ type: "button" })
                .on("click", () => AppMessage.ClickedCloseMixer())
                .children("close"),
            ),
            mixerStrips(h, model),
          )
        : null,
    )
  return open ? node.onMount(ModalFocusMount({})) : node
}

export const mobileMixBody = (h: H, model: AppModel) =>
  h.section.id("m-mix").class("m-screen").attrs({ "aria-label": "Mixer" }).children(
    h.div.id("m-mix-body").class("m-screen-body m-mix-body").children(
      decksOf(model).length > 0
        ? mixerStrips(h, model)
        : h.div.class("m-empty").children("No decks yet — open the deck picker to add one"),
    ),
  )
