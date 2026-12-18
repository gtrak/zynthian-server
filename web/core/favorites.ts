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

/** Banks reported as bare indices or "None" are implementation details, not useful labels. */
const isRawBankLabel = (bank: string): boolean => {
  const trimmed = bank.trim()
  return trimmed === "" || /^none$/i.test(trimmed) || /^\d+$/.test(trimmed)
}

/** Friendly title for a favorite/recent chip or row. */
export const favoriteDisplayName = (
  entry: FavoriteKeyParts & { readonly name?: string },
): string => {
  if (isRawBankLabel(entry.bank)) return entry.preset
  const named = entry.name?.trim() ?? ""
  return named !== "" ? named : favoriteEntryName(entry.bank, entry.preset)
}

/** Subtitle shown under a favorite/recent row (engine + meaningful bank only). */
export const favoriteDisplayContext = (entry: FavoriteKeyParts): string =>
  isRawBankLabel(entry.bank) ? entry.engine : `${entry.engine} · ${entry.bank}`

/** User-facing bank-chip label: never leak numeric indices or engine sentinels. */
export const bankDisplayName = (name: string | null | undefined, index: number): string => {
  const trimmed = String(name ?? "").trim()
  if (trimmed === "" || /^(none|null|undefined)$/i.test(trimmed)) return "Default bank"
  if (/^\d+$/.test(trimmed)) return `Bank ${Number(trimmed) + 1}`
  return trimmed === String(index) ? `Bank ${index + 1}` : trimmed
}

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

