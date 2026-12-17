// Pure view builders for compact Sound screen: Presets | Params | FX.

import type { Html } from "effect/ui/html"
import type { AppModel, Deck, Processor } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import {
  deckTitle,
  focusDeck,
  fxEngines,
  fxOf,
  searchEngines,
  searchPresets,
  selectedProcessor,
  synthOf,
} from "../core/decks.js"
import {
  bankLabelOf,
  favoriteEntryName,
  favoriteKey,
  filterPresetsByFavorite,
  isFavorite,
} from "../core/favorites.js"
import { rackCompact } from "./rack.js"

type H = Html.H<AppMessage>

const presetErrorCard = (h: H, message: string, onRetry: () => AppMessage) =>
  h.div.class("m-card").children(
    h.span.style({ color: "var(--danger)" }).children(message),
    h.button.class("btn tiny").attrs({ type: "button" }).on("click", onRetry).children("retry"),
  )

const enginesPane = (h: H, model: AppModel, deck: Deck, hasSynth: boolean) => {
  const catalog = model.engineCatalog
  const query = model.sound.engineQuery
  const engines = catalog._tag === "Ready" ? searchEngines(catalog.engines, query, "sound") : []
  const loading = catalog._tag === "Idle" || catalog._tag === "Loading"
  const nodes: unknown[] = [
    h.div.class("m-row").children(
      h.b.class("m-title").children(`Instrument · ${deckTitle(deck)}`),
      h.span.class("m-spacer"),
      hasSynth
        ? h.button
            .class("btn")
            .attrs({ type: "button" })
            .on("click", () => AppMessage.ClickedSoundBackToPresets())
            .children("← presets")
        : null,
    ),
  ]
  if (model.sound.engineError !== null) {
    nodes.push(presetErrorCard(h, model.sound.engineError, () => AppMessage.ClickedRetrySoundEngines()))
  } else if (catalog._tag === "Failed") {
    nodes.push(presetErrorCard(h, catalog.message, () => AppMessage.ClickedRetrySoundEngines()))
  }
  nodes.push(
    h.input
      .class("search")
      .attrs({
        type: "search",
        placeholder: "search instruments…",
        "aria-label": "search instruments",
        autocomplete: "off",
      })
      .value(query)
      .on("input", ({ value }) => AppMessage.UpdatedSoundEngineQuery({ query: value })),
    h.div.class("m-engine-list").children(
      loading
        ? h.div.class("m-empty").children("loading instruments…")
        : engines.length === 0
          ? h.div.class("m-empty").children("no instruments match")
          : engines.map((e) =>
              h.button
                .class("browser-item")
                .attrs({ type: "button" })
                .on("click", () => AppMessage.ClickedSoundEngine({ engineCode: e.code }))
                .children(
                  h.span.class("bi-name").children(e.name),
                  h.span.class("bi-cat").children(e.cat || e.type || ""),
                ),
            ),
    ),
  )
  return nodes
}

const favoritesNodes = (h: H, model: AppModel): unknown[] => {
  const favs = model.favorites
  const nodes: unknown[] = []
  if (favs.error !== null) {
    nodes.push(
      h.div.class("m-card").children(
        h.span.style({ color: "var(--danger)" }).children(favs.error),
        h.button
          .class("btn tiny")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedRetryFavorites())
          .children("retry"),
      ),
    )
  }
  nodes.push(
    h.div.class("m-row").children(
      h.span.class("m-sub").children("favorites"),
      h.span.class("m-spacer"),
      h.select
        .id("sound-fav-filter")
        .class("btn")
        .attrs({ "aria-label": "preset filter" })
        .value(model.sound.favFilter)
        .on("change", ({ value }) =>
          AppMessage.SelectedFavoriteFilter({
            filter: value === "favorites" ? "favorites" : "all",
          }),
        )
        .children(
          h.option
            .attrs({ value: "all" })
            .selected(model.sound.favFilter === "all")
            .children("all presets"),
          h.option
            .attrs({ value: "favorites" })
            .selected(model.sound.favFilter === "favorites")
            .children("favorites"),
        ),
    ),
  )
  const favButton = (f: AppModel["favorites"]["favorites"][number]) =>
    h.button
      .class("browser-item")
      .attrs({ type: "button", "data-fav-key": favoriteKey(f) })
      .on("click", () =>
        AppMessage.ClickedFavoritePreset({
          deckId: null,
          engine: f.engine,
          bank: f.bank,
          preset: f.preset,
          name: f.name,
          context: "compact",
        }),
      )
      .children(
        h.span.class("bi-name").children(f.name),
        h.span.class("bi-cat").children(`${f.engine} · ${f.bank}`),
      )
  nodes.push(
    h.div.id("sound-fav-list").class("m-col").children(
      favs.favorites.length === 0
        ? h.div
            .class("m-empty")
            .children(favs.pending ? "loading favorites…" : "no favorites yet — tap ☆ on a preset")
        : favs.favorites.map((f) => favButton(f)),
    ),
  )
  if (favs.recents.length > 0) {
    nodes.push(
      h.div.id("sound-recent-list").class("m-col").children(
        h.span.class("m-sub").children("recent"),
        favs.recents.map((f) => favButton(f)),
      ),
    )
  }
  return nodes
}

const presetsPane = (h: H, model: AppModel): unknown[] => {
  const deck = focusDeck(model)
  if (deck === null) {
    return [h.div.class("m-empty").children("No decks yet — open the deck picker to add one")]
  }
  const syn = synthOf(deck)
  if (model.sound.engineMode === "engines" || syn === null) {
    return enginesPane(h, model, deck, syn !== null)
  }
  const st = model.sound.presets
  const nodes: unknown[] = [
    h.div.class("m-row").children(
      h.div.class("m-col").style({ flex: "1", minWidth: "0", gap: "2px" }).children(
        h.b.class("m-title").children(syn.name),
        h.span.class("m-sub").children(syn.preset ?? "no preset"),
      ),
      h.button
        .class("btn")
        .attrs({ type: "button", title: "previous preset", "aria-label": "previous preset" })
        .on("click", () => AppMessage.ClickedSoundPresetPrev())
        .children("‹"),
      h.button
        .class("btn")
        .attrs({ type: "button", title: "next preset", "aria-label": "next preset" })
        .on("click", () => AppMessage.ClickedSoundPresetNext())
        .children("›"),
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedSoundChangeInstrument())
        .children("change"),
    ),
  ]
  if (st._tag === "Idle" || st.deckId !== deck.id || st.synthName !== syn.name) {
    nodes.push(h.div.class("m-empty").children("loading presets…"))
    nodes.push(...favoritesNodes(h, model))
    return nodes
  }
  if (st._tag === "Failed") {
    nodes.push(presetErrorCard(h, st.message, () => AppMessage.ClickedSoundPresetRetry()))
  }
  if (st._tag === "Failed" && st.banks.length === 0) {
    nodes.push(...favoritesNodes(h, model))
    return nodes
  }
  if (st._tag === "Failed") {
    nodes.push(
      h.div.class("m-col").children(
        h.div.class("m-banks").children(
          st.banks.map((b) =>
            h.button
              .class("browser-chip", b.index === st.bank && "on")
              .attrs({ type: "button", "data-i": String(b.index) })
              .on("click", () => AppMessage.SelectedSoundBank({ bank: b.index }))
              .children(b.name),
          ),
        ),
        h.input
          .class("search")
          .attrs({
            type: "search",
            placeholder: "search presets…",
            "aria-label": "search presets",
            autocomplete: "off",
          })
          .value(st.query)
          .on("input", ({ value }) => AppMessage.UpdatedSoundPresetQuery({ query: value })),
      ),
    )
    nodes.push(...favoritesNodes(h, model))
    return nodes
  }
  const bankLabel = bankLabelOf(st.banks, st.bank)
  const q = st.query.trim().toLowerCase()
  const items = filterPresetsByFavorite(
    searchPresets(st.presets, q),
    model.sound.favFilter,
    syn.name,
    bankLabel,
    model.favorites.favorites,
  )
  nodes.push(
    st.banks.length > 0
      ? h.div.class("m-banks").children(
          st.banks.map((b) =>
            h.button
              .class("browser-chip", b.index === st.bank && "on")
              .attrs({ type: "button", "data-i": String(b.index) })
              .on("click", () => AppMessage.SelectedSoundBank({ bank: b.index }))
              .children(b.name),
          ),
        )
      : null,
    h.input
      .class("search")
      .attrs({
        type: "search",
        placeholder: "search presets…",
        "aria-label": "search presets",
        autocomplete: "off",
      })
      .value(st.query)
      .on("input", ({ value }) => AppMessage.UpdatedSoundPresetQuery({ query: value })),
    ...(favoritesNodes(h, model) as never[]),
    h.div.id("m-sound-preset-list").class("m-col").children(
      st._tag === "Loading"
        ? h.div.class("m-empty").children("loading presets…")
        : items.length === 0
          ? h.div.class("m-empty").children(
              q !== ""
                ? "no presets match"
                : model.sound.favFilter === "favorites"
                  ? "no favorite presets in this bank"
                  : "no presets found",
            )
          : items.map((p) => {
              const entry = { engine: syn.name, bank: bankLabel, preset: p.name }
              const fav = isFavorite(model.favorites.favorites, entry)
              const on = syn.preset !== null && p.name === syn.preset
              return h.div.class("preset-row").children(
                  h.button
                    .class("browser-item preset-load", on && "on")
                    .attrs({ type: "button" })
                    .on("click", () => AppMessage.ClickedSoundPreset({ index: p.index }))
                    .children(h.span.class("bi-name").children(p.name)),
                  h.button
                    .class("preset-fav", fav && "on")
                    .attrs({
                      type: "button",
                      "aria-pressed": `${fav}`,
                      "data-fav-key": favoriteKey(entry),
                      title: fav ? "remove favorite" : "add favorite",
                    })
                    .on("click", () =>
                      AppMessage.ClickedFavoriteToggle({
                        engine: syn.name,
                        bank: bankLabel,
                        preset: p.name,
                        name: favoriteEntryName(bankLabel, p.name),
                      }),
                    )
                    .children(fav ? "★" : "☆"),
                )
            }),
    ),
  )
  return nodes
}

const paramsPane = (h: H, model: AppModel): unknown[] => {
  const deck = focusDeck(model)
  if (deck === null) return [h.div.class("m-empty").children("No deck")]
  const proc = selectedProcessor(model, deck)
  const deckName = deckTitle(deck)
  const procLabel =
    proc === null
      ? "no instrument"
      : proc.kind === "fx"
        ? `${proc.name} · FX`
        : proc.name !== deckName
          ? proc.name
          : ""
  return [
    h.div.class("m-row").children(
      h.b.class("m-title").children(deckName),
      procLabel ? h.span.class("m-sub").children(procLabel) : null,
    ),
    ...rackCompact(h, model),
  ]
}

const fxPane = (h: H, model: AppModel): unknown[] => {
  const deck = focusDeck(model)
  if (deck === null) {
    return [h.div.class("m-empty").children("No decks yet — open the deck picker to add one")]
  }
  const syn = synthOf(deck)
  const fx = model.sound.fx
  const currentProcId = selectedProcessor(model, deck)?.id ?? null
  const procs: Processor[] = [...(syn !== null ? [syn] : []), ...fxOf(deck)]
  const nodes: unknown[] = [
    h.div.class("m-row").children(
      h.b.class("m-title").children(deckTitle(deck)),
      h.span.class("m-sub").children("sound chain"),
      h.span.class("m-spacer"),
      syn !== null
        ? h.button
            .class("btn")
            .attrs({ type: "button" })
            .on("click", () => AppMessage.ClickedFxParams({ procId: syn.id }))
            .children("synth params")
        : null,
    ),
  ]
  if (fx.error !== null) {
    nodes.push(
      h.div.class("m-card").children(h.span.style({ color: "var(--danger)" }).children(fx.error)),
    )
  }
  if (procs.length === 0) {
    nodes.push(h.div.class("m-empty").children("No instrument yet — add one from Presets"))
  }
  for (const p of procs) {
    const isFx = p.kind === "fx"
    const cardChildren: unknown[] = [
      h.div.class("m-row").children(
        h.b().children(p.name),
        h.span.class("m-fx-tag").children(isFx ? "FX" : "Synth"),
        p.bypassed ? h.span.class("m-fx-tag bypassed").children("bypassed") : null,
        h.span.class("m-spacer"),
        h.button
          .class("btn tiny")
          .attrs({ type: "button" })
          .disabled(fx.busy)
          .on("click", () => AppMessage.ClickedFxParams({ procId: p.id }))
          .children("params"),
        isFx
          ? h.button
              .class("btn tiny danger")
              .attrs({ type: "button" })
              .disabled(fx.busy)
              .on("click", () => AppMessage.ClickedFxRemove({ procId: p.id }))
              .children("remove")
          : null,
      ),
    ]
    if (fx.pendingRemove === p.id) {
      cardChildren.push(
        h.div.class("m-row").children(
          h.span.class("snap-warn").children(`Remove ${p.name} from this deck?`),
          h.span.class("m-spacer"),
          h.button
            .class("btn tiny danger")
            .attrs({ type: "button" })
            .disabled(fx.busy)
            .on("click", () => AppMessage.ClickedFxRemoveConfirm({ deckId: deck.id, procId: p.id }))
            .children("confirm remove"),
          h.button
            .class("btn tiny")
            .attrs({ type: "button" })
            .on("click", () => AppMessage.ClickedFxRemoveCancel())
            .children("cancel"),
        ),
      )
    }
    nodes.push(
      h.div.class("m-card", p.id === currentProcId && "focused").children(...(cardChildren as never[])),
    )
  }

  if (fx.add._tag === "Closed") {
    nodes.push(
      h.button
        .class("btn")
        .attrs({ type: "button" })
        .disabled(fx.busy)
        .on("click", () => AppMessage.ClickedFxAdd())
        .children("＋ add effect"),
    )
  } else {
    const query = fx.add.query
    const catalog = model.engineCatalog
    const q = query.trim().toLowerCase()
    const allFx = catalog._tag === "Ready" ? fxEngines(catalog.engines) : []
    const items = q === ""
      ? allFx
      : allFx.filter(
          (e) =>
            e.name.toLowerCase().includes(q) ||
            e.code.toLowerCase().includes(q) ||
            e.cat.toLowerCase().includes(q),
        )
    const boxChildren: unknown[] = [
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
    if (catalog._tag === "Failed") {
      boxChildren.push(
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
    boxChildren.push(
      h.input
        .class("search")
        .attrs({
          type: "search",
          placeholder: "search effects…",
          "aria-label": "search effects",
          autocomplete: "off",
        })
        .value(query)
        .on("input", ({ value }) => AppMessage.UpdatedFxQuery({ query: value })),
      h.div.class("m-col").style({ maxHeight: "45vh", overflow: "auto" }).children(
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
                          deckId: deck.id,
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
    nodes.push(h.div.class("m-card").children(...(boxChildren as never[])))
  }
  return nodes
}

export const soundNode = (h: H, model: AppModel) => {
  const tab = model.sound.tab
  return h.section
    .id("m-sound")
    .class("m-screen")
    .attrs({ "aria-label": "Sound" })
    .children(
      h.div
        .class("m-subtabs")
        .attrs({ role: "tablist", "aria-label": "Sound sections" })
        .children(
          (["presets", "params", "fx"] as const).map((t) =>
            h.button
              .class("tab", tab === t && "on")
              .attrs({
                type: "button",
                role: "tab",
                "data-soundtab": t,
                "aria-selected": `${tab === t}`,
              })
              .on("click", () => AppMessage.ClickedSoundSubTab({ tab: t }))
              .children(t === "presets" ? "Presets" : t === "params" ? "Params" : "FX"),
          ),
        ),
      h.div.class("m-screen-body").children(
        h.div
          .id("m-sound-presets")
          .class("m-pane", tab !== "presets" && "hidden")
          .attrs({ role: "tabpanel" })
          .children(...(tab === "presets" ? (presetsPane(h, model) as never[]) : [])),
        h.div
          .id("m-sound-params")
          .class("m-pane", tab !== "params" && "hidden")
          .attrs({ role: "tabpanel" })
          .children(...(tab === "params" ? (paramsPane(h, model) as never[]) : [])),
        h.div
          .id("m-sound-fx")
          .class("m-pane", tab !== "fx" && "hidden")
          .attrs({ role: "tabpanel" })
          .children(...(tab === "fx" ? (fxPane(h, model) as never[]) : [])),
      ),
    )
}
