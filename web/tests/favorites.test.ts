import { describe, expect, test } from "bun:test"
import type { AppModel, FavoritePreset } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { update } from "../core/update.js"
import {
  bankDisplayName,
  bankLabelOf,
  favoriteDisplayContext,
  favoriteDisplayName,
  favoriteEntryName,
  favoriteKey,
  favoritesForEngine,
  filterPresetsByFavorite,
  isFavorite,
  MAX_FAVORITES,
  MAX_RECENTS,
} from "../core/favorites.js"
import { normalizeFavoritesReply, type RawFavoritesReply } from "../core/normalize.js"
import { baseModel, bootstrappedMsg } from "./fixtures.js"

const step = (m: AppModel, msg: AppMessage) => update(m, msg)
const tags = (cmds: ReadonlyArray<{ readonly _tag: string }>) => cmds.map((c) => c._tag)

const compact = (m: AppModel, hash = "#/play"): AppModel => ({
  ...m,
  viewport: { width: 390, height: 844 },
  location: { hash, historySheet: null, from: null },
})

const fav = (preset: string, engine = "ZynAddSubFX", bank = "Brass"): FavoritePreset => ({
  engine,
  bank,
  preset,
  name: `${bank}/${preset}`,
})

const favoritesLoaded = (m: AppModel, favorites: FavoritePreset[], recents: FavoritePreset[]): AppModel =>
  step(m, AppMessage.FavoritesLoaded({ favorites, recents }))[0]

describe("favorites normalizer and pure helpers", () => {
  test("normalizes untrusted replies, trims, drops invalid/duplicate keys and caps lists", () => {
    const manyFavorites = Array.from({ length: MAX_FAVORITES + 5 }, (_, i) => ({
      engine: "E",
      bank: "B",
      preset: `P${i}`,
    }))
    const manyRecents = Array.from({ length: MAX_RECENTS + 5 }, (_, i) => ({
      engine: "E",
      bank: "B",
      preset: `R${i}`,
    }))
    const raw: RawFavoritesReply = {
      ok: true,
      favorites: [
        { engine: " ZynAddSubFX ", bank: " Brass ", preset: " Trumpet ", name: "  " },
        { engine: "ZynAddSubFX", bank: "Brass", preset: "Trumpet", name: "Duplicate" },
        { engine: "zynaddsubfx", bank: "Brass", preset: "Trumpet", name: "lower" },
        { engine: "", bank: "B", preset: "Bad" },
        { engine: "E", bank: "B", preset: "P", name: null },
        ...manyFavorites,
      ],
      recents: manyRecents,
      favorite: true,
    }
    const normalized = normalizeFavoritesReply(raw)
    expect(normalized.ok).toBe(true)
    expect(normalized.error).toBeNull()
    expect(normalized.favorite).toBe(true)
    // Case-sensitive keys keep both Spellings; duplicate exact keys are dropped.
    expect(normalized.favorites[0]).toEqual({
      engine: "ZynAddSubFX",
      bank: "Brass",
      preset: "Trumpet",
      name: "Brass/Trumpet",
    })
    expect(normalized.favorites[1]).toEqual({
      engine: "zynaddsubfx",
      bank: "Brass",
      preset: "Trumpet",
      name: "lower",
    })
    expect(normalized.favorites[2]).toEqual({ engine: "E", bank: "B", preset: "P", name: "B/P" })
    expect(normalized.favorites.length).toBe(MAX_FAVORITES)
    expect(normalized.recents.length).toBe(MAX_RECENTS)
    expect(normalized.recents[0]).toEqual({ engine: "E", bank: "B", preset: "R0", name: "B/R0" })

    const failed = normalizeFavoritesReply({ ok: false, error: "nope" })
    expect(failed.ok).toBe(false)
    expect(failed.error).toBe("nope")
    expect(failed.favorites).toEqual([])
    expect(failed.favorite).toBeNull()
  })

  test("key identity, lookup, bank fallback and filters", () => {
    const a = { engine: "ZynAddSubFX", bank: "Brass", preset: "Trumpet" }
    expect(favoriteKey(a)).not.toBe(favoriteKey({ ...a, engine: "zynaddsubfx" }))
    expect(favoriteKey(a)).not.toBe(favoriteKey({ ...a, bank: "brass" }))
    expect(favoriteKey(a)).not.toBe(favoriteKey({ ...a, preset: "trumpet" }))
    const favorites = [fav("Trumpet")]
    expect(isFavorite(favorites, a)).toBe(true)
    expect(isFavorite(favorites, { ...a, engine: "other" })).toBe(false)

    expect(bankLabelOf([{ index: 0, name: "Bank A" }, { index: 3, name: "  " }], 0)).toBe("Bank A")
    expect(bankLabelOf([{ index: 0, name: "Bank A" }, { index: 3, name: "  " }], 3)).toBe("3")
    expect(bankLabelOf([], 2)).toBe("2")
    expect(favoriteEntryName("Brass", "Trumpet")).toBe("Brass/Trumpet")

    const presets = [{ index: 0, name: "Trumpet" }, { index: 1, name: "Horn" }]
    expect(
      filterPresetsByFavorite(presets, "all", "ZynAddSubFX", "Brass", favorites).map((p) => p.name),
    ).toEqual(["Trumpet", "Horn"])
    expect(
      filterPresetsByFavorite(presets, "favorites", "ZynAddSubFX", "Brass", favorites).map(
        (p) => p.name,
      ),
    ).toEqual(["Trumpet"])
    expect(
      filterPresetsByFavorite(presets, "favorites", "ZynAddSubFX", "Other", favorites),
    ).toEqual([])
    expect(favoritesForEngine([fav("A"), fav("B", "Other")], "ZynAddSubFX").map((f) => f.preset)).toEqual([
      "A",
    ])
    // Raw bank labels (numeric indices / "None") don't leak into quick-recall labels.
    const raw = { engine: "RipplerX", bank: "0", preset: "Bells", name: "0/Bells" }
    expect(favoriteDisplayName(raw)).toBe("Bells")
    expect(favoriteDisplayContext(raw)).toBe("RipplerX")
    expect(favoriteDisplayName({ ...raw, bank: "None", name: "None/Bells" })).toBe("Bells")
    expect(favoriteDisplayContext({ ...raw, bank: "None" })).toBe("RipplerX")
    expect(favoriteDisplayName({ ...raw, bank: "Bank A", name: "Bank A/Bells" })).toBe(
      "Bank A/Bells",
    )
    expect(favoriteDisplayContext({ ...raw, bank: "Bank A" })).toBe("RipplerX · Bank A")
    expect(bankDisplayName("None", 0)).toBe("Default bank")
    expect(bankDisplayName("0", 0)).toBe("Bank 1")
    expect(bankDisplayName("Bass", 2)).toBe("Bass")
  })
})

describe("favorites update transitions", () => {
  test("Sound presets entry fetches once; failures are readable and retryable", () => {
    const m = compact(baseModel())
    const [sound, cmds] = step(m, AppMessage.ClickedNavTab({ tab: "sound" }))
    expect(tags(cmds)).toEqual(["HistoryPush", "LoadSoundPresets", "FetchFavorites"])
    expect(sound.favorites).toMatchObject({ loaded: false, pending: true, error: null })
    // Polling while the request is in flight does not duplicate the fetch.
    const apiState = bootstrappedMsg().state
    if (apiState === null) throw new Error("fixture state")
    const [polled, pollCmds] = step(sound, AppMessage.StatePolled({ state: apiState }))
    expect(tags(pollCmds)).not.toContain("FetchFavorites")
    expect(polled.favorites.pending).toBe(true)

    const [failed] = step(sound, AppMessage.FavoritesLoadFailed({ message: "favorites down" }))
    expect(failed.favorites).toMatchObject({
      loaded: true,
      pending: false,
      error: "favorites down",
      favorites: [],
      recents: [],
    })
    const [retry, retryCmds] = step(failed, AppMessage.ClickedRetryFavorites())
    expect(retry.favorites).toMatchObject({ pending: true, error: null })
    expect(retryCmds).toEqual([{ _tag: "FetchFavorites" }])
  })

  test("toggle favorites prevents duplicates while pending and applies server views", () => {
    const m = favoritesLoaded(compact(baseModel()), [], [])
    const [pending, cmds] = step(
      m,
      AppMessage.ClickedFavoriteToggle({
        engine: "ZynAddSubFX",
        bank: "Brass",
        preset: "Trumpet",
        name: "Brass/Trumpet",
      }),
    )
    expect(pending.favorites.pending).toBe(true)
    expect(cmds).toEqual([
      {
        _tag: "ToggleFavorite",
        engine: "ZynAddSubFX",
        bank: "Brass",
        preset: "Trumpet",
        name: "Brass/Trumpet",
      },
    ])
    // Second click while pending is ignored (no duplicate request).
    expect(
      step(
        pending,
        AppMessage.ClickedFavoriteToggle({
          engine: "ZynAddSubFX",
          bank: "Brass",
          preset: "Trumpet",
          name: "Brass/Trumpet",
        }),
      )[1],
    ).toEqual([])

    const favorites = [fav("Trumpet")]
    const recents = [fav("Horn")]
    const [toggled] = step(
      pending,
      AppMessage.FavoriteToggled({ favorite: true, favorites, recents }),
    )
    expect(toggled.favorites).toEqual({
      loaded: true,
      favorites,
      recents,
      error: null,
      pending: false,
    })
    // Toggling off removes by key; no duplicate entries remain.
    const [removed] = step(
      toggled,
      AppMessage.FavoriteToggled({ favorite: false, favorites: [], recents }),
    )
    expect(removed.favorites.favorites).toEqual([])
    expect(removed.favorites.error).toBeNull()

    const [failed] = step(pending, AppMessage.FavoriteToggleFailed({ message: "disk full" }))
    expect(failed.favorites).toMatchObject({
      pending: false,
      error: "disk full",
      favorites: [],
    })
    expect(failed.favorites.loaded).toBe(true)
  })

  test("recent updates apply server move-to-front views and errors stay non-fatal", () => {
    const m = favoritesLoaded(compact(baseModel()), [fav("Trumpet")], [])
    const [first] = step(
      m,
      AppMessage.RecentRecorded({ favorites: [fav("Trumpet")], recents: [fav("Horn"), fav("Lead")] }),
    )
    expect(first.favorites.recents.map((r) => r.preset)).toEqual(["Horn", "Lead"])
    expect(first.favorites.loaded).toBe(true)
    // Choosing Lead again moves it to the front without a duplicate.
    const [moved] = step(
      first,
      AppMessage.RecentRecorded({
        favorites: [fav("Trumpet")],
        recents: [fav("Lead"), fav("Horn")],
      }),
    )
    expect(moved.favorites.recents.map((r) => r.preset)).toEqual(["Lead", "Horn"])
    expect(new Set(moved.favorites.recents.map(favoriteKey)).size).toBe(2)
    const [failed] = step(
      moved,
      AppMessage.RecentRecordFailed({ message: "recent write failed" }),
    )
    expect(failed.favorites.error).toBe("recent write failed")
    expect(failed.favorites.recents).toEqual(moved.favorites.recents)
  })

  test("clicking favorites emits choose + recent with context and missing-deck errors", () => {
    const m = favoritesLoaded(compact(baseModel()), [fav("Trumpet")], [fav("Horn")])
    const [picked, cmds] = step(
      m,
      AppMessage.ClickedFavoritePreset({
        deckId: null,
        engine: "ZynAddSubFX",
        bank: "Brass",
        preset: "Trumpet",
        name: "Brass/Trumpet",
        context: "compact",
      }),
    )
    expect(cmds).toEqual([
      {
        _tag: "ChooseFavoritePreset",
        deckId: 2,
        engine: "ZynAddSubFX",
        bank: "Brass",
        preset: "Trumpet",
        context: "compact",
      },
      {
        _tag: "RecordRecent",
        engine: "ZynAddSubFX",
        bank: "Brass",
        preset: "Trumpet",
        name: "Brass/Trumpet",
      },
    ])
    expect(picked.favorites.error).toBeNull()

    const [, overlayCmds] = step(
      m,
      AppMessage.ClickedFavoritePreset({
        deckId: 3,
        engine: "RipplerX",
        bank: "Bells",
        preset: "Bell",
        name: "",
        context: "overlay",
      }),
    )
    expect(overlayCmds[0]).toMatchObject({ _tag: "ChooseFavoritePreset", deckId: 3, context: "overlay" })
    expect(overlayCmds[1]).toMatchObject({
      _tag: "RecordRecent",
      engine: "RipplerX",
      bank: "Bells",
      preset: "Bell",
      name: "Bells/Bell",
    })

    const noDeck: AppModel = {
      ...m,
      z: { ...m.z, chains: m.z.chains.filter((c) => c.id === 0) },
      focusDeckId: null,
    }
    const [missing, missingCmds] = step(
      noDeck,
      AppMessage.ClickedFavoritePreset({
        deckId: null,
        engine: "ZynAddSubFX",
        bank: "Brass",
        preset: "Trumpet",
        name: "Brass/Trumpet",
        context: "compact",
      }),
    )
    expect(missingCmds).toEqual([])
    expect(missing.favorites.error).toContain("No deck")
  })

  test("favorite preset chosen closes the overlay only in overlay context; failures set error", () => {
    const base = favoritesLoaded(baseModel(), [fav("Trumpet")], [])
    const overlayOpen: AppModel = {
      ...base,
      browserOverlay: {
        _tag: "Presets",
        deckId: 2,
        banks: [{ index: 0, name: "Brass" }],
        bank: 0,
        presets: [{ index: 0, name: "Trumpet" }],
        query: "",
        favOnly: false,
        loading: false,
        error: null,
      },
    }
    const [closed] = step(overlayOpen, AppMessage.FavoritePresetChosen({ state: base.z, context: "overlay" }))
    expect(closed.browserOverlay._tag).toBe("Closed")
    const [kept] = step(overlayOpen, AppMessage.FavoritePresetChosen({ state: base.z, context: "compact" }))
    expect(kept.browserOverlay._tag).toBe("Presets")
    const [failed] = step(base, AppMessage.FavoritePresetFailed({ message: "preset missing" }))
    expect(failed.favorites.error).toBe("preset missing")
  })

  test("filter, overlay query/favorites toggle and preset-step recents", () => {
    const base = favoritesLoaded(compact(baseModel()), [fav("Trumpet")], [])
    const [filtered] = step(base, AppMessage.SelectedFavoriteFilter({ filter: "favorites" }))
    expect(filtered.sound.favFilter).toBe("favorites")
    const [all] = step(filtered, AppMessage.SelectedFavoriteFilter({ filter: "all" }))
    expect(all.sound.favFilter).toBe("all")

    const overlayOpen: AppModel = {
      ...base,
      browserOverlay: {
        _tag: "Presets",
        deckId: 2,
        banks: [{ index: 0, name: "Brass" }],
        bank: 0,
        presets: [{ index: 0, name: "Trumpet" }],
        query: "",
        favOnly: false,
        loading: false,
        error: null,
      },
    }
    const [queried] = step(overlayOpen, AppMessage.UpdatedOverlayPresetQuery({ query: "tr" }))
    expect(queried.browserOverlay).toMatchObject({ query: "tr" })
    const [favOnly] = step(queried, AppMessage.ClickedOverlayFavToggle())
    expect(favOnly.browserOverlay).toMatchObject({ favOnly: true })
    const [favOff] = step(favOnly, AppMessage.ClickedOverlayFavToggle())
    expect(favOff.browserOverlay).toMatchObject({ favOnly: false })
    const untouched = step(base, AppMessage.ClickedOverlayFavToggle())[0]
    expect(untouched.browserOverlay._tag).toBe("Closed")

    const ready: AppModel = {
      ...base,
      sound: {
        ...base.sound,
        presets: {
          _tag: "Ready",
          deckId: 2,
          synthName: "ZynAddSubFX",
          banks: [{ index: 0, name: "Bank A" }, { index: 1, name: "Bank B" }],
          presets: [{ index: 0, name: "Brass" }],
          bank: 1,
          query: "",
        },
      },
    }
    const nextState = {
      ...ready.z,
      chains: ready.z.chains.map((c) =>
        c.id === 2
          ? { ...c, processors: c.processors.map((p) => (p.kind === "synth" ? { ...p, preset: "NewPreset" } : p)) }
          : c,
      ),
    }
    const [stepped, cmds] = step(ready, AppMessage.PresetStepped({ state: nextState }))
    expect(stepped.sound.presets._tag).toBe("Ready")
    expect(cmds).toContainEqual({
      _tag: "RecordRecent",
      engine: "ZynAddSubFX",
      bank: "Bank B",
      preset: "NewPreset",
      name: "Bank B/NewPreset",
    })
    // Missing preset names never crash and never record a bogus recent.
    const noPresetState = {
      ...nextState,
      chains: nextState.chains.map((c) =>
        c.id === 2
          ? { ...c, processors: c.processors.map((p) => (p.kind === "synth" ? { ...p, preset: null } : p)) }
          : c,
      ),
    }
    const [, noCmds] = step(ready, AppMessage.PresetStepped({ state: noPresetState }))
    expect(noCmds.some((c) => c._tag === "RecordRecent")).toBe(false)
  })
})
