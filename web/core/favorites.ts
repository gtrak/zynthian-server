// Pure helpers for server-side preset favorites/recents.

import type { BankInfo, FavoriteFilter, FavoritePreset } from "../domain/model.js"

export const MAX_FAVORITES = 64
export const MAX_RECENTS = 24
export const MAX_FAVORITE_FIELD_CHARS = 128

export interface FavoriteKeyParts {
  readonly engine: string
  readonly bank: string
  readonly preset: string
}

/** Case-sensitive identity key for a preset. */
export const favoriteKey = (entry: FavoriteKeyParts): string =>
  `${entry.engine}\u0000${entry.bank}\u0000${entry.preset}`

export const isFavorite = (
  favorites: ReadonlyArray<FavoritePreset>,
  entry: FavoriteKeyParts,
): boolean => {
  const key = favoriteKey(entry)
  return favorites.some((f) => favoriteKey(f) === key)
}

export const bankLabelOf = (banks: ReadonlyArray<BankInfo>, bankIndex: number): string => {
  const bank = banks.find((b) => b.index === bankIndex)
  return bank !== undefined && bank.name.trim() !== "" ? bank.name : String(bankIndex)
}

export const favoriteEntryName = (bank: string, preset: string): string =>
  `${bank}/${preset}`

/** Filter main preset rows by the `all` / `favorites` toggle (search is applied separately). */
export const filterPresetsByFavorite = <T extends { readonly name: string }>(
  presets: ReadonlyArray<T>,
  filter: FavoriteFilter,
  engine: string,
  bank: string,
  favorites: ReadonlyArray<FavoritePreset>,
): ReadonlyArray<T> => {
  if (filter === "all") return presets
  return presets.filter((p) => isFavorite(favorites, { engine, bank, preset: p.name }))
}

/** Favorites/recents quick lists for one engine (desktop overlay). */
export const favoritesForEngine = (
  entries: ReadonlyArray<FavoritePreset>,
  engine: string,
): ReadonlyArray<FavoritePreset> => entries.filter((e) => e.engine === engine)

