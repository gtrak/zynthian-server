// Pure view builders for compact header/nav, desktop topbar, main workspace,
// deck rail, surface bar and VNC pane.

import type { Html } from "effect/ui/html"
import { Mount } from "effect/ui"
import type { AppModel, MixFn, MTab, PadMode, ScaleName } from "../domain/model.js"
import { NOTE_NAMES, SCALE_ORDER } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import {
  focusDeck,
  decksOf,
  deckTitle,
  fxOf,
  instrumentSummary,
  isLaunchpadName,
  physicalDevices,
  synthOf,
} from "../core/decks.js"
import { deckColour } from "../core/launchpad.js"
import {
  monitorActive,
  monitorButtonText,
  monitorLatencyText,
  monitorPillIcon,
  monitorPillText,
  monitorTitle,
} from "../core/monitor.js"
import { isCompactViewport, routeOfHash, routeTab } from "../core/navigation.js"
import { healthButtonOf, vncVisible } from "../core/selectors.js"
import { surfaceScene } from "../core/surface.js"
import { SurfaceCanvasMount, canvasEventToMessage } from "../mounts/surface.js"
import { VncCanvasMount } from "../mounts/vnc.js"
import { rackNodes } from "./rack.js"

type H = Html.H<AppMessage>

export const mobileHeaderNode = (h: H, model: AppModel) => {
  const d = focusDeck(model)
  const syn = synthOf(d)
  const label =
    d === null
      ? "no deck"
      : `${d.title || `Deck ${d.id}`}${syn !== null && syn.name !== (d.title ?? "") ? ` · ${syn.name}` : ""}`
  const idx = d === null ? 0 : Math.max(0, decksOf(model).findIndex((x) => x.id === d.id))
  const dotColor = d === null ? "#39414f" : deckColour(idx).hex
  const state = model.monitorState
  return h.header.id("m-header").children(
    h.button
      .id("m-deck-pill")
      .attrs({ type: "button", "aria-label": "Switch deck" })
      .on("click", () => AppMessage.ClickedDeckPill())
      .children(
        h.span.id("m-deck-dot").class("dot").style({ background: dotColor }),
        h.span.id("m-deck-label").class("m-deck-label").children(label),
        h.span.class("m-chev").attrs({ "aria-hidden": "true" }).children("▾"),
      ),
    h.button
      .id("m-monitor-pill")
      .class(monitorActive(state) && "on")
      .attrs({ type: "button", "aria-label": "Monitor settings", title: monitorTitle(state) })
      .on("click", () => AppMessage.ClickedMonitorPill())
      .children(
        h.span.id("m-mon-icon").attrs({ "aria-hidden": "true" }).children(monitorPillIcon(state)),
        h.span.id("m-mon-text").class("m-mon-text").children(monitorPillText(state)),
      ),
    h.span
      .id("m-conn-dot")
      .class(
        "m-conn-dot",
        model.status.tone === "ok" && "ok",
        model.status.tone === "err" && "err",
      )
      .attr("title", model.status.text),
    h.button
      .id("m-fullscreen")
      .class("btn m-icon-btn", model.fullscreen && "on")
      .attrs({
        type: "button",
        "aria-label": model.fullscreen ? "Exit fullscreen" : "Fullscreen",
        title: model.fullscreen ? "Exit fullscreen" : "Fullscreen",
      })
      .on("click", () => AppMessage.ClickedFullscreenButton())
      .children(model.fullscreen ? "⤢" : "⛶"),
    h.button
      .id("m-panic")
      .class("btn danger")
      .attrs({ type: "button", "aria-label": "All notes off" })
      .on("click", () => AppMessage.ClickedPanicButton())
      .children("panic"),
  )
}

export const mobileNavNode = (h: H, model: AppModel) => {
  const currentTab = routeTab(routeOfHash(model.location.hash))
  const items: ReadonlyArray<readonly [MTab, string, string]> = [
    ["play", "▶", "Play"],
    ["sound", "♪", "Sound"],
    ["seq", "▦", "Seq"],
    ["mix", "🎚", "Mix"],
    ["more", "⋯", "More"],
  ]
  return h.nav
    .id("m-nav")
    .attrs({ role: "tablist", "aria-label": "Screens" })
    .children(
      items.map(([tab, icon, label]) =>
        h.button
          .class(currentTab === tab && "on")
          .attrs({
            type: "button",
            role: "tab",
            "data-mtab": tab,
            "aria-selected": `${currentTab === tab}`,
            "aria-label": label,
          })
          .on("click", () => AppMessage.ClickedNavTab({ tab }))
          .children(
            h.span.class("ico").attrs({ "aria-hidden": "true" }).children(icon),
            h.span.class("lbl").children(label),
          ),
      ),
    )
}

export const topbarNode = (h: H, model: AppModel) => {
  const devices = physicalDevices(model)
  const state = model.monitorState
  const seqActive = routeTab(routeOfHash(model.location.hash)) === "seq"
  const visibleStatusClass = model.status.tone === "ok" ? "ok" : model.status.tone === "err" ? "err" : ""
  const healthButton = healthButtonOf(model.health)
  const outputs = model.audioOutputs
  const outOptions =
    outputs._tag === "Ready"
      ? [
          h.option.attrs({ value: "" }).selected(model.monitorSink === "").children("default output"),
          outputs.devices.map((d) =>
            h.option.attrs({ value: d.deviceId }).selected(d.deviceId === model.monitorSink).children(d.label),
          ),
        ]
      : []
  return h.header.id("topbar").children(
    h.span.class("brand").children("zynthian"),
    h.span.id("status").class("status", visibleStatusClass).children(model.status.text),
    h.button
      .id("health-btn")
      .class("btn", healthButton.tone !== "neutral" && `health-${healthButton.tone}`)
      .attrs({ type: "button", title: healthButton.title, "aria-label": "System health" })
      .on("click", () => AppMessage.ClickedHealthButton())
      .children(healthButton.text),
    h.span.id("inputs").class("inputs").children(
      devices.map((d) => {
        const follows = d.zmips.some((z) => model.devFollow.includes(z))
        return h.button
          .class("chip", follows && "follow")
          .attrs({
            type: "button",
            title: d.uids.filter((u): u is string => u !== null).join("\n"),
          })
          .on("click", () => AppMessage.ClickedDeviceChip({ name: d.name }))
          .children(`${isLaunchpadName(d.name) ? "▦ " : "🎹 "}${d.name}${follows ? " → focus" : ""}`)
      }),
    ),
    h.span.class("spacer"),
    h.select
      .id("outdev")
      .class("btn")
      .attrs({ title: "monitor output device", "aria-label": "monitor output device" })
      .style({ display: outputs._tag === "Ready" ? "" : "none" })
      .value(model.monitorSink)
      .on("change", ({ value }) => AppMessage.SelectedMonitorSink({ sinkId: value }))
      .children(outOptions.flat()),
    h.button
      .id("monitor")
      .class("btn", monitorActive(state) && "on")
      .attrs({ type: "button", title: "listen to the box output" })
      .on("click", () => AppMessage.ClickedMonitorToggle())
      .children(monitorButtonText(state)),
    h.span.id("latency").class("latency").children(
      state._tag === "On" ? monitorLatencyText(state) : "",
    ),
    h.select
      .id("bufmode")
      .class("btn")
      .attrs({ title: "monitor jitter buffer", "aria-label": "monitor jitter buffer" })
      .value(model.monitorMode)
      .on("change", ({ value }) =>
        AppMessage.SelectedMonitorMode({ mode: value as AppModel["monitorMode"] }),
      )
      .children(
        (["auto", "low", "balanced", "safe"] as const).map((m) =>
          h.option.attrs({ value: m }).selected(m === model.monitorMode).children(m),
        ),
      ),
    h.button
      .id("mixer-btn")
      .class("btn")
      .attrs({ type: "button", title: "mixer" })
      .on("click", () => AppMessage.ClickedMixerButton())
      .children("mixer"),
    h.button
      .id("seq-btn")
      .class("btn", seqActive && "on")
      .attrs({ type: "button", title: "sequence" })
      .on("click", () => AppMessage.ClickedNavTab({ tab: seqActive ? "play" : "seq" }))
      .children("sequence"),
    h.button
      .id("snap-btn")
      .class("btn")
      .attrs({ type: "button", title: "snapshots and ZS3" })
      .on("click", () => AppMessage.ClickedSnapshotsButton())
      .children("snapshots"),
    h.button
      .id("setlist-btn")
      .class("btn", model.setlistOpen && "on")
      .attrs({ type: "button", title: "performance setlist" })
      .on("click", () => AppMessage.ClickedSetlistButton())
      .children("setlist"),
    h.button
      .id("screen-btn")
      .class("btn", model.desktopVncOpen && "on")
      .attrs({ type: "button", title: "zynthian UI over VNC" })
      .on("click", () => AppMessage.ClickedDesktopScreenButton())
      .children("screen"),
    h.button
      .id("fullscreen-btn")
      .class("btn", model.fullscreen && "on")
      .attrs({
        type: "button",
        title: model.fullscreen ? "Exit fullscreen" : "Fullscreen",
        "aria-label": model.fullscreen ? "Exit fullscreen" : "Fullscreen",
      })
      .on("click", () => AppMessage.ClickedFullscreenButton())
      .children(model.fullscreen ? "⤢" : "⛶"),
    h.button
      .id("panic")
      .class("btn danger")
      .attrs({ type: "button", title: "all notes off" })
      .on("click", () => AppMessage.ClickedPanicButton())
      .children("panic"),
  )
}

export const padOptsNode = (h: H, model: AppModel): unknown[] => {
  const compact = isCompactViewport(model.viewport)
  const lp = model.lp
  if (model.surface !== "pads") {
    // Keys surface: octave stepping, the current octave and Launchpad help are
    // shared by the desktop surface bar and the compact Play screen.
    return [
      h.button
        .id("oct-down")
        .class("tab")
        .attrs({ type: "button", title: "octave down", "aria-label": "octave down" })
        .on("click", () => AppMessage.ClickedOctaveShift({ delta: -12 }))
        .children("− oct"),
      h.span.id("oct-label").class("hint").children(`C${Math.floor(model.octave / 12) - 1}`),
      h.button
        .id("oct-up")
        .class("tab")
        .attrs({ type: "button", title: "octave up", "aria-label": "octave up" })
        .on("click", () => AppMessage.ClickedOctaveShift({ delta: 12 }))
        .children("+ oct"),
      h.button
        .id("lp-help-btn")
        .class("tab")
        .attrs({ type: "button", title: "How to use the Launchpad", "aria-label": "Launchpad help" })
        .on("click", () => AppMessage.ClickedLpHelp())
        .children(compact ? "?" : "launchpad help"),
    ]
  }
  const mode = lp.padMode
  const nodes: unknown[] = [
    h.select
      .class("btn")
      .attrs({ title: "what the pad grid does" })
      .value(mode)
      .on("change", ({ value }) => AppMessage.SelectedPadMode({ padMode: value as PadMode }))
      .children(
        h.option.attrs({ value: "stepper" }).selected(mode === "stepper").children("stepper"),
        h.option.attrs({ value: "notes" }).selected(mode === "notes").children("notes"),
        h.option.attrs({ value: "roll" }).selected(mode === "roll").children("piano roll"),
        h.option.attrs({ value: "setlist" }).selected(mode === "setlist").children("setlist"),
      ),
  ]
  if (mode === "stepper") {
    nodes.push(
      h.button
        .class("tab")
        .attrs({ type: "button", title: "previous 8 steps" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 1 }))
        .children("‹"),
      h.span.class("hint").children(`${lp.padPage * 8 + 1}–${lp.padPage * 8 + 8}`),
      h.button
        .class("tab")
        .attrs({ type: "button", title: "next 8 steps" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 0 }))
        .children("›"),
    )
  } else if (mode === "roll") {
    const low = lp.rollBase % 12
    const lowOct = Math.floor(lp.rollBase / 12) - 1
    const hi = lp.rollBase + 7
    const hiName = NOTE_NAMES[hi % 12] ?? "C"
    const hiOct = Math.floor(hi / 12) - 1
    nodes.push(
      h.button
        .class("tab")
        .attrs({ type: "button", title: "pitch window down 8" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 1 }))
        .children("▼"),
      h.span.class("hint").children(`${NOTE_NAMES[low] ?? "C"}${lowOct} – ${hiName}${hiOct}`),
      h.button
        .class("tab")
        .attrs({ type: "button", title: "pitch window up 8" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 0 }))
        .children("▲"),
      h.button
        .class("tab")
        .attrs({ type: "button", title: "previous 8 steps" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 2 }))
        .children("‹"),
      h.span.class("hint").children(`${lp.padPage * 8 + 1}–${lp.padPage * 8 + 8}`),
      h.button
        .class("tab")
        .attrs({ type: "button", title: "next 8 steps" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 3 }))
        .children("›"),
    )
  } else if (mode === "setlist") {
    nodes.push(
      h.button
        .class("tab")
        .attrs({ type: "button", title: "previous setlist page" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 1 }))
        .children("▼"),
      h.span.class("hint").children(`page ${lp.setlistPage + 1}/2`),
      h.button
        .class("tab")
        .attrs({ type: "button", title: "next setlist page" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 0 }))
        .children("▲"),
      h.button
        .class("tab")
        .attrs({ type: "button", title: "previous setlist item" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 2 }))
        .children("‹"),
      h.button
        .class("tab")
        .attrs({ type: "button", title: "next setlist item" })
        .on("click", () => AppMessage.ClickedPadNav({ top: 3 }))
        .children("›"),
    )
  } else {
    nodes.push(
      h.select
        .class("btn")
        .attrs({ title: "root note" })
        .value(String(lp.root))
        .on("change", ({ value }) => AppMessage.SelectedPadRoot({ root: Number(value) }))
        .children(
          NOTE_NAMES.map((n, i) =>
            h.option.attrs({ value: String(i) }).selected(i === lp.root).children(n),
          ),
        ),
      h.select
        .class("btn")
        .attrs({ title: "scale" })
        .value(lp.scale)
        .on("change", ({ value }) => AppMessage.SelectedPadScale({ scale: value as ScaleName }))
        .children(
          SCALE_ORDER.map((n) =>
            h.option.attrs({ value: n }).selected(n === lp.scale).children(n),
          ),
        ),
    )
  }
  const mixOptions: ReadonlyArray<MixFn> = ["none", "volume", "pan", "stop", "mute", "solo", "arm"]
  if (mode !== "setlist") {
    nodes.push(
      h.select
        .class("btn")
        .attrs({ title: "mixer function (the Launchpad's right column)" })
        .value(lp.mixFn)
        .on("change", ({ value }) => AppMessage.SelectedPadMixFn({ mixFn: value as MixFn }))
        .children(
          mixOptions.map((f) =>
            h.option
              .attrs({ value: f })
              .selected(lp.mixFn === f)
              .children(f === "none" ? "mixer: off" : `mixer: ${f}`),
          ),
        ),
    )
  }
  nodes.push(
    h.button
      .id("lp-help-btn")
      .class("tab")
      .attrs({ type: "button", title: "How to use the Launchpad", "aria-label": "Launchpad help" })
      .on("click", () => AppMessage.ClickedLpHelp())
      .children(compact ? "?" : "launchpad help"),
  )
  return nodes
}

export const deckRail = (h: H, model: AppModel) => {
  const list = decksOf(model)
  const focus = focusDeck(model)
  return h.aside.id("decks").children(
    list.length === 0 ? h.div.class("hint").children("No decks yet — tap “＋ deck”") : null,
    list.map((d, di) => {
      const syn = synthOf(d)
      const fxs = fxOf(d)
      const focused = focus !== null && d.id === focus.id
      return h.div
        .class("deck", focused && "focused")
        .children(
          h.button
            .class("deck-main")
            .attrs({ type: "button", "aria-label": `Focus ${deckTitle(d)}` })
            .on("click", () => AppMessage.ClickedDeckCard({ deckId: d.id }))
            .children(
              h.span.class("name").children(
                h.span.class("dot").style({ background: deckColour(di).hex }),
                deckTitle(d),
              ),
              h.span.class("inst").children(instrumentSummary(d)),
              h.span.class("meta").children(
                `ch ${d.midiChan ?? "—"}`,
                h.span.class("lvl").children(
                  h.i().style({ width: `${Math.round(d.mixer.level * 100)}%` }),
                ),
              ),
            ),
          h.div.class("deck-strip").children(
            ...(fxs.map((p) =>
              h.button
                .class("mini deck-fx-chip", p.bypassed && "bypassed")
                .attrs({
                  type: "button",
                  title: p.bypassed ? `${p.name} (bypassed) — edit parameters` : `edit ${p.name}`,
                  "aria-label": `edit ${p.name} on ${deckTitle(d)}`,
                })
                .on("click", () => AppMessage.ClickedDeckCardFx({ deckId: d.id, procId: p.id }))
                .children(p.bypassed ? `${p.name} · off` : p.name),
            ) as never[]),
            syn !== null
              ? h.button
                  .class("mini deck-fx-add")
                  .attrs({
                    type: "button",
                    title: "add an effect to this deck",
                    "aria-label": `add effect to ${deckTitle(d)}`,
                  })
                  .on("click", () => AppMessage.ClickedDeckCardFxAdd({ deckId: d.id }))
                  .children("＋ fx")
              : null,
            h.span.class("spacer"),
            h.button
              .class("mini deck-mute", d.mixer.mute && "on")
              .attrs({
                type: "button",
                "aria-pressed": `${d.mixer.mute}`,
                title: d.mixer.mute ? `unmute ${deckTitle(d)}` : `mute ${deckTitle(d)}`,
                "aria-label": `mute ${deckTitle(d)}`,
              })
              .on("click", () => AppMessage.ClickedMixerMute({ chainId: d.id }))
              .children("M"),
          ),
          focused
            ? h.div.class("deck-actions").children(
                h.button
                  .class("mini")
                  .attrs({
                    type: "button",
                    title: `previous preset on focused deck ${deckTitle(d)}`,
                    "aria-label": "previous preset",
                  })
                  .disabled(syn === null)
                  .on("click", () => AppMessage.ClickedSoundPresetPrev())
                  .children("‹"),
                h.button
                  .class("mini")
                  .attrs({
                    type: "button",
                    title: `next preset on focused deck ${deckTitle(d)}`,
                    "aria-label": "next preset",
                  })
                  .disabled(syn === null)
                  .on("click", () => AppMessage.ClickedSoundPresetNext())
                  .children("›"),
                h.button
                  .class("mini")
                  .attrs({ type: "button" })
                  .on("click", () => AppMessage.ClickedDeckCardPresets({ deckId: d.id }))
                  .children("presets"),
                h.button
                  .class("mini")
                  .attrs({ type: "button" })
                  .on("click", () => AppMessage.ClickedDeckCardInstrument({ deckId: d.id }))
                  .children("instrument"),
                h.button
                  .class("mini")
                  .attrs({ type: "button" })
                  .on("click", () => AppMessage.ClickedDeckCardRename({ deckId: d.id }))
                  .children("rename"),
                h.button
                  .class("mini danger")
                  .attrs({ type: "button" })
                  .on("click", () => AppMessage.ClickedDeckCardDelete({ deckId: d.id }))
                  .children("delete"),
              )
            : null,
        )
    }),
    h.button
      .class("btn wide")
      .attrs({ type: "button" })
      .on("click", () => AppMessage.ClickedAddDeckButton())
      .children("＋ deck"),
  )
}

const lpArmedText = (model: AppModel): string => {
  if (model.surface !== "pads") return ""
  const connected = model.lp.devices.length > 0
  if (model.lp.padMode === "setlist") {
    const count = model.lp.setlistItems.length
    const page = `setlist page ${model.lp.setlistPage + 1}/2 (${count} item${count === 1 ? "" : "s"})`
    return connected
      ? `Launchpad connected · ${page}`
      : `No Launchpad detected on USB — plug it in · touch mirror ${page}`
  }
  const armed = decksOf(model).find((d) => d.id === model.lp.armedDeck)
  const title = model.lp.armedTitle || armed?.title || (model.lp.armedDeck !== null ? `Deck ${model.lp.armedDeck}` : "—")
  return connected
    ? `Launchpad connected · pads play ${title} (ch ${model.lp.armedChan})`
    : `No Launchpad detected on USB — plug it in · touch mirror plays ${title} (ch ${model.lp.armedChan})`
}

export const mainNode = (h: H, model: AppModel) => {
  const vnc = vncVisible(model)
  return h.main.id("main").children(
    deckRail(h, model),
    h.section.id("center").children(
      h.div.id("surface-bar").children(
        h.div.class("surface-tabs").children(
          h.button
            .id("surface-keys")
            .class("tab", model.surface === "keys" && "on")
            .attrs({ type: "button", title: "piano keyboard" })
            .on("click", () => AppMessage.ClickedSurface({ surface: "keys" }))
            .children("keys"),
          h.button
            .id("surface-pads")
            .class("tab", model.surface === "pads" && "on")
            .attrs({ type: "button", title: "8x8 pads (Launchpad mirror)" })
            .on("click", () => AppMessage.ClickedSurface({ surface: "pads" }))
            .children("pads"),
        ),
        h.span.id("pad-opts").class("pad-opts").children(...(padOptsNode(h, model) as never[])),
        h
          .span()
          .id("lp-armed")
          .class("lp-armed", model.surface === "pads" && model.lp.devices.length === 0 && "offline")
          .children(lpArmedText(model)),
        h.span.class("spacer"),
        h.button
          .id("follow-btn")
          .class("tab", model.followFocus && "on")
          .attrs({ type: "button", title: "hardware inputs play the focused deck" })
          .on("click", () => AppMessage.ClickedFollowButton())
          .children("follow focus"),
      ),
      h.canvas
        .id("surface")
        .attrs({
          role: "application",
          "aria-label":
            model.surface === "pads"
              ? "Launchpad pad mirror — tap pads to play"
              : "On-screen piano keyboard — tap or drag keys to play",
        })
        .onMount(
          SurfaceCanvasMount({ scene: surfaceScene(model) }).pipe(Mount.map(canvasEventToMessage)),
        ),
      h.div.id("rack").children(...(rackNodes(h, model) as never[])),
    ),
    h.aside
      .id("screen-pane")
      .class(!vnc && "hidden")
      .children(
        vnc
          ? h.canvas
              .class("vnc-canvas")
              .onMount(
                VncCanvasMount({}).pipe(
                  Mount.map((event) => AppMessage.VncStatusChanged({ status: event.status })),
                ),
              )
          : null,
      ),
  )
}

