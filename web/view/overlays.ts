// Pure view builders for desktop overlays: instrument/preset browser, device
// routing sheet, rename/delete dialogs, Launchpad help and snapshots.

import type { Html } from "effect/ui/html"
import type { AppModel, DeviceRouteMode, Processor } from "../domain/model.js"
import { DeviceRouteMode as DeviceRouteModeSchema } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import {
  deckTitle,
  decksOf,
  isLaunchpadName,
  physicalDevices,
  searchEngines,
  synthOf,
  type PhysicalDevice,
} from "../core/decks.js"
import { isCompactViewport } from "../core/navigation.js"
import { lpHelpBody } from "./sheets.js"
import { setlistPanelBody } from "./setlist.js"
import { snapshotPanelBody } from "./snapshots.js"

type H = Html.H<AppMessage>

const engineList = (h: H, model: AppModel, query: string, onPick: (engineCode: string) => AppMessage) => {
  const catalog = model.engineCatalog
  if (catalog._tag === "Idle" || catalog._tag === "Loading") {
    return [h.div.class("hint").children("loading instruments…")]
  }
  if (catalog._tag === "Failed") {
    return [
      h.div.class("hint").style({ color: "var(--danger)" }).children(catalog.message),
      h.div.class("snap-actions").children(
        h.button
          .class("btn tiny")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedRetryEngineCatalog())
          .children("retry"),
      ),
    ]
  }
  const engines = searchEngines(catalog.engines, query, "sound")
  if (engines.length === 0) return [h.div.class("hint").children("no instruments match")]
  return engines.map((e) =>
    h.button
      .class("browser-item")
      .attrs({ type: "button" })
      .on("click", () => onPick(e.code))
      .children(
        h.span.class("bi-name").children(e.name),
        h.span.class("bi-cat").children(e.cat || e.type || ""),
      ),
  )
}

const enginesOverlay = (h: H, model: AppModel, deckId: number | null, query: string) => {
  const deck = deckId === null ? null : decksOf(model).find((d) => d.id === deckId) ?? null
  const head = h.div.class("modal-head").children(
    h.b().children(deck === null ? "New deck — pick an instrument" : `Instrument for ${deckTitle(deck)}`),
    h.span.class("spacer"),
    h.button
      .class("btn")
      .attrs({ type: "button" })
      .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
      .children("close"),
  )
  return h.div.class("modal").children(
    head,
    h.input
      .class("search")
      .attrs({ type: "search", placeholder: "search instruments…", autocomplete: "off" })
      .value(query)
      .on("input", ({ value }) => AppMessage.UpdatedOverlayEngineQuery({ query: value })),
    h.div.class("browser-list").children(
      ...(engineList(h, model, query, (engineCode) => AppMessage.ClickedOverlayEngine({ engineCode })) as never[]),
    ),
  )
}

const presetsOverlay = (h: H, model: AppModel) => {
  const overlay = model.browserOverlay
  if (overlay._tag !== "Presets") return null
  const deck = decksOf(model).find((d) => d.id === overlay.deckId) ?? null
  const syn = synthOf(deck)
  const head = h.div.class("modal-head").children(
    h.b().children(`Presets — ${syn?.name ?? "instrument"}`),
    h.span.class("spacer"),
    h.button
      .class("btn")
      .attrs({ type: "button" })
      .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
      .children("close"),
  )
  const banks = h.div.class("banks").children(
    overlay.banks.map((b) =>
      h.button
        .class("browser-chip", b.index === overlay.bank && "on")
        .attrs({ type: "button", "data-i": String(b.index) })
        .on("click", () => AppMessage.SelectedOverlayBank({ bank: b.index }))
        .children(b.name),
    ),
  )
  const listChildren: unknown[] = []
  if (overlay.error !== null) {
    listChildren.push(
      h.div.class("hint").style({ color: "var(--danger)" }).children(overlay.error),
      h.div.class("snap-actions").children(
        h.button
          .class("btn tiny")
          .attrs({ type: "button" })
          .on("click", () =>
            AppMessage.SelectedOverlayBank({ bank: overlay.bank }),
          )
          .children("retry"),
      ),
    )
  } else if (overlay.loading && overlay.presets.length === 0) {
    listChildren.push(h.div.class("hint").children("loading presets…"))
  } else if (overlay.presets.length === 0) {
    listChildren.push(h.div.class("hint").children("no presets found"))
  } else {
    for (const p of overlay.presets) {
      listChildren.push(
        h.button
          .class("browser-item", syn?.preset !== null && p.name === syn?.preset && "on")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedOverlayPreset({ index: p.index }))
          .children(p.name),
      )
    }
  }
  const list = h.div.class("browser-list").children(...(listChildren as never[]))
  return h.div.class("modal split").children(head, h.div.class("cols").children(banks, list))
}

export const deviceRows = (h: H, model: AppModel, dev: PhysicalDevice, context: "overlay" | "page"): unknown[] => {
  const rules = model.routes._tag === "Ready" ? model.routes.rules : []
  const ds = decksOf(model).filter((d) => d.midiChan !== null)
  return dev.zmips.map((zmip, i) => {
    const capture = dev.caps[i] ?? 0
    const rule = rules.find((r) => r.dev === capture)
    const follows = model.devFollow.includes(zmip)
    const draft = model.routeDrafts.find((d) => d.dev === capture)
    const lo = draft?.lo ?? String(rule?.lo ?? 0)
    const hi = draft?.hi ?? String(rule?.hi ?? 127)
    const currentValue = rule !== undefined ? `deck:${rule.chan}` : follows ? "follow" : "native"
    const currentMode: DeviceRouteMode = rule !== undefined
      ? DeviceRouteModeSchema.Deck({ chan: rule.chan })
      : follows
        ? DeviceRouteModeSchema.Follow()
        : DeviceRouteModeSchema.Native()
    const onSelect = (value: string): AppMessage => {
      const mode: DeviceRouteMode = value === "follow"
        ? DeviceRouteModeSchema.Follow()
        : value.startsWith("deck:")
          ? DeviceRouteModeSchema.Deck({ chan: Number(value.slice(5)) })
          : DeviceRouteModeSchema.Native()
      return AppMessage.SelectedDeviceRouteMode({
        deviceName: dev.name,
        capture,
        zmip,
        mode,
      })
    }
    const select = h.select
      .class("btn")
      .value(currentValue)
      .on("change", ({ value }) => onSelect(value))
      .children(
        h.option.attrs({ value: "native" }).selected(currentValue === "native").children("by MIDI channel"),
        h.option.attrs({ value: "follow" }).selected(currentValue === "follow").children("follow focus"),
        ds.map((d) =>
          h.option
            .attrs({ value: `deck:${d.midiChan}` })
            .selected(rule !== undefined && rule.chan === d.midiChan)
            .children(`→ ${deckTitle(d)}`),
        ),
      )
    const loInput = h.input
      .class("seq-note")
      .attrs({ type: "number", min: "0", max: "127", title: "lowest note" })
      .value(lo)
      .on("input", ({ value }) => AppMessage.UpdatedRouteLo({ dev: capture, value }))
    const hiInput = h.input
      .class("seq-note")
      .attrs({ type: "number", min: "0", max: "127", title: "highest note" })
      .value(hi)
      .on("input", ({ value }) => AppMessage.UpdatedRouteHi({ dev: capture, value }))
    void context
    return h.div.class("dev-row").children(
      h.span.class("bi-name").children(`${dev.name}${dev.zmips.length > 1 ? ` · port ${i + 1}` : ""}`),
      select,
      h.span.class("range").children(
        "notes ",
        loInput,
        "–",
        hiInput,
        h.button
          .class("mini")
          .attrs({ type: "button" })
          .on("click", () =>
            AppMessage.SelectedDeviceRouteMode({
              deviceName: dev.name,
              capture,
              zmip,
              mode: currentMode,
            }),
          )
          .children("apply"),
      ),
    )
  })
}

export const deviceRoutingContent = (h: H, model: AppModel, dev: PhysicalDevice, context: "overlay" | "page") => {
  const routes = model.routes
  if (routes._tag === "Idle" || routes._tag === "Loading") {
    return [h.div.class("hint").children("loading routing rules…")]
  }
  if (routes._tag === "Failed") {
    return [
      h.div.class("hint").style({ color: "var(--danger)" }).children(routes.message),
      h.div.class("snap-actions").children(
        h.button
          .class("btn tiny")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedRetryRoutes())
          .children("retry"),
      ),
    ]
  }
  return deviceRows(h, model, dev, context)
}

const deviceRouteOverlay = (h: H, model: AppModel, name: string) => {
  const dev = physicalDevices(model).find((d) => d.name === name) ?? null
  const body =
    dev === null
      ? [h.div.class("hint").children("Device not found — it may have been unplugged")]
      : deviceRoutingContent(h, model, dev, "overlay")
  return h.div.class("modal").children(
    h.div.class("modal-head").children(
      h.b().children(name),
      h.span.class("spacer"),
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
        .children("close"),
    ),
    h
      .div()
      .class("hint")
      .children(
        "Assign this controller to a deck (its notes are translated to that deck's channel, any note or CC, optionally only a note range for splits), make it follow the focused deck, or leave it on Zynthian's channel routing.",
      ),
    h.div.class("browser-list one").children(...(body as never[])),
  )
}

const deviceInfoOverlay = (h: H, name: string) =>
  h.div.class("modal").children(
    h.div.class("modal-head").children(
      h.b().children(name),
      h.span.class("spacer"),
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
        .children("close"),
    ),
    h
      .div()
      .class("hint")
      .children(
        "Owned by the Rust Launchpad surface (headless): pads play the armed deck; Session/Note/Custom switch stepper/notes/roll; hold Session ≥ 0.5 s for setlist. Use the pads view or /api/lp/state to inspect it.",
      ),
  )

const renameDeckOverlay = (h: H, model: AppModel) => {
  const ov = model.browserOverlay
  if (ov._tag !== "RenameDeck") return null
  return h.div.class("modal").children(
    h.div.class("modal-head").children(
      h.b().children("Rename deck"),
      h.span.class("spacer"),
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
        .children("close"),
    ),
    h.input
      .class("search")
      .attrs({ type: "text", placeholder: "deck name", autocomplete: "off", maxlength: "64" })
      .value(ov.value)
      .on("input", ({ value }) => AppMessage.UpdatedRenameDialogValue({ value }))
      .on(
        "keydown",
        ({ key }) =>
          key === "Enter"
            ? AppMessage.SubmittedRenameDialog()
            : key === "Escape"
              ? AppMessage.CancelledRenameDialog()
              : undefined,
        { preventDefault: true },
      ),
    ov.error !== null ? h.div.class("snap-warn").children(ov.error) : null,
    h.div.class("snap-actions").children(
      h.button
        .class("btn on")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedSaveRenameDialog({ deckId: ov.deckId }))
        .children("save"),
    ),
  )
}

const deleteDeckOverlay = (h: H, model: AppModel) => {
  const ov = model.browserOverlay
  if (ov._tag !== "DeleteDeck") return null
  const deck = decksOf(model).find((d) => d.id === ov.deckId)
  const title = deck === undefined ? `Deck ${ov.deckId}` : deckTitle(deck)
  return h.div.class("modal").children(
    h.div.class("modal-head").children(
      h.b().children("Remove deck?"),
      h.span.class("spacer"),
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
        .children("close"),
    ),
    h.div.class("hint").children(`Remove “${title}” and its instrument? This cannot be undone.`),
    h.div.class("snap-actions").children(
      h.button
        .class("btn danger")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedConfirmDeleteDialog({ deckId: ov.deckId }))
        .children("remove deck"),
    ),
  )
}

const lpHelpOverlay = (h: H, model: AppModel) =>
  h.div.class("modal").children(
    h.div.class("modal-head").children(
      h.b().children("Launchpad help"),
      h.span.class("spacer"),
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
        .children("close"),
    ),
    lpHelpBody(h, model),
  )

export const browserOverlayNode = (h: H, model: AppModel) => {
  const ov = model.browserOverlay
  let content: unknown = null
  switch (ov._tag) {
    case "Closed":
      content = null
      break
    case "Engines":
      content = enginesOverlay(h, model, ov.deckId, ov.query)
      break
    case "Presets":
      content = presetsOverlay(h, model)
      break
    case "DeviceInfo":
      content = deviceInfoOverlay(h, ov.name)
      break
    case "DeviceRoute":
      content = deviceRouteOverlay(h, model, ov.name)
      break
    case "RenameDeck":
      content = renameDeckOverlay(h, model)
      break
    case "DeleteDeck":
      content = deleteDeckOverlay(h, model)
      break
    case "LpHelp":
      content = lpHelpOverlay(h, model)
      break
  }
  return h
    .div()
    .id("browser-overlay")
    .class("overlay", ov._tag === "Closed" && "hidden")
    .children(content as never)
}

export const snapshotOverlayNode = (h: H, model: AppModel) => {
  const hidden = model.snapshot._tag === "Closed" || isCompactViewport(model.viewport)
  return h
    .div()
    .id("snap-overlay")
    .class("overlay", hidden && "hidden")
    .children(
      hidden
        ? null
        : h.div.class("modal snap-modal").children(
            h.div.class("modal-head").children(
              h.b().children("Snapshots"),
              h.span.class("spacer"),
              h.button
                .class("btn")
                .attrs({ type: "button" })
                .on("click", () => AppMessage.ClickedCloseSnapshots())
                .children("close"),
            ),
            snapshotPanelBody(h, model),
          ),
    )
}

export const setlistOverlayNode = (h: H, model: AppModel) => {
  const hidden = !model.setlistOpen || isCompactViewport(model.viewport)
  return h
    .div()
    .id("setlist-overlay")
    .class("overlay", hidden && "hidden")
    .children(
      hidden
        ? null
        : [
            h
              .div()
              .id("setlist-backdrop")
              .class("setlist-backdrop")
              .on("click", () => AppMessage.ClickedCloseSetlist()),
            h.div.class("modal setlist-modal").children(
              h.div.class("modal-head").children(
                h.b().children("Setlist"),
                h.span.class("spacer"),
                h.button
                  .id("setlist-close")
                  .class("btn")
                  .attrs({ type: "button", "aria-label": "Close setlist" })
                  .on("click", () => AppMessage.ClickedCloseSetlist())
                  .children("close"),
              ),
              setlistPanelBody(h, model),
            ),
          ],
    )
}

/** Shared health check list + Retry/Panic actions (desktop panel and compact About page). */
export const healthPanelBody = (h: H, model: AppModel, showPanic: boolean): unknown[] => {
  const state = model.health
  const actions = h.div.class("health-actions").children(
    h.button
      .id("health-retry")
      .class("btn")
      .attrs({ type: "button", title: "re-check system health" })
      .on("click", () => AppMessage.ClickedRetryHealth())
      .children("retry"),
    showPanic
      ? h.button
          .id("health-panic")
          .class("btn danger")
          .attrs({ type: "button", title: "all notes off" })
          .on("click", () => AppMessage.ClickedPanicButton())
          .children("panic")
      : null,
  )
  if (state._tag === "Idle" || state._tag === "Loading") {
    return [h.div.class("health-loading").children("checking health…"), actions]
  }
  if (state._tag === "Failed") {
    return [h.div.class("snap-msg err health-error").children(state.message), actions]
  }
  const report = state.report
  return [
    h.div.class("health-summary", report.ok ? "ok" : "fail").children(report.summary),
    h.div.class("health-list").children(
      report.checks.map((c) =>
        h.div
          .class("health-row", c.level)
          .attrs({ "data-check": c.id, "data-level": c.level })
          .children(
            h.span.class("health-label").children(c.label),
            h.span.class("health-level").children(c.level),
            h.span.class("health-detail").children(c.detail),
          ),
      ),
    ),
    actions,
  ]
}

export const healthOverlayNode = (h: H, model: AppModel) => {
  const hidden = !model.healthOpen || isCompactViewport(model.viewport)
  return h
    .div()
    .id("health-overlay")
    .class("overlay", hidden && "hidden")
    .children(
      hidden
        ? null
        : [
            h
              .div()
              .id("health-backdrop")
              .class("health-backdrop")
              .on("click", () => AppMessage.ClickedCloseHealth()),
            h.div.class("modal health-modal").children(
              h.div.class("modal-head").children(
                h.b().children("System health"),
                h.span.class("spacer"),
                h.button
                  .id("health-close")
                  .class("btn")
                  .attrs({ type: "button", "aria-label": "Close health" })
                  .on("click", () => AppMessage.ClickedCloseHealth())
                  .children("close"),
              ),
              ...(healthPanelBody(h, model, true) as never[]),
            ),
          ],
    )
}

export const isLaunchpad = isLaunchpadName
export type { Processor }
