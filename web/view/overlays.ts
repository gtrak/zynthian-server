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
  isMpkName,
  physicalDevices,
  searchEngines,
  searchPresets,
  synthOf,
  type PhysicalDevice,
} from "../core/decks.js"
import {
  bankDisplayName,
  bankLabelOf,
  favoriteDisplayContext,
  favoriteDisplayName,
  favoriteEntryName,
  favoriteKey,
  favoritesForEngine,
  isFavorite,
} from "../core/favorites.js"
import {
  MAX_ROUTE_ZONES,
  routeDraftOf,
  rulesForDev,
  validateRouteDraft,
} from "../core/routes.js"
import { isCompactViewport } from "../core/navigation.js"
import { healthDetailText } from "../core/selectors.js"
import { backupConfirmText, backupStatusText } from "../core/backup.js"
import { lpHelpBody } from "./sheets.js"
import { mpkProfileBody } from "./mpk.js"
import { setlistPanelBody } from "./setlist.js"
import { snapshotPanelBody } from "./snapshots.js"
import { FocusInputMount, ModalFocusMount } from "../mounts/focus.js"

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
    h.b.id("browser-overlay-title").children(deck === null ? "New deck — pick an instrument" : `Instrument for ${deckTitle(deck)}`),
    h.span.class("spacer"),
    h.button
      .class("btn")
      .attrs({ type: "button" })
      .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
      .children("close"),
  )
  return h.div.class("modal").attrs({ tabindex: "-1" }).children(
    head,
    h.input
      .class("search")
      .attrs({
        type: "search",
        placeholder: "search instruments…",
        "aria-label": "search instruments",
        autocomplete: "off",
      })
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
  const engineName = syn?.name ?? ""
  const bankLabel = bankLabelOf(overlay.banks, overlay.bank)
  const favs = model.favorites
  const engineFavs = favoritesForEngine(favs.favorites, engineName)
  const engineRecents = favoritesForEngine(favs.recents, engineName)
  const head = h.div.class("modal-head").children(
    h.b.id("browser-overlay-title").children(`Presets — ${syn?.name ?? "instrument"}`),
    h.span.class("spacer"),
    h.button
      .id("browser-fav-toggle")
      .class("btn", overlay.favOnly && "on")
      .attrs({
        type: "button",
        title: "show favorites only",
        "aria-pressed": `${overlay.favOnly}`,
      })
      .on("click", () => AppMessage.ClickedOverlayFavToggle())
      .children(overlay.favOnly ? "★ favorites" : "☆ favorites"),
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
        .children(bankDisplayName(b.name, b.index)),
    ),
  )
  const favChips = (id: string, entries: typeof engineFavs) =>
    entries.length === 0
      ? null
      : h.div.id(id).class("fav-chips").children(
          entries.map((f) =>
            h.button
              .class("browser-chip")
              .attrs({
                type: "button",
                "data-fav-key": favoriteKey(f),
                title: favoriteDisplayContext(f),
              })
              .on("click", () =>
                AppMessage.ClickedFavoritePreset({
                  deckId: overlay.deckId,
                  engine: f.engine,
                  bank: f.bank,
                  preset: f.preset,
                  name: f.name,
                  context: "overlay",
                }),
              )
              .children(favoriteDisplayName(f)),
          ),
        )
  const favNodes: unknown[] = []
  if (favs.error !== null) {
    favNodes.push(
      h.div.class("hint").style({ color: "var(--danger)" }).children(favs.error),
      h.div.class("snap-actions").children(
        h.button
          .class("btn tiny")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedRetryFavorites())
          .children("retry favorites"),
      ),
    )
  }
  const favList = favChips("browser-fav-list", engineFavs)
  const recentList = favChips("browser-recent-list", engineRecents)
  if (favList !== null) favNodes.push(favList)
  if (recentList !== null) favNodes.push(recentList)

  const q = overlay.query.trim().toLowerCase()
  let visible = searchPresets(overlay.presets, q)
  if (overlay.favOnly) {
    visible = visible.filter((p) =>
      isFavorite(favs.favorites, { engine: engineName, bank: bankLabel, preset: p.name }),
    )
  }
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
  } else if (visible.length === 0) {
    listChildren.push(
      h.div.class("hint").children(
        overlay.presets.length === 0
          ? "no presets found"
          : q !== "" || overlay.favOnly
            ? "no presets match"
            : "no presets found",
      ),
    )
  } else {
    for (const p of visible) {
      const entry = { engine: engineName, bank: bankLabel, preset: p.name }
      const key = favoriteKey(entry)
      const fav = isFavorite(favs.favorites, entry)
      const on = syn?.preset !== null && p.name === syn?.preset
      listChildren.push(
        h.div.class("preset-row").children(
            h.button
              .class("browser-item preset-load", on && "on")
              .attrs({ type: "button" })
              .on("click", () => AppMessage.ClickedOverlayPreset({ index: p.index }))
              .children(h.span.class("bi-name").children(p.name)),
            h.button
              .class("preset-fav", fav && "on")
              .attrs({
                type: "button",
                "aria-pressed": `${fav}`,
                "data-fav-key": key,
                title: fav ? "remove favorite" : "add favorite",
              })
              .on("click", () =>
                AppMessage.ClickedFavoriteToggle({
                  engine: engineName,
                  bank: bankLabel,
                  preset: p.name,
                  name: favoriteEntryName(bankLabel, p.name),
                }),
              )
              .children(fav ? "★" : "☆"),
          ),
      )
    }
  }
  const list = h.div.class("browser-list").children(...(listChildren as never[]))
  return h.div.class("modal split").attrs({ tabindex: "-1" }).children(
    head,
    h.input
      .class("search")
      .attrs({
        type: "search",
        placeholder: "search presets…",
        "aria-label": "search presets",
        autocomplete: "off",
      })
      .value(overlay.query)
      .on("input", ({ value }) => AppMessage.UpdatedOverlayPresetQuery({ query: value })),
    favNodes.length > 0 ? h.div.class("fav-bar").children(...(favNodes as never[])) : null,
    h.div.class("cols").children(banks, list),
  )
}

export const deviceRows = (h: H, model: AppModel, dev: PhysicalDevice, context: "overlay" | "page"): unknown[] => {
  const rules = model.routes._tag === "Ready" ? model.routes.rules : []
  const ds = decksOf(model).filter((d) => d.midiChan !== null)
  void context
  return dev.zmips.map((zmip, i) => {
    const capture = dev.caps[i] ?? 0
    const devRules = rulesForDev(rules, capture)
    const follows = model.devFollow.includes(zmip)
    const draft = routeDraftOf(model, capture)
    const zones = draft?.zones ?? []
    const currentValue = draft !== null || devRules.length > 0 ? "zones" : follows ? "follow" : "native"
    const onSelect = (value: string): AppMessage => {
      const mode: DeviceRouteMode =
        value === "follow"
          ? DeviceRouteModeSchema.Follow()
          : value === "zones"
            ? DeviceRouteModeSchema.Zones()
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
      .attrs({ "aria-label": `routing mode for ${dev.name}` })
      .value(currentValue)
      .on("change", ({ value }) => onSelect(value))
      .children(
        h.option.attrs({ value: "native" }).selected(currentValue === "native").children("by MIDI channel"),
        h.option.attrs({ value: "follow" }).selected(currentValue === "follow").children("follow focus"),
        h.option.attrs({ value: "zones" }).selected(currentValue === "zones").children("zones → decks"),
      )
    const rows: unknown[] = []
    if (currentValue === "zones") {
      const validation = validateRouteDraft(draft)
      const error = !validation.ok ? validation.error : model.routeDraftError
      zones.forEach((zone, zi) => {
        const loInput = h.input
          .class("seq-note")
          .attrs({
            type: "number",
            min: "0",
            max: "127",
            title: "lowest note",
            "aria-label": `zone ${zi + 1} lowest note`,
          })
          .value(zone.lo)
          .on("input", ({ value }) =>
            AppMessage.UpdatedRouteLo({ dev: capture, zone: zi, value }),
          )
        const hiInput = h.input
          .class("seq-note")
          .attrs({
            type: "number",
            min: "0",
            max: "127",
            title: "highest note",
            "aria-label": `zone ${zi + 1} highest note`,
          })
          .value(zone.hi)
          .on("input", ({ value }) =>
            AppMessage.UpdatedRouteHi({ dev: capture, zone: zi, value }),
          )
        const deckOptions = ds.map((d) =>
          h.option
            .attrs({ value: `deck:${d.midiChan}` })
            .selected(zone.chan === d.midiChan)
            .children(`→ ${deckTitle(d)}`),
        )
        const hasDeck = ds.some((d) => d.midiChan === zone.chan)
        const deckSelect = h.select
          .class("btn")
          .attrs({ "aria-label": `zone ${zi + 1} target deck` })
          .value(`deck:${zone.chan}`)
          .on("change", ({ value }) =>
            AppMessage.SelectedRouteZoneDeck({
              dev: capture,
              zone: zi,
              chan: Number(value.slice(5)),
            }),
          )
          .children(
            hasDeck
              ? deckOptions
              : [
                  h.option
                    .attrs({ value: `deck:${zone.chan}` })
                    .selected(true)
                    .children(`channel ${zone.chan}`),
                  ...deckOptions,
                ],
          )
        rows.push(
          h.div.class("zone-row").children(
            h.span.class("range").children(
              "notes ",
              loInput,
              "–",
              hiInput,
            ),
            deckSelect,
            h.button
              .class("mini danger")
              .attrs({
                type: "button",
                title: "remove zone",
                "aria-label": `remove zone ${zi + 1}`,
              })
              .disabled(zones.length <= 1)
              .on("click", () => AppMessage.ClickedRouteRemoveZone({ dev: capture, zone: zi }))
              .children("✕"),
          ),
        )
      })
      rows.push(
        h.div.class("zone-actions").children(
          h.button
            .class("mini")
            .attrs({ type: "button", title: "add zone" })
            .disabled(zones.length >= MAX_ROUTE_ZONES)
            .on("click", () => AppMessage.ClickedRouteAddZone({ dev: capture }))
            .children("＋ zone"),
          h.button
            .class("mini on")
            .attrs({ type: "button", title: "apply routing zones" })
            .disabled(!validation.ok)
            .on("click", () =>
              AppMessage.ClickedRouteApply({ deviceName: dev.name, capture, zmip }),
            )
            .children("apply"),
          !validation.ok
            ? h.span.class("snap-warn").children(validation.error)
            : error !== null && error !== ""
              ? h.span.class("snap-warn").children(error)
              : null,
        ),
      )
    }
    return h.div.class("dev-row").children(
      h.span.class("bi-name").children(`${dev.name}${dev.zmips.length > 1 ? ` · port ${i + 1}` : ""}`),
      select,
      ...(rows as never[]),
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
  return h.div.class("modal").attrs({ tabindex: "-1" }).children(
    h.div.class("modal-head").children(
      h.b.id("browser-overlay-title").children(name),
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
        "Assign this controller to decks with one or more note zones/layers (each zone translates its note range to a target deck channel; overlapping ranges layer notes), make it follow the focused deck, or leave it on Zynthian's channel routing.",
      ),
    h.div.class("browser-list one").children(...(body as never[])),
  )
}

const deviceInfoOverlay = (h: H, model: AppModel, name: string) =>
  h.div.class("modal").attrs({ tabindex: "-1" }).children(
    h.div.class("modal-head").children(
      h.b.id("browser-overlay-title").children(name),
      h.span.class("spacer"),
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
        .children("close"),
    ),
    isMpkName(name)
      ? h
          .div()
          .class("browser-list one")
          .children(...(mpkProfileBody(h, model) as never[]))
      : h
          .div()
          .class("hint")
          .children(
            "Owned by the Rust Launchpad surface (headless): pads play the armed deck; Session/Note/Custom switch stepper/notes/roll; hold Session ≥ 0.5 s for setlist. Use the pads view or /api/lp/state to inspect it.",
          ),
  )

const renameDeckOverlay = (h: H, model: AppModel) => {
  const ov = model.browserOverlay
  if (ov._tag !== "RenameDeck") return null
  return h.div.class("modal").attrs({ tabindex: "-1" }).children(
    h.div.class("modal-head").children(
      h.b.id("browser-overlay-title").children("Rename deck"),
      h.span.class("spacer"),
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedCloseBrowserOverlay())
        .children("close"),
    ),
    h.input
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
  return h.div.class("modal").attrs({ tabindex: "-1" }).children(
    h.div.class("modal-head").children(
      h.b.id("browser-overlay-title").children("Remove deck?"),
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
  h.div.class("modal").attrs({ tabindex: "-1" }).children(
    h.div.class("modal-head").children(
      h.b.id("browser-overlay-title").children("Launchpad help"),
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
      content = deviceInfoOverlay(h, model, ov.name)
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
  const open = ov._tag !== "Closed"
  const node = h
    .div()
    .id("browser-overlay")
    .class("overlay", !open && "hidden")
    .attrs({
      role: open ? "dialog" : undefined,
      "aria-modal": open ? "true" : undefined,
      "aria-labelledby": open ? "browser-overlay-title" : undefined,
      tabindex: open ? "-1" : undefined,
    })
    .children(content as never)
  return open ? node.onMount(ModalFocusMount({})) : node
}

export const snapshotOverlayNode = (h: H, model: AppModel) => {
  const hidden = model.snapshot._tag === "Closed" || isCompactViewport(model.viewport)
  const node = h
    .div()
    .id("snap-overlay")
    .class("overlay", hidden && "hidden")
    .attrs({
      role: hidden ? undefined : "dialog",
      "aria-modal": hidden ? undefined : "true",
      "aria-labelledby": hidden ? undefined : "snap-overlay-title",
      tabindex: hidden ? undefined : "-1",
    })
    .children(
      hidden
        ? null
        : h.div.class("modal snap-modal").attrs({ tabindex: "-1" }).children(
            h.div.class("modal-head").children(
              h.b.id("snap-overlay-title").children("Snapshots"),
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
  return hidden ? node : node.onMount(ModalFocusMount({}))
}

export const setlistOverlayNode = (h: H, model: AppModel) => {
  const hidden = !model.setlistOpen || isCompactViewport(model.viewport)
  const node = h
    .div()
    .id("setlist-overlay")
    .class("overlay", hidden && "hidden")
    .attrs({
      role: hidden ? undefined : "dialog",
      "aria-modal": hidden ? undefined : "true",
      "aria-labelledby": hidden ? undefined : "setlist-overlay-title",
      tabindex: hidden ? undefined : "-1",
    })
    .children(
      hidden
        ? null
        : [
            h
              .div()
              .id("setlist-backdrop")
              .class("setlist-backdrop")
              .on("click", () => AppMessage.ClickedCloseSetlist()),
            h.div.class("modal setlist-modal").attrs({ tabindex: "-1" }).children(
              h.div.class("modal-head").children(
                h.b.id("setlist-overlay-title").children("Setlist"),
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
  return hidden ? node : node.onMount(ModalFocusMount({}))
}

/**
 * Backup & restore section of the health panel: download the allowlisted config
 * files, pick a backup file, confirm, and read the restore result (shared by
 * the desktop overlay and the compact More → About page).
 */
export const backupPanelBody = (h: H, model: AppModel): unknown => {
  const backup = model.backup
  const busy = backup.phase === "reading" || backup.phase === "restoring"
  const confirming = backup.phase === "confirming" && backup.summary !== null
  return h.div.class("snap-section backup-section").children(
    h.div.class("snap-sec-head").children(
      h.b().children("Backup & restore"),
      h
        .span()
        .class("hint")
        .children("decks + recovery snapshot, routes, sequencer, setlist, launchpad, mpk and favorites"),
    ),
    h.div.class("backup-row").children(
      h.a
        .id("backup-download")
        .class("btn")
        .attrs({
          href: "/api/backup",
          download: "zynthian-webui-backup.json",
          title: "download the config files as one JSON backup",
        })
        .children("download backup"),
      h.input
        .id("backup-file")
        .attrs({
          type: "file",
          accept: ".json,application/json",
          "aria-label": "Backup file to restore",
        })
        .on("change", ({ files }) => {
          const file = files[0]
          return file === undefined
            ? AppMessage.SelectedBackupFile({ name: null, size: null })
            : AppMessage.SelectedBackupFile({ name: file.name, size: file.size })
        }),
      h.button
        .id("backup-restore")
        .class("btn")
        .attrs({ type: "button" })
        .disabled(busy || backup.fileName === null)
        .on("click", () => AppMessage.ClickedBackupRestore())
        .children("restore…"),
    ),
    confirming && backup.summary !== null
      ? h.div.class("snap-save-row backup-confirm").children(
          h.span.class("snap-warn").children(backupConfirmText(backup.summary)),
          h.button
            .id("backup-confirm")
            .class("btn danger")
            .attrs({ type: "button" })
            .disabled(busy)
            .on("click", () => AppMessage.ClickedBackupConfirm())
            .children("confirm restore"),
          h.button
            .id("backup-cancel")
            .class("btn")
            .attrs({ type: "button" })
            .disabled(busy)
            .on("click", () => AppMessage.ClickedBackupCancel())
            .children("cancel"),
        )
      : null,
    h.div
      .id("backup-status")
      .class("backup-status", backup.phase === "error" && "err", backup.phase === "done" && "ok")
      .children(backupStatusText(backup)),
  )
}

/** Shared health check list + Retry/Panic actions (desktop panel and compact About page). */
export const healthPanelBody = (h: H, model: AppModel, showPanic: boolean): unknown[] => {
  const backup = backupPanelBody(h, model)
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
    return [h.div.class("health-loading").children("checking health…"), actions, backup]
  }
  if (state._tag === "Failed") {
    return [h.div.class("snap-msg err health-error").children(state.message), actions, backup]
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
            h.span.class("health-detail").children(healthDetailText(c)),
          ),
      ),
    ),
    actions,
    backup,
  ]
}

export const healthOverlayNode = (h: H, model: AppModel) => {
  const hidden = !model.healthOpen || isCompactViewport(model.viewport)
  const node = h
    .div()
    .id("health-overlay")
    .class("overlay", hidden && "hidden")
    .attrs({
      role: hidden ? undefined : "dialog",
      "aria-modal": hidden ? undefined : "true",
      "aria-labelledby": hidden ? undefined : "health-overlay-title",
      tabindex: hidden ? undefined : "-1",
    })
    .children(
      hidden
        ? null
        : [
            h
              .div()
              .id("health-backdrop")
              .class("health-backdrop")
              .on("click", () => AppMessage.ClickedCloseHealth()),
            h.div.class("modal health-modal").attrs({ tabindex: "-1" }).children(
              h.div.class("modal-head").children(
                h.b.id("health-overlay-title").children("System health"),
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
  return hidden ? node : node.onMount(ModalFocusMount({}))
}

export const isLaunchpad = isLaunchpadName
export type { Processor }
