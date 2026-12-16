// Pure snapshot/ZS3 validation and labels.

import type { SnapshotOpenState, SnapshotView } from "../domain/model.js"

export const SNAP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\.zss$/

export const validateSnapshotName = (
  raw: string,
): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly error: string } => {
  const trimmed = raw.trim()
  if (trimmed === "") return { ok: false, error: "enter a snapshot name" }
  const name = trimmed.endsWith(".zss") ? trimmed : `${trimmed}.zss`
  if (!SNAP_NAME_RE.test(name) || name.includes("..")) {
    return {
      ok: false,
      error: "invalid name: letters, digits, space, . _ - only (max 64 chars, .zss)",
    }
  }
  return { ok: true, name }
}

export const snapshotExists = (view: SnapshotView, name: string): boolean =>
  view.snapshots.includes(name)

export const zs3Title = (view: SnapshotView | null, id: string): string => {
  const z = view?.zs3.find((x) => x.id === id)
  return z?.title || id
}

export const zs3Notice = (
  view: SnapshotView,
  changed: boolean,
  loadedZs3: string | null,
  message: string | null,
  forward: boolean,
): string => {
  if (!changed) return message ?? (forward ? "no next ZS3" : "no previous ZS3")
  const id = loadedZs3 ?? view.currentZs3 ?? ""
  return `loaded ZS3 ${zs3Title(view, id)}`
}

export const snapshotSavedNotice = (saved: string | null, fallback: string): string =>
  `saved ${saved ?? fallback}`

export const snapshotLoadedNotice = (loaded: string | null, fallback: string): string =>
  `loaded ${loaded ?? fallback}`

export const zs3SavedNotice = (id: string, title: string | null): string =>
  `saved ZS3 ${id}${title ? ` (${title})` : ""}`

export const initialSnapshotOpenState = (view: SnapshotView): SnapshotOpenState => ({
  view,
  busy: "idle",
  error: null,
  notice: null,
  saveName: "",
  zs3Title: "",
  pending: { _tag: "None" },
})
