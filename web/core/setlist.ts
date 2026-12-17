// Pure setlist helpers: picker defaults for the add controls and the notices an
// operation announces.

import type {
  SetlistItem,
  SetlistReadyState,
  SetlistView,
} from "../domain/model.js"

/** The snapshot the "add snapshot" button would append (current by default). */
export const setlistSnapshotChoice = (
  state: Pick<SetlistReadyState, "view" | "snapshotChoice">,
): string => {
  const available = state.view.available
  const choice = state.snapshotChoice
  if (choice !== "" && available.snapshots.includes(choice)) return choice
  if (available.current !== null && available.snapshots.includes(available.current)) {
    return available.current
  }
  return available.snapshots[0] ?? ""
}

/** The ZS3 the "add ZS3" button would append (first ZS3 by default). */
export const setlistZs3Choice = (
  state: Pick<SetlistReadyState, "view" | "zs3Choice">,
): string => {
  const zs3 = state.view.available.zs3
  const choice = state.zs3Choice
  if (choice !== "" && zs3.some((entry) => entry.id === choice)) return choice
  return zs3[0]?.id ?? ""
}

export const activeSetlistItem = (view: SetlistView): SetlistItem | null =>
  view.activeId === null ? null : (view.items.find((item) => item.id === view.activeId) ?? null)

export const setlistAddedNotice = (item: SetlistItem): string => `added ${item.title}`

export const setlistRemovedNotice = (item: SetlistItem | null): string =>
  item === null ? "removed item" : `removed ${item.title}`

export const setlistMovedNotice = (item: SetlistItem | null): string =>
  item === null ? "reordered" : `moved ${item.title}`

export const setlistLoadedNotice = (item: SetlistItem | null): string =>
  `loaded ${item?.title ?? "item"}`

export const setlistStepNotice = (
  item: SetlistItem | null,
  changed: boolean,
  forward: boolean,
): string => (changed ? setlistLoadedNotice(item) : forward ? "end of setlist" : "start of setlist")

export const initialSetlistReady = (view: SetlistView): SetlistReadyState => ({
  _tag: "Ready",
  view,
  busy: false,
  error: null,
  notice: null,
  snapshotChoice: "",
  zs3Choice: "",
})
