import { describe, expect, test } from "bun:test"
import { DEFAULT_PROPS, EMPTY_MODEL, type AppModel, type SetlistItem, type SetlistView } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd } from "../domain/commands.js"
import { update } from "../core/update.js"
import { keyDownMessage } from "../core/shortcuts.js"
import {
  morePageRoute,
  moreTitle,
  parentRoute,
  routeHash,
  routeOfHash,
  routeTab,
} from "../core/navigation.js"
import {
  normalizeSetlistAvailable,
  normalizeSetlistItem,
  normalizeSetlistReply,
} from "../core/normalize.js"
import {
  activeSetlistItem,
  initialSetlistReady,
  setlistSnapshotChoice,
  setlistZs3Choice,
} from "../core/setlist.js"
import { baseModel, bootstrappedMsg } from "./fixtures.js"

const tags = (cmds: ReadonlyArray<CoreCmd>) => cmds.map((c) => c._tag)
const step = (m: AppModel, msg: AppMessage) => update(m, msg)

const itemFixture = (
  id: string,
  kind: "snapshot" | "zs3",
  snapshot: string,
  title: string,
  zs3Id: string | null = null,
): SetlistItem => ({ id, kind, snapshot, title, zs3Id })

const viewFixture = (overrides: Partial<SetlistView> = {}): SetlistView => ({
  items: [
    itemFixture("sl-1", "snapshot", "a.zss", "a"),
    itemFixture("sl-2", "zs3", "a.zss", "Verse", "zs3-1"),
  ],
  activeId: null,
  available: {
    snapshots: ["a.zss", "b.zss"],
    current: "a.zss",
    zs3: [
      { id: "zs3-1", title: "Verse", index: 0 },
      { id: "zs3-2", title: "Chorus", index: 1 },
    ],
  },
  ...overrides,
})

const readyModel = (view: SetlistView = viewFixture(), overrides: Partial<AppModel> = {}): AppModel => ({
  ...baseModel(),
  setlistOpen: true,
  setlist: initialSetlistReady(view),
  ...overrides,
})

const compact = (m: AppModel, hash = "#/play"): AppModel => ({
  ...m,
  viewport: { width: 390, height: 844 },
  location: { ...m.location, hash },
})

describe("setlist normalization", () => {
  test("items keep kind/zs3Id and drop unusable entries", () => {
    expect(normalizeSetlistItem({ id: " sl-1 ", kind: "snapshot", snapshot: " song.zss ", title: " song " })).toEqual(
      { id: "sl-1", kind: "snapshot", snapshot: "song.zss", title: "song", zs3Id: null },
    )
    // A snapshot item never keeps a stray zs3Id.
    expect(
      normalizeSetlistItem({ id: "sl-1", kind: "snapshot", snapshot: "a.zss", title: "a", zs3Id: "zs3-1" }),
    ).toEqual({ id: "sl-1", kind: "snapshot", snapshot: "a.zss", title: "a", zs3Id: null })
    // Titles fall back to the snapshot basename / the ZS3 id.
    expect(normalizeSetlistItem({ id: "sl-2", kind: "snapshot", snapshot: "000-Factory/tpl.zss" })?.title).toBe("tpl")
    expect(
      normalizeSetlistItem({ id: "sl-3", kind: "zs3", snapshot: "a.zss", zs3Id: "zs3-1", title: "  " }),
    ).toEqual({ id: "sl-3", kind: "zs3", snapshot: "a.zss", title: "zs3-1", zs3Id: "zs3-1" })
    // An unknown kind degrades to a snapshot, never a crash.
    expect(normalizeSetlistItem({ id: "sl-4", kind: "bogus", snapshot: "a.zss", title: "a" })?.kind).toBe("snapshot")
    // Unusable items are dropped.
    expect(normalizeSetlistItem({ kind: "snapshot", snapshot: "a.zss", title: "a" })).toBeNull()
    expect(normalizeSetlistItem({ id: "sl-1", kind: "snapshot", snapshot: "  ", title: "a" })).toBeNull()
    expect(normalizeSetlistItem({ id: "sl-1", kind: "zs3", snapshot: "a.zss", title: "no zs3 id" })).toBeNull()
  })

  test("available defaults to an empty catalogue", () => {
    expect(normalizeSetlistAvailable(null)).toEqual({ snapshots: [], current: null, zs3: [] })
    expect(normalizeSetlistAvailable(undefined)).toEqual({ snapshots: [], current: null, zs3: [] })
    expect(normalizeSetlistAvailable({})).toEqual({ snapshots: [], current: null, zs3: [] })
    expect(
      normalizeSetlistAvailable({
        snapshots: ["a.zss"],
        current: "a.zss",
        zs3: [{ title: null, index: 2.4 }, { id: "zs3-2", title: "Chorus", index: 1 }],
      }),
    ).toEqual({
      snapshots: ["a.zss"],
      current: "a.zss",
      zs3: [
        { id: "zs3:0", title: "", index: 2 },
        { id: "zs3-2", title: "Chorus", index: 1 },
      ],
    })
  })

  test("replies normalize items, activeId, item and changed", () => {
    const reply = normalizeSetlistReply({
      ok: true,
      items: [
        { id: "sl-1", kind: "snapshot", snapshot: "a.zss", title: "a" },
        { id: "sl-1", kind: "snapshot", snapshot: "dup.zss", title: "dup" },
        { id: "sl-2", kind: "zs3", snapshot: "a.zss", zs3Id: "zs3-1", title: "Verse" },
        { id: "sl-3", kind: "zs3", snapshot: "a.zss", title: "missing zs3 id" },
      ],
      activeId: "sl-2",
      available: { snapshots: ["a.zss"], current: "a.zss", zs3: [{ id: "zs3-1", title: "Verse", index: 0 }] },
      item: { id: "sl-2", kind: "zs3", snapshot: "a.zss", zs3Id: "zs3-1", title: "Verse" },
      changed: true,
    })
    expect(reply.ok).toBe(true)
    expect(reply.error).toBeNull()
    expect(reply.changed).toBe(true)
    expect(reply.view.items.map((i) => i.id)).toEqual(["sl-1", "sl-2"])
    expect(reply.view.activeId).toBe("sl-2")
    expect(reply.view.available.current).toBe("a.zss")
    expect(reply.item).toEqual(itemFixture("sl-2", "zs3", "a.zss", "Verse", "zs3-1"))

    // A stale activeId is cleared; a reply without a view is an empty one.
    const stale = normalizeSetlistReply({ ok: false, error: "boom", activeId: "sl-9", items: [] })
    expect(stale.ok).toBe(false)
    expect(stale.error).toBe("boom")
    expect(stale.view).toEqual({
      items: [],
      activeId: null,
      available: { snapshots: [], current: null, zs3: [] },
    })
    expect(stale.item).toBeNull()
    expect(stale.changed).toBeNull()

    const bare = normalizeSetlistReply({})
    expect(bare.ok).toBe(true)
    expect(bare.view.items).toEqual([])
    expect(bare.view.activeId).toBeNull()
  })
})

describe("setlist navigation", () => {
  test("More → Setlist route round-trips, titles and backs out to More root", () => {
    expect(routeOfHash("#/more/setlist")).toEqual({ _tag: "MoreSetlist" })
    expect(routeHash({ _tag: "MoreSetlist" })).toBe("#/more/setlist")
    expect(routeOfHash(routeHash({ _tag: "MoreSetlist" }))).toEqual({ _tag: "MoreSetlist" })
    expect(routeTab({ _tag: "MoreSetlist" })).toBe("more")
    expect(moreTitle({ _tag: "MoreSetlist" })).toBe("Setlist")
    expect(morePageRoute("setlist")).toEqual({ _tag: "MoreSetlist" })
    expect(parentRoute({ _tag: "MoreSetlist" })).toEqual({ _tag: "MoreRoot" })
    // Near-misses stay on the More root.
    expect(routeOfHash("#/more/setlistx")).toEqual({ _tag: "MoreRoot" })
    expect(routeOfHash("#/more/setlists")).toEqual({ _tag: "MoreRoot" })
  })

  test("compact More root opens the setlist page and fetches once", () => {
    const m = compact(baseModel(), "#/more")
    const [page, cmds] = step(m, AppMessage.ClickedMoreItem({ page: "setlist" }))
    expect(page.location.hash).toBe("#/more/setlist")
    expect(page.location.from).toBe("#/more")
    expect(page.setlist._tag).toBe("Loading")
    expect(tags(cmds)).toEqual(["HistoryPush", "FetchSetlist"])

    const [ready] = step(page, AppMessage.SetlistFetched({ view: viewFixture() }))
    expect(ready.setlist._tag).toBe("Ready")

    // Back pops history when the origin matches, and replaces with the parent
    // route on a direct entry.
    expect(step(ready, AppMessage.ClickedMoreBack())).toEqual([ready, [{ _tag: "HistoryBack" }]])
    const direct = compact(readyModel(), "#/more/setlist")
    const [parent, parentCmds] = step(direct, AppMessage.ClickedMoreBack())
    expect(parent.location.hash).toBe("#/more")
    expect(parentCmds[0]).toMatchObject({ _tag: "HistoryReplace", hash: "#/more" })

    // Returning to the page reloads it when it was never fetched.
    const [again, againCmds] = step(
      compact(baseModel(), "#/more"),
      AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/more/setlist", historySheet: null, from: "#/more" } }),
    )
    expect(again.setlist._tag).toBe("Loading")
    expect(tags(againCmds)).toEqual(["FetchSetlist"])
  })

  test("a compact deep link to #/more/setlist loads on bootstrap", () => {
    const deep = compact(EMPTY_MODEL(DEFAULT_PROPS), "#/more/setlist")
    const [booted, cmds] = step(deep, bootstrappedMsg())
    expect(booted.setlist._tag).toBe("Loading")
    expect(tags(cmds)).toContain("FetchSetlist")
  })
})

describe("setlist panel state", () => {
  test("desktop button opens the overlay, fetches once and toggles closed", () => {
    const m = baseModel()
    expect(m.setlistOpen).toBe(false)
    expect(m.setlist._tag).toBe("Closed")

    const [opened, cmds] = step(m, AppMessage.ClickedSetlistButton())
    expect(opened.setlistOpen).toBe(true)
    expect(opened.setlist._tag).toBe("Loading")
    expect(tags(cmds)).toEqual(["FetchSetlist"])

    // Clicking again closes the overlay without discarding the loaded view.
    const [closed, closedCmds] = step(
      { ...opened, setlist: initialSetlistReady(viewFixture()) },
      AppMessage.ClickedSetlistButton(),
    )
    expect(closed.setlistOpen).toBe(false)
    expect(closed.setlist._tag).toBe("Ready")
    expect(closedCmds).toEqual([])

    // Re-opening a ready panel does not refetch.
    const [reopened, reopenCmds] = step(closed, AppMessage.ClickedSetlistButton())
    expect(reopened.setlistOpen).toBe(true)
    expect(reopenCmds).toEqual([])

    // A failed panel retries on open.
    const failed: AppModel = { ...m, setlistOpen: false, setlist: { _tag: "Failed", message: "down" } }
    const [retried, retryCmds] = step(failed, AppMessage.ClickedSetlistButton())
    expect(retried.setlistOpen).toBe(true)
    expect(retried.setlist._tag).toBe("Loading")
    expect(tags(retryCmds)).toEqual(["FetchSetlist"])

    const [closedAgain, noCmds] = step(m, AppMessage.ClickedCloseSetlist())
    expect(closedAgain).toEqual(m)
    expect(noCmds).toEqual([])
  })

  test("fetch results only apply while loading and failures are announced", () => {
    const loading: AppModel = { ...compact(baseModel(), "#/more/setlist"), setlist: { _tag: "Loading" } }
    const view = viewFixture()
    const [ready, cmds] = step(loading, AppMessage.SetlistFetched({ view }))
    expect(ready.setlist).toEqual(initialSetlistReady(view))
    expect(cmds).toEqual([])

    // Stale fetch results outside Loading are ignored.
    expect(step(ready, AppMessage.SetlistFetched({ view }))).toEqual([ready, []])
    expect(step(baseModel(), AppMessage.SetlistFetched({ view }))[0].setlist._tag).toBe("Closed")

    const [failed] = step(loading, AppMessage.SetlistFetchFailed({ message: "no box" }))
    expect(failed.setlist).toEqual({ _tag: "Failed", message: "no box" })
    expect(step(ready, AppMessage.SetlistFetchFailed({ message: "late" }))).toEqual([ready, []])

    // Refresh (and the failed-state retry) reload the whole panel.
    const [refreshing, refreshCmds] = step(ready, AppMessage.ClickedRefreshSetlist())
    expect(refreshing.setlist._tag).toBe("Loading")
    expect(refreshCmds).toEqual([{ _tag: "FetchSetlist" }])
  })

  test("add pickers default to the current snapshot and the first ZS3", () => {
    const ready = initialSetlistReady(viewFixture())
    expect(setlistSnapshotChoice(ready)).toBe("a.zss")
    expect(setlistZs3Choice(ready)).toBe("zs3-1")

    // An explicit pick wins when it is still offered.
    expect(setlistSnapshotChoice({ view: ready.view, snapshotChoice: "b.zss" })).toBe("b.zss")
    expect(setlistZs3Choice({ view: ready.view, zs3Choice: "zs3-2" })).toBe("zs3-2")
    // A pick that is gone falls back to the default.
    expect(setlistSnapshotChoice({ view: ready.view, snapshotChoice: "gone.zss" })).toBe("a.zss")
    expect(setlistZs3Choice({ view: ready.view, zs3Choice: "zs3-9" })).toBe("zs3-1")

    // No current snapshot: first listed; nothing listed: empty.
    const noCurrent = viewFixture({
      available: { snapshots: ["b.zss", "c.zss"], current: null, zs3: [] },
    })
    const state = initialSetlistReady(noCurrent)
    expect(setlistSnapshotChoice(state)).toBe("b.zss")
    expect(setlistZs3Choice(state)).toBe("")

    const empty = initialSetlistReady({
      items: [],
      activeId: null,
      available: { snapshots: [], current: null, zs3: [] },
    })
    expect(setlistSnapshotChoice(empty)).toBe("")
    expect(setlistZs3Choice(empty)).toBe("")
  })

  test("choice messages update the pickers and active item resolves by id", () => {
    const ready = readyModel()
    const [picked] = step(ready, AppMessage.UpdatedSetlistSnapshotChoice({ value: "b.zss" }))
    expect(picked.setlist).toMatchObject({ _tag: "Ready", snapshotChoice: "b.zss" })
    const [pickedZs3] = step(picked, AppMessage.UpdatedSetlistZs3Choice({ value: "zs3-2" }))
    expect(pickedZs3.setlist).toMatchObject({ _tag: "Ready", zs3Choice: "zs3-2" })
    // Choices are ignored outside Ready.
    expect(step(baseModel(), AppMessage.UpdatedSetlistSnapshotChoice({ value: "b.zss" }))[0].setlist._tag).toBe("Closed")

    expect(activeSetlistItem(viewFixture())).toBeNull()
    expect(activeSetlistItem(viewFixture({ activeId: "sl-2" }))?.title).toBe("Verse")
    expect(activeSetlistItem(viewFixture({ activeId: "sl-9" }))).toBeNull()
  })

  test("adding snapshots and ZS3s emits commands and announces results", () => {
    const ready = readyModel()
    const [adding, addCmds] = step(ready, AppMessage.ClickedSetlistAddSnapshot())
    expect(adding.setlist).toMatchObject({ _tag: "Ready", busy: true, error: null, notice: null })
    expect(addCmds).toEqual([
      { _tag: "SetlistAdd", target: { _tag: "Snapshot", snapshot: "a.zss" } },
    ])

    const added = viewFixture({
      items: [...viewFixture().items, itemFixture("sl-3", "snapshot", "b.zss", "b")],
    })
    const [afterAdd] = step(adding, AppMessage.SetlistAdded({ view: added, item: itemFixture("sl-3", "snapshot", "b.zss", "b") }))
    expect(afterAdd.setlist).toMatchObject({
      _tag: "Ready",
      busy: false,
      error: null,
      notice: "added b",
      view: added,
    })

    // ZS3 add uses the picked ZS3 of the current snapshot.
    const [zs3Adding, zs3Cmds] = step(
      readyModel(),
      AppMessage.ClickedSetlistAddZs3(),
    )
    expect(zs3Adding.setlist).toMatchObject({ _tag: "Ready", busy: true })
    expect(zs3Cmds).toEqual([{ _tag: "SetlistAdd", target: { _tag: "Zs3", zs3Id: "zs3-1" } }])

    // No catalogue → an error notice instead of a doomed command.
    const noCatalog = readyModel(
      viewFixture({ available: { snapshots: [], current: null, zs3: [] } }),
    )
    const [noSnap, noSnapCmds] = step(noCatalog, AppMessage.ClickedSetlistAddSnapshot())
    expect(noSnap.setlist).toMatchObject({ _tag: "Ready", error: "no snapshot available to add", notice: null })
    expect(noSnapCmds).toEqual([])
    const [noZs3, noZs3Cmds] = step(noCatalog, AppMessage.ClickedSetlistAddZs3())
    expect(noZs3.setlist).toMatchObject({ _tag: "Ready", error: "no ZS3 in the current snapshot" })
    expect(noZs3Cmds).toEqual([])
  })

  test("remove, move, load and step emit commands with the busy guard", () => {
    const ready = readyModel()

    const [removing, removeCmds] = step(ready, AppMessage.ClickedSetlistRemove({ id: "sl-1" }))
    expect(removeCmds).toEqual([{ _tag: "SetlistRemove", id: "sl-1" }])
    const [removed] = step(
      removing,
      AppMessage.SetlistRemoved({ view: viewFixture({ items: [itemFixture("sl-2", "zs3", "a.zss", "Verse", "zs3-1")] }), item: itemFixture("sl-1", "snapshot", "a.zss", "a") }),
    )
    expect(removed.setlist).toMatchObject({ _tag: "Ready", busy: false, notice: "removed a" })

    const [movingUp, upCmds] = step(ready, AppMessage.ClickedSetlistMove({ id: "sl-2", delta: -1 }))
    expect(upCmds).toEqual([{ _tag: "SetlistMove", id: "sl-2", delta: -1 }])
    expect(movingUp.setlist).toMatchObject({ _tag: "Ready", busy: true })
    const [moved] = step(
      movingUp,
      AppMessage.SetlistMoved({ view: viewFixture(), item: itemFixture("sl-2", "zs3", "a.zss", "Verse", "zs3-1") }),
    )
    expect(moved.setlist).toMatchObject({ _tag: "Ready", notice: "moved Verse", busy: false })
    // delta 0 is ignored (no command), matching the server.
    expect(step(ready, AppMessage.ClickedSetlistMove({ id: "sl-2", delta: 0 }))).toEqual([ready, []])

    // Busy guard: every action is a no-op while one is in flight.
    expect(step(movingUp, AppMessage.ClickedSetlistRemove({ id: "sl-1" }))).toEqual([movingUp, []])
    expect(step(movingUp, AppMessage.ClickedSetlistMove({ id: "sl-1", delta: 1 }))).toEqual([movingUp, []])
    expect(step(movingUp, AppMessage.ClickedSetlistLoad({ id: "sl-1" }))).toEqual([movingUp, []])
    expect(step(movingUp, AppMessage.ClickedSetlistStep({ forward: true }))).toEqual([movingUp, []])
    expect(step(movingUp, AppMessage.ClickedSetlistAddSnapshot())).toEqual([movingUp, []])
    expect(step(movingUp, AppMessage.ClickedSetlistAddZs3())).toEqual([movingUp, []])

    const [loadingItem, loadCmds] = step(ready, AppMessage.ClickedSetlistLoad({ id: "sl-2" }))
    expect(loadCmds).toEqual([{ _tag: "SetlistLoad", id: "sl-2" }])
    expect(loadingItem.setlist).toMatchObject({ _tag: "Ready", busy: true, error: null, notice: null })

    const [stepping, stepCmds] = step(ready, AppMessage.ClickedSetlistStep({ forward: true }))
    expect(stepCmds).toEqual([{ _tag: "SetlistStep", forward: true }])
    expect(stepping.setlist).toMatchObject({ _tag: "Ready", busy: true })

    // An empty setlist has nowhere to step.
    const empty = readyModel(viewFixture({ items: [], activeId: null }))
    expect(step(empty, AppMessage.ClickedSetlistStep({ forward: true }))).toEqual([empty, []])
    // Actions outside Ready are ignored.
    expect(step(baseModel(), AppMessage.ClickedSetlistLoad({ id: "sl-1" }))[1]).toEqual([])
  })

  test("a successful load refreshes the box and keeps the panel open", () => {
    const busy = step(readyModel(), AppMessage.ClickedSetlistLoad({ id: "sl-2" }))[0]
    const loadedView = viewFixture({ activeId: "sl-2" })
    const [loaded, cmds] = step(
      { ...busy, selectedProcId: 100 },
      AppMessage.SetlistLoaded({
        view: loadedView,
        item: itemFixture("sl-2", "zs3", "a.zss", "Verse", "zs3-1"),
        changed: true,
      }),
    )
    expect(loaded.setlist).toMatchObject({
      _tag: "Ready",
      busy: false,
      error: null,
      notice: "loaded Verse",
      view: loadedView,
    })
    expect(loaded.selectedProcId).toBeNull()
    expect(loaded.sound.presets._tag).toBe("Idle")
    expect(cmds).toEqual([{ _tag: "RefreshAll", reason: "restore" }])

    // An unchanged load result (nothing restored) only announces itself.
    const [unchanged, unchangedCmds] = step(
      busy,
      AppMessage.SetlistLoaded({
        view: loadedView,
        item: itemFixture("sl-2", "zs3", "a.zss", "Verse", "zs3-1"),
        changed: false,
      }),
    )
    expect(unchanged.setlist).toMatchObject({ _tag: "Ready", busy: false, notice: "loaded Verse" })
    expect(unchangedCmds).toEqual([])
  })

  test("next/prev report the ends without loading and restore otherwise", () => {
    const busy = step(readyModel(), AppMessage.ClickedSetlistStep({ forward: true }))[0]
    const loadedView = viewFixture({ activeId: "sl-2" })

    const [stepped, cmds] = step(
      busy,
      AppMessage.SetlistStepped({
        view: loadedView,
        item: itemFixture("sl-2", "zs3", "a.zss", "Verse", "zs3-1"),
        changed: true,
        forward: true,
      }),
    )
    expect(stepped.setlist).toMatchObject({ _tag: "Ready", busy: false, notice: "loaded Verse" })
    expect(cmds).toEqual([{ _tag: "RefreshAll", reason: "restore" }])

    const [atEnd, endCmds] = step(
      busy,
      AppMessage.SetlistStepped({
        view: loadedView,
        item: itemFixture("sl-2", "zs3", "a.zss", "Verse", "zs3-1"),
        changed: false,
        forward: true,
      }),
    )
    expect(atEnd.setlist).toMatchObject({ _tag: "Ready", busy: false, notice: "end of setlist" })
    expect(endCmds).toEqual([])

    const [atStart, startCmds] = step(
      busy,
      AppMessage.SetlistStepped({
        view: viewFixture({ activeId: "sl-1" }),
        item: null,
        changed: false,
        forward: false,
      }),
    )
    expect(atStart.setlist).toMatchObject({ notice: "start of setlist" })
    expect(startCmds).toEqual([])
  })

  test("action failures clear busy and announce the error; stale results are ignored", () => {
    const busy = step(readyModel(), AppMessage.ClickedSetlistLoad({ id: "sl-9" }))[0]
    const [failed] = step(busy, AppMessage.SetlistActionFailed({ message: "unknown setlist item 'sl-9'" }))
    expect(failed.setlist).toMatchObject({
      _tag: "Ready",
      busy: false,
      error: "unknown setlist item 'sl-9'",
      notice: null,
    })
    // Results outside Ready are ignored.
    const closed = baseModel()
    expect(step(closed, AppMessage.SetlistActionFailed({ message: "x" }))).toEqual([closed, []])
    expect(step(closed, AppMessage.SetlistAdded({ view: viewFixture(), item: itemFixture("sl-3", "snapshot", "b.zss", "b") }))).toEqual([
      closed,
      [],
    ])
  })
})

describe("setlist overlay precedence and viewport changes", () => {
  test("Escape closes sheet, then health, then the setlist overlay", () => {
    const escape = { key: "Escape", code: "Escape", editable: false, repeat: false }
    const open = readyModel()
    expect(keyDownMessage(open, escape)).toEqual(AppMessage.ClickedCloseSetlist())
    expect(keyDownMessage(open, escape) && step(open, AppMessage.ClickedCloseSetlist())[0].setlistOpen).toBe(false)

    const withHealth = { ...open, healthOpen: true }
    expect(keyDownMessage(withHealth, escape)).toEqual(AppMessage.ClickedCloseHealth())

    const withSheet = compact({ ...withHealth, sheet: { _tag: "LpHelp" } as const })
    expect(keyDownMessage(withSheet, escape)).toEqual(AppMessage.ShortcutCloseSheet())

    // Closed overlay: Escape does nothing.
    const closed = { ...open, setlistOpen: false }
    expect(keyDownMessage(closed, escape)).toBeUndefined()
    // The sheet-vs-health order still holds without a setlist overlay.
    expect(keyDownMessage({ ...closed, healthOpen: true }, escape)).toEqual(AppMessage.ClickedCloseHealth())
  })

  test("crossing the compact breakpoint closes the desktop overlay", () => {
    const desktop = readyModel()
    const [small] = step(desktop, AppMessage.WindowResized({ width: 390, height: 844 }))
    expect(small.setlistOpen).toBe(false)
    expect(small.setlist._tag).toBe("Closed")

    const [desktopAgain] = step({ ...small, viewport: { width: 1400, height: 900 } }, AppMessage.WindowResized({ width: 1400, height: 900 }))
    expect(desktopAgain.setlistOpen).toBe(false)
    expect(desktopAgain.setlist._tag).toBe("Closed")

    // Staying compact keeps the panel state (the compact page renders it).
    const [stillCompact] = step(small, AppMessage.WindowResized({ width: 400, height: 800 }))
    expect(stillCompact.setlist._tag).toBe("Closed")
  })
})
