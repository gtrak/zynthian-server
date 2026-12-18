// Pure view builders for the compact bottom sheet (decks, monitor, Launchpad help).

import type { Html } from "effect/ui/html"
import type { AppModel, DeckEdit } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { decksOf, deckTitle, focusDeck, fxOf, instrumentSummary } from "../core/decks.js"
import { deckColour } from "../core/launchpad.js"
import { padModeLabel } from "../core/launchpad.js"
import { NOTE_NAMES } from "../domain/model.js"
import {
  monitorActive,
  monitorLatencyText,
  monitorSheetToggleText,
} from "../core/monitor.js"
import { FocusInputMount, ModalFocusMount } from "../mounts/focus.js"

type H = Html.H<AppMessage>

const deckSheetBody = (h: H, model: AppModel, edit: DeckEdit) => {
  const list = decksOf(model)
  const focus = focusDeck(model)
  const children: unknown[] = [
    h.div
      .class("hint")
      .children("Tap a deck to focus it. Presets, instrument, FX, rename and delete act on that deck."),
  ]
  if (list.length === 0) {
    children.push(h.div.class("m-empty").children("No decks yet — add one below"))
  }
  const ordered = list.map((d, di) => ({ d, di }))
  if (focus !== null) {
    ordered.sort((a, b) => {
      if (a.d.id === focus.id) return -1
      if (b.d.id === focus.id) return 1
      return 0
    })
  }
  ordered.forEach(({ d, di }) => {
    const fxs = fxOf(d)
    const color = deckColour(di)
    if (edit._tag === "Rename" && edit.deckId === d.id) {
      const rowChildren: unknown[] = [
        h.input
          .id("m-deck-rename-input")
          .class("search")
          .attrs({
            type: "text",
            placeholder: "deck name",
            "aria-label": "deck name",
            autofocus: "",
            autocomplete: "off",
            maxlength: "64",
          })
          .onMount(FocusInputMount({}))
          .value(edit.value)
          .on("input", ({ value }) => AppMessage.UpdatedDeckSheetRename({ value }))
          .on(
            "keydown",
            ({ key }) =>
              key === "Enter"
                ? AppMessage.SubmittedDeckSheetRename()
                : key === "Escape"
                  ? AppMessage.CancelledDeckSheetRename()
                  : undefined,
            { preventDefault: true },
          ),
        h.div.class("m-deck-actions").children(
          h.button
            .class("btn tiny on")
            .attrs({ type: "button" })
            .on("click", () => AppMessage.ClickedDeckSheetRenameSave({ deckId: d.id }))
            .children("save"),
          h.button
            .class("btn tiny")
            .attrs({ type: "button" })
            .on("click", () => AppMessage.ClickedDeckSheetRenameCancel())
            .children("cancel"),
        ),
      ]
      if (edit.error !== null && edit.error !== "") {
        rowChildren.push(h.div.class("snap-warn").children(edit.error))
      }
      children.push(h.div.class("m-deck-row focused").children(...(rowChildren as never[])))
      return
    }
    const main = h.button
      .class("m-deck-main")
      .attrs({ type: "button" })
      .on("click", () => AppMessage.ClickedDeckSheetRow({ deckId: d.id }))
      .children(
        h.span.class("name").children(
          h.span.class("dot").style({ background: color.hex }),
          deckTitle(d),
        ),
        h.span.class("inst").children(instrumentSummary(d)),
        h.span.class("meta").children(
          `ch ${d.midiChan ?? "—"}`,
          h.span.class("lvl").children(
            h.i().style({ width: `${Math.round((d.mixer.level ?? 0) * 100)}%` }),
          ),
        ),
      )
    const actions =
      edit._tag === "ConfirmDelete" && edit.deckId === d.id
        ? h.div.class("m-deck-actions m-deck-confirm").children(
            h.span.class("snap-warn").children(`Delete ${deckTitle(d)} and its instrument?`),
            h.span.class("m-spacer"),
            h.button
              .class("btn tiny danger")
              .attrs({ type: "button" })
              .on("click", () => AppMessage.ClickedDeckSheetDeleteConfirm({ deckId: d.id }))
              .children("confirm delete"),
            h.button
              .class("btn tiny")
              .attrs({ type: "button" })
              .on("click", () => AppMessage.ClickedDeckSheetDeleteCancel())
              .children("cancel"),
          )
        : h.div.class("m-deck-actions").children(
            h.button
              .class("btn tiny")
              .attrs({ type: "button" })
              .on("click", () => AppMessage.ClickedDeckSheetPresets({ deckId: d.id }))
              .children("presets"),
            h.button
              .class("btn tiny")
              .attrs({ type: "button" })
              .on("click", () => AppMessage.ClickedDeckSheetInstrument({ deckId: d.id }))
              .children("instrument"),
            fxs.length > 0
              ? h.button
                  .class("btn tiny")
                  .attrs({ type: "button" })
                  .on("click", () => AppMessage.ClickedDeckSheetFx({ deckId: d.id }))
                  .children("fx")
              : null,
            h.button
              .class("btn tiny")
              .attrs({ type: "button" })
              .on("click", () => AppMessage.ClickedDeckSheetRename({ deckId: d.id }))
              .children("rename"),
            h.button
              .class("btn tiny danger")
              .attrs({ type: "button" })
              .on("click", () => AppMessage.ClickedDeckSheetDelete({ deckId: d.id }))
              .children("delete"),
          )
    children.push(
      h
        .div()
        .class("m-deck-row", focus !== null && d.id === focus.id && "focused")
        .children(main, actions),
    )
  })
  children.push(
    h.button
      .class("btn")
      .attrs({ type: "button" })
      .on("click", () => AppMessage.ClickedAddDeckButton())
      .children("＋ deck"),
  )
  return children
}

export const lpHelpBody = (h: H, model: AppModel) => {
  const lp = model.lp
  const devices = lp.devices
  const box: unknown[] = []
  if (devices.length === 0) {
    box.push(
      h.div.class("lp-card lp-warn").children(
        h.h4().children("No Launchpad detected on USB"),
        h
          .div()
          .class("lp-text")
          .children(
            "Plug in your Launchpad X (or original Launchpad) with a USB data cable. It is detected automatically within ~2 seconds, including after unplug/replug. You can still tap the on-screen pads below — the mirror controls the same surface.",
          ),
      ),
    )
  } else {
    box.push(
      h.div.class("lp-card").children(
        h.h4().children("Launchpad connected"),
        h.div.class("lp-state").children(
          devices.map((d) =>
            h.span.class("lp-pill").children(`${d.name} · capture ${d.capture}`),
          ),
        ),
        h
          .div()
          .class("lp-text")
          .children(lp.programmer ? "Programmer mode is on." : "Waiting for Programmer mode…"),
      ),
    )
  }
  const armed = decksOf(model).find((d) => d.id === lp.armedDeck)
  const armedTitle = lp.armedTitle || armed?.title || (lp.armedDeck !== null ? `Deck ${lp.armedDeck}` : "none")
  box.push(
    h.div.class("lp-card").children(
      h.h4().children("Right now"),
      h.div.class("lp-state").children(
        h.span.class("lp-pill").children(`Mode: ${padModeLabel(lp.padMode)}`),
        h.span.class("lp-pill").children(`Armed deck: ${armedTitle} (ch ${lp.armedChan})`),
        h
          .span()
          .class("lp-pill")
          .children(
            lp.padMode === "notes"
              ? `Scale: ${NOTE_NAMES[lp.root % 12] ?? "C"} ${lp.scale}`
              : lp.padMode === "setlist"
                ? `Setlist page ${lp.setlistPage + 1}/2 · ${lp.setlistItems.length} item${lp.setlistItems.length === 1 ? "" : "s"}`
                : `Steps ${lp.padPage * 8 + 1}–${lp.padPage * 8 + 8}`,
          ),
        lp.mixFn !== "none" ? h.span.class("lp-pill").children(`Mixer: ${lp.mixFn}`) : null,
      ),
    ),
  )
  const section = (title: string, rows: ReadonlyArray<readonly [string, string]>) =>
    h.div.class("lp-card").children(
      h.h4().children(title),
      rows.map(([k, v]) =>
        h
          .div()
          .class("lp-row")
          .children(h.span.class("lp-key").children(k), h.span.class("lp-text").children(v)),
      ),
    )
  box.push(
    section("Top row", [
      [
        "Session",
        "Stepper: rows are steps, columns are tracks/decks; tap a pad to toggle that step. ▲▼ = step page, ◄► = select armed deck. Short press = stepper; hold ≥ 0.5 s and release = setlist mode.",
      ],
      [
        "Note",
        "Play the armed deck in the current scale. ▲▼ = octave, ◄► = root key. While the sequencer is running, played notes are captured into the armed deck's pattern at the current step.",
      ],
      [
        "Custom",
        "Piano roll: 8 pitches × 8 steps for the armed deck; tap a pad to toggle a note. ▲▼ = pitch window, ◄► = step page.",
      ],
      ["● Capture MIDI", "Start or stop the sequencer transport."],
    ]),
  )
  box.push(
    section("Setlist mode (hold Session ≥ 0.5 s and release)", [
      [
        "Entry / exit",
        "Hold Session for 0.5 s and release to enter Setlist; a short Session press, Note or Custom returns to stepper/notes/piano roll.",
      ],
      [
        "Grid",
        "8×8 pads are setlist slots page*64 + pad (pages 0–1, up to 128 items). Tap a lit slot to recall that snapshot/ZS3 through the shared setlist load. Empty slots dark, available items teal, active item bright green, pressed slot white.",
      ],
      [
        "Navigation",
        "▲▼ = setlist page ±1 (clamped 0–1); ◄► = previous/next setlist item (no wrap; ends are ignored).",
      ],
      [
        "Right column",
        "Mixer functions are ignored in setlist mode; the grid stays the setlist.",
      ],
    ]),
  )
  box.push(
    section("Right column (printed top → bottom)", [
      ["Volume · Pan", "Switch the grid to per-track faders (press again to close)."],
      ["Send A · Send B", "Unavailable on this box (LED off)."],
      ["Stop Clip", "All notes off / panic for that deck."],
      ["Mute · Solo", "Bottom row of the grid toggles mute/solo per track (column = deck)."],
      [
        "Record Arm",
        "Bottom row of the grid selects the armed deck for Note and Piano-roll modes; it stays independent of the web UI's focused deck.",
      ],
    ]),
  )
  box.push(
    h.div.class("lp-card").children(
      h.h4().children("Good to know"),
      h
        .div()
        .class("lp-text")
        .children(
          "The on-screen pads in Play → Pads are a live mirror: tap any pad or border button to do exactly what pressing the hardware does.",
        ),
      h
        .div()
        .class("lp-text")
        .children(
          "The Launchpad is put into Programmer mode automatically; unplug/replug is detected and re-wired without restarting anything.",
        ),
    ),
  )
  return h.div.class("lp-help").children(...(box as never[]))
}

const monitorSheetBody = (h: H, model: AppModel): unknown[] => {
  const state = model.monitorState
  const children: unknown[] = [
    h.button
      .id("m-sheet-mon-toggle")
      .class("btn m-mon-toggle", monitorActive(state) && "on")
      .attrs({ type: "button" })
      .on("click", () => AppMessage.ClickedMonitorToggle())
      .children(monitorSheetToggleText(state)),
    h
      .div()
      .id("m-sheet-mon-latency")
      .class("m-sub")
      .children(monitorLatencyText(state)),
  ]
  const gridChildren: unknown[] = [
    h.label().children(
      "jitter buffer",
      h.select
        .id("m-sheet-bufmode")
        .value(model.monitorMode)
        .on("change", ({ value }) =>
          AppMessage.SelectedMonitorMode({ mode: value as AppModel["monitorMode"] }),
        )
        .children(
          (["auto", "low", "balanced", "safe"] as const).map((m) =>
            h.option.attrs({ value: m }).selected(m === model.monitorMode).children(m),
          ),
        ),
    ),
  ]
  if (model.audioOutputs._tag === "Ready") {
    gridChildren.push(
      h.label().children(
        "output device",
        h.select
          .id("m-sheet-outdev")
          .value(model.monitorSink)
          .on("change", ({ value }) => AppMessage.SelectedMonitorSink({ sinkId: value }))
          .children(
            h.option.attrs({ value: "" }).selected(model.monitorSink === "").children("default output"),
            model.audioOutputs.devices.map((d) =>
              h.option.attrs({ value: d.deviceId }).selected(d.deviceId === model.monitorSink).children(d.label),
            ),
          ),
      ),
    )
  }
  children.push(h.div.class("m-mon-grid").children(...(gridChildren as never[])))
  children.push(
    h
      .div()
      .class("m-sub")
      .children(
        "Latency is the measured jitter buffer plus the audio output base latency. Hardware MIDI is not affected by browser monitoring.",
      ),
  )
  return children
}

export const sheetNode = (h: H, model: AppModel) => {
  const sheet = model.sheet
  const title =
    sheet._tag === "Decks"
      ? "Decks"
      : sheet._tag === "Monitor"
        ? "Monitor"
        : sheet._tag === "LpHelp"
          ? "Launchpad"
          : "Deck"
  const body =
    sheet._tag === "Decks"
      ? deckSheetBody(h, model, sheet.edit)
      : sheet._tag === "Monitor"
        ? monitorSheetBody(h, model)
        : sheet._tag === "LpHelp"
          ? [lpHelpBody(h, model)]
          : []
  const open = sheet._tag !== "Closed"
  const node = h
    .div()
    .id("m-sheet")
    .class("m-sheet", !open && "hidden")
    .attrs({
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": "m-sheet-title",
      tabindex: "-1",
    })
    .children(
      h.div.id("m-sheet-scrim").class("m-sheet-scrim").on("click", () => AppMessage.ClickedSheetScrim()),
      h.div.class("m-sheet-panel").attrs({ tabindex: "-1" }).children(
        h.div.class("m-sheet-grip").attrs({ "aria-hidden": "true" }),
        h.div.class("m-sheet-head").children(
          h.b.id("m-sheet-title").children(title),
          h.span.class("spacer"),
          h.button
            .id("m-sheet-close")
            .class("btn tiny")
            .attrs({ type: "button", "aria-label": "Close" })
            .on("click", () => AppMessage.ClickedSheetClose())
            .children("✕"),
        ),
        h.div.id("m-sheet-body").class("m-sheet-body").children(...(body as never[])),
      ),
    )
  return open ? node.onMount(ModalFocusMount({})) : node
}
