// Pure view builder for the Akai MPK mini play profile panel. Shared by the
// compact More → Devices page and the desktop device-info overlay, so it only
// renders compact-friendly cards, buttons and selects.

import type { Html } from "effect/ui/html"
import type { AppModel, MpkDeckSummary, MpkKnobAction } from "../domain/model.js"
import { MPK_DEFAULT_KNOB_ACTIONS, MPK_KNOB_ACTIONS, MPK_KNOB_COUNT } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"

type H = Html.H<AppMessage>

const knobLabel = (index: number): string => `${index < 4 ? "A" : "B"}${(index % 4) + 1}`

const knobActionLabel = (action: MpkKnobAction): string => {
  switch (action) {
    case "none":
      return "none — pass through"
    case "presets":
      return "presets — select sound on focused deck"
    case "focusDeck":
      return "focusDeck — select focused deck"
    case "rack1":
      return "rack 1 — focused synth param 1"
    case "rack2":
      return "rack 2 — focused synth param 2"
    case "rack3":
      return "rack 3 — focused synth param 3"
    case "rack4":
      return "rack 4 — focused synth param 4"
    case "rack5":
      return "rack 5 — focused synth param 5"
    case "rack6":
      return "rack 6 — focused synth param 6"
    case "rack7":
      return "rack 7 — focused synth param 7"
    case "rack8":
      return "rack 8 — focused synth param 8"
    case "level":
      return "level — focused deck volume"
    case "balance":
      return "balance — focused deck pan"
  }
}

const mpkKnobActionOf = (value: string): MpkKnobAction =>
  MPK_KNOB_ACTIONS.find((action) => action === value) ?? "none"

const isMidiChan = (value: number): boolean =>
  Number.isInteger(value) && value >= 0 && value <= 15

const deckChanOptions = (
  decks: ReadonlyArray<MpkDeckSummary>,
): ReadonlyArray<{ readonly chan: number; readonly label: string }> => {
  const seen = new Set<number>()
  const options: Array<{ readonly chan: number; readonly label: string }> = []
  for (const deck of decks) {
    if (deck.chan === null || !isMidiChan(deck.chan) || seen.has(deck.chan)) continue
    seen.add(deck.chan)
    const title = deck.title || `Deck ${deck.id}`
    options.push({ chan: deck.chan, label: `${title} (ch ${deck.chan})` })
  }
  return options
}

const CHAN_VALUE = /^chan:(0|[1-9]\d*)$/

const chanFromValue = (value: string): number | null | undefined => {
  if (value === "follow") return null
  if (!CHAN_VALUE.test(value)) return undefined
  const chan = Number(value.slice(5))
  return isMidiChan(chan) ? chan : undefined
}

const chanSelect = (
  h: H,
  options: {
    readonly id: string
    readonly ariaLabel: string
    readonly followLabel: string
    readonly selected: number | null
    readonly decks: ReadonlyArray<MpkDeckSummary>
    readonly onChan: (chan: number | null) => AppMessage
  },
) => {
  const deckOptions = deckChanOptions(options.decks)
  const savedChan =
    options.selected !== null && isMidiChan(options.selected) ? options.selected : null
  const savedHasDeck = savedChan !== null && deckOptions.some((deck) => deck.chan === savedChan)
  return h.select
    .id(options.id)
    .attrs({ "aria-label": options.ariaLabel })
    .value(savedChan === null ? "follow" : `chan:${savedChan}`)
    .on("change", ({ value }) => {
      const chan = chanFromValue(value)
      return chan === undefined ? undefined : options.onChan(chan)
    })
    .children(
      h.option
        .attrs({ value: "follow" })
        .selected(savedChan === null)
        .children(options.followLabel),
      savedChan !== null && !savedHasDeck
        ? h.option
            .attrs({ value: `chan:${savedChan}` })
            .selected(true)
            .children(`channel ${savedChan} (no deck)`)
        : null,
      deckOptions.map((deck) =>
        h.option
          .attrs({ value: `chan:${deck.chan}` })
          .selected(savedChan === deck.chan)
          .children(deck.label),
      ),
    )
}

const connectedCard = (h: H, model: AppModel) => {
  const mpk = model.mpk
  if (mpk.devices.length === 0) {
    return h.div.class("lp-card lp-warn").children(
      h.h4().children("No MPK mini play detected on USB"),
      h
        .div()
        .class("lp-text")
        .children(
          "Plug in your Akai MPK mini play (or mk3) with a USB data cable. It is detected automatically within ~2 seconds, including after unplug/replug. Settings below stay editable and apply once a device is connected.",
        ),
    )
  }
  return h.div.class("lp-card").children(
    h.h4().children("MPK mini play connected"),
    h.div.class("lp-state").children(
      mpk.devices.map((d) =>
        h.span.class("lp-pill").children(`${d.name} · capture ${d.capture} · ${d.kind}`),
      ),
      h.span.class("lp-pill").children(`Owned: ${mpk.owned ? "yes" : "no"}`),
    ),
    h
      .div()
      .class("lp-text")
      .children(
        "Rust hardware profile owns this device; keys/pads are routed in the realtime callback.",
      ),
  )
}

const focusedCard = (h: H, model: AppModel) => {
  const mpk = model.mpk
  const hasFocused = mpk.focusedDeck !== null
  const focusedTitle =
    mpk.focusedTitle ?? (mpk.focusedDeck !== null ? `Deck ${mpk.focusedDeck}` : null)
  const deckLabel =
    hasFocused && focusedTitle !== null
      ? `${focusedTitle}${mpk.focusedChan !== null ? ` · ch ${mpk.focusedChan}` : ""}`
      : "no focused deck"
  const presetLabel = hasFocused
    ? [mpk.focusedEngine, mpk.focusedBank, mpk.focusedPreset ?? "no preset"]
        .filter((part): part is string => part !== null && part !== "")
        .join(" · ")
    : "no focused deck"
  return h.div.class("lp-card").children(
    h.h4().children("Focused deck & preset"),
    h.div.class("lp-state").children(
      h.span.class("lp-pill").attrs({ id: "mpk-deck" }).children(deckLabel),
      h.span.class("lp-pill").attrs({ id: "mpk-preset" }).children(presetLabel),
    ),
    h.div.class("snap-actions").children(
      h.button
        .id("mpk-prev-deck")
        .class("btn")
        .attrs({
          type: "button",
          title: "Knob A2 (focus deck) — previous deck",
          "aria-label": "previous deck (Knob A2 focus deck)",
        })
        .disabled(!hasFocused)
        .on("click", () => AppMessage.ClickedMpkFocusStep({ step: -1 }))
        .children("‹ deck"),
      h.button
        .id("mpk-next-deck")
        .class("btn")
        .attrs({
          type: "button",
          title: "Knob A2 (focus deck) — next deck",
          "aria-label": "next deck (Knob A2 focus deck)",
        })
        .disabled(!hasFocused)
        .on("click", () => AppMessage.ClickedMpkFocusStep({ step: 1 }))
        .children("deck ›"),
      h.button
        .id("mpk-prev-preset")
        .class("btn")
        .attrs({
          type: "button",
          title: "Knob A1 (presets) — previous preset on the focused deck",
          "aria-label": "previous preset (Knob A1 presets)",
        })
        .disabled(!hasFocused)
        .on("click", () => AppMessage.ClickedMpkPresetStep({ step: -1 }))
        .children("‹ preset"),
      h.button
        .id("mpk-next-preset")
        .class("btn")
        .attrs({
          type: "button",
          title: "Knob A1 (presets) — next preset on the focused deck",
          "aria-label": "next preset (Knob A1 presets)",
        })
        .disabled(!hasFocused)
        .on("click", () => AppMessage.ClickedMpkPresetStep({ step: 1 }))
        .children("preset ›"),
    ),
    mpk.lastAction !== null
      ? h.div.id("mpk-last-action").class("m-sub").children(`Last action: ${mpk.lastAction}`)
      : null,
    model.mpkError !== null
      ? h.div.id("mpk-error").class("snap-warn").children(model.mpkError)
      : null,
  )
}

const routingCard = (h: H, model: AppModel) => {
  const mpk = model.mpk
  const targetLabel = (title: string | null, target: number): string =>
    title !== null && title !== "" ? title : `ch ${target}`
  return h.div.class("lp-card").children(
    h.h4().children("Routing"),
    h.label().class("lp-row").children(
      h.span.class("lp-key").children("Keys target"),
      chanSelect(h, {
        id: "mpk-keys-deck",
        ariaLabel: "keys target channel",
        followLabel: "Follow focused deck",
        selected: mpk.keysChan,
        decks: mpk.decks,
        onChan: (chan) => AppMessage.SelectedMpkKeysChan({ chan }),
      }),
    ),
    h.label().class("lp-row").children(
      h.span.class("lp-key").children("Pads target"),
      chanSelect(h, {
        id: "mpk-pads-deck",
        ariaLabel: "pads target channel",
        followLabel: "Follow keys",
        selected: mpk.padsChan,
        decks: mpk.decks,
        onChan: (chan) => AppMessage.SelectedMpkPadsChan({ chan }),
      }),
    ),
    h
      .span()
      .id("mpk-targets")
      .class("lp-text")
      .children(
        `keys → ${targetLabel(mpk.keysTitle, mpk.keysTarget)} · pads → ${targetLabel(mpk.padsTitle, mpk.padsTarget)}`,
      ),
    h
      .div()
      .class("lp-text")
      .children(
        "Pads play the focused deck by default; select a percussion deck as the pads target for drum pads (pad notes are passed through unchanged).",
      ),
    h
      .div()
      .class("lp-text")
      .children(
        "Keys/pads targets are stable MIDI channels, so they survive deck recovery/restarts.",
      ),
  )
}

const knobsCard = (h: H, model: AppModel) => {
  const mpk = model.mpk
  const rows = Array.from({ length: MPK_KNOB_COUNT }, (_, index) => {
    const action = mpk.knobActions[index] ?? MPK_DEFAULT_KNOB_ACTIONS[index] ?? "none"
    const cc = mpk.knobCcs[index]
    const rawValue = mpk.knobValues[index] ?? null
    const label = knobLabel(index)
    return h.div.class("lp-row mpk-knob-row").children(
      h.span.class("lp-key").children(`${label}${cc === undefined ? "" : ` · CC ${cc}`}`),
      h.select
        .id(`mpk-knob-${index}`)
        .attrs({ "aria-label": `${label} knob action` })
        .value(action)
        .on("change", ({ value }) =>
          AppMessage.SelectedMpkKnobAction({ index, action: mpkKnobActionOf(value) }),
        )
        .children(
          MPK_KNOB_ACTIONS.map((option) =>
            h.option
              .attrs({ value: option })
              .selected(option === action)
              .children(knobActionLabel(option)),
          ),
        ),
      h
        .span()
        .class("lp-pill")
        .attrs({ title: rawValue === null ? "raw knob value (no CC yet)" : "raw knob value 0–127" })
        .children(rawValue === null ? "—" : String(rawValue)),
    )
  })
  return h.div.class("lp-card").children(
    h.h4().children("Q-Link knobs"),
    h
      .div()
      .class("lp-text")
      .children(
        "Knobs send MIDI CCs in USB mode (gen1 CC 48–55, mk3 CC 70–77); mapped knob CCs are consumed by the profile.",
      ),
    ...rows,
    h
      .div()
      .class("lp-text")
      .children(
        "A1 is the default sound/instrument selector knob; changing it updates the focused deck's preset immediately.",
      ),
  )
}

const hardwareCard = (h: H) => {
  const row = (key: string, text: string) =>
    h.div.class("lp-row").children(
      h.span.class("lp-key").children(key),
      h.span.class("lp-text").children(text),
    )
  return h.div.class("lp-card").children(
    h.h4().children("Hardware reference"),
    row(
      "Keys / pads",
      "Keys, joystick and sustain play the focused deck (or the keys target); pads play the pads target; Pad Bank A/B notes are forwarded unchanged.",
    ),
    row(
      "Selector Knob",
      "The hardware Selector Knob selects the MPK's own internal 128 sounds and is not sent over USB MIDI — use Knob A1 (or the prev/next preset buttons) to select Zynthian presets.",
    ),
    row(
      "Internal Sounds",
      "Turn Internal Sounds OFF on the device for Zynthian use; otherwise its internal speaker plays and the knobs control internal FX instead of the assigned CCs.",
    ),
    row(
      "Device features",
      "Arpeggiator, Note Repeat, Full Level, Octave, Tap Tempo and the joystick run on the device and pass through unchanged.",
    ),
  )
}

export const mpkProfileBody = (h: H, model: AppModel): unknown[] => [
  connectedCard(h, model),
  focusedCard(h, model),
  routingCard(h, model),
  knobsCard(h, model),
  hardwareCard(h),
]
