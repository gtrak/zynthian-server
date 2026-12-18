// Pure Elm-style update: (Model, AppMessage) -> [Model, CoreCmd[]].
// No Effect runtime, DOM, fetch or timers are used here. Every state transition
// is deterministic and covered by functional tests.

import type {
  AppModel,
  InitialProps,
  LpState,
  MixerData,
  MixerOverride,
  MpkKnobAction,
  ParamOverride,
  SeqArrangementState,
  PadMode,
  Route,
  RouteRule,
  SheetKind,
  SheetState,
  SnapshotOpenState,
  ZynthianState,
} from "../domain/model.js"
import {
  EMPTY_BACKUP,
  EMPTY_MODEL,
  MPK_DEFAULT_KNOB_ACTIONS,
  MPK_KNOB_ACTIONS,
  MPK_KNOB_COUNT,
} from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd, SeqRequest } from "../domain/commands.js"
import { makeLpSet, makePref } from "../domain/commands.js"
import { isCompactViewport, navTabRoute, morePageRoute, parentRoute, routeHash, routeOfHash, routeTab, soundRoute, soundTabOfRoute } from "./navigation.js"
import { vncVisible } from "./selectors.js"
import {
  controllerChain,
  decksOf,
  findController,
  focusDeck,
  normalizedFocusId,
  synthOf,
  fxOf,
  isLaunchpadName,
  isMpkName,
  withControllerValue,
  withDeckMixer,
} from "./decks.js"
import { clamp, deckChannel, keyboardEnd } from "./pitch.js"
import { effectiveCanvasSize, hitSurface, knobValueDuringDrag } from "./canvas.js"
import { bankLabelOf, favoriteEntryName } from "./favorites.js"
import {
  MAX_ROUTE_ZONES,
  defaultRouteDraft,
  draftsFromRules,
  routeDraftOf,
  rulesForDev,
  validateRouteDraft,
} from "./routes.js"
import { monitorPlaybackLatencyMs, monitorToggleIntent } from "./monitor.js"
import {
  applySeqArrangementView,
  applySeqScenes,
  applySeqState,
  applySeqTiming,
  parseSeqArrangementRepeats,
  parseSeqTimingInput,
  seqArrangementActionFailed,
  seqArrangementAdd,
  seqArrangementMove,
  seqArrangementPlayRequested,
  seqArrangementPlayed,
  seqArrangementPollFailed,
  seqArrangementPolled,
  seqArrangementRemove,
  seqArrangementSaveRequested,
  seqArrangementSaveSucceeded,
  seqArrangementSelectedPhrase,
  seqArrangementSetLoop,
  seqArrangementSetPhrase,
  seqArrangementSetRepeats,
  seqArrangementStopRequested,
  seqArrangementStopped,
  seqClearAll as seqClearAllCore,
  seqClearLane as seqClearLaneCore,
  seqEditFailed,
  seqEditSucceeded,
  seqHistorySucceeded,
  seqPollFailed,
  seqPollPlayhead,
  seqPollState,
  seqQueueFailed,
  seqRecordActionFailed,
  seqRecordCancelled,
  seqRecordClientFinalizeHeld,
  seqRecordClientNoteOff,
  seqRecordClientNoteOn,
  seqRecordCountInUpdated,
  seqRecordFailed,
  seqRecordFetched,
  seqRecordQuantizeUpdated,
  seqRecordRequested,
  seqRecordStarted,
  seqRecordStoppedApplied,
  seqRollClearSelection,
  seqRollCopy,
  seqRollCut,
  seqRollDeleteNote,
  seqRollDeleteSelection,
  seqRollDragCancel,
  seqRollDragEnd,
  seqRollDragEnter,
  seqRollDragStart,
  seqRollDuplicate,
  seqRollEraseEnter,
  seqRollEraseStart,
  seqRollInvertSelection,
  seqRollMarqueeEnter,
  seqRollMarqueeStart,
  seqRollMoveEnter,
  seqRollMoveStart,
  seqRollNudge,
  seqRollPaste,
  seqRollRangeEnter,
  seqRollRangeStart,
  seqRollResizeEnter,
  seqRollResizeStart,
  seqRollSelectAll,
  seqRollSelectNote,
  seqRollSetTool,
  seqSceneAfterRemove,
  seqSceneIndex,
  seqScenePlaySucceeded,
  seqSceneStart,
  seqSceneStop,
  seqSceneStopSucceeded,
  seqSetLength,
  seqSetNotePref,
  seqSetTempo,
  seqStart,
  seqStop,
  seqTimingCommitted,
  seqTimingDraftCleared,
  seqTimingDraftUpdated,
  seqTimingPatchFor,
  seqToggle,
  seqToggleRoll,
} from "./sequencer.js"
import {
  initialSnapshotOpenState,
  snapshotExists,
  snapshotLoadedNotice,
  snapshotSavedNotice,
  validateSnapshotName,
  zs3SavedNotice,
  zs3Title,
} from "./snapshots.js"
import {
  initialSetlistReady,
  setlistAddedNotice,
  setlistLoadedNotice,
  setlistMovedNotice,
  setlistRemovedNotice,
  setlistSnapshotChoice,
  setlistStepNotice,
  setlistZs3Choice,
} from "./setlist.js"
import { clampRollZoom, encodeDevFollow, parseRollDurationInput, parseRollVelocityInput } from "./prefs.js"

type UpdateResult = readonly [AppModel, ReadonlyArray<CoreCmd>]

const noCmd = (model: AppModel): UpdateResult => [model, []]

const validMpkChan = (chan: number | null): boolean =>
  chan === null || (Number.isInteger(chan) && chan >= 0 && chan <= 15)

const SETTINGS_KEY = { semitoneMap: { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14, p: 15 } as Readonly<Record<string, number>> }

const withStatus = (model: AppModel, text: string, tone: AppModel["status"]["tone"]): AppModel => ({
  ...model,
  status: { text, tone },
})

const routeOf = (model: Pick<AppModel, "location">): Route => routeOfHash(model.location.hash)
const isCompact = (model: Pick<AppModel, "viewport">): boolean => isCompactViewport(model.viewport)

const syncVncStatus = (model: AppModel): AppModel => {
  if (!vncVisible(model)) {
    return model.vnc._tag === "Closed" ? model : { ...model, vnc: { _tag: "Closed" } }
  }
  if (model.vnc._tag === "Closed") return { ...model, vnc: { _tag: "Connecting" } }
  return model
}

/** Drop transient roll/clear interaction state on view, scene or route changes.
 * Selection, time range and any drag preview are discarded; the clipboard and
 * tool choice survive so notes can be moved between scenes. */
const clearSeqTransient = (model: AppModel): AppModel => {
  const cancelled =
    model.seq.rollDrag === null ? model.seq : seqRollDragCancel(model.seq, decksOf(model))
  const seq =
    cancelled.rollSelection.length === 0 && cancelled.rollTimeRange === null
      ? cancelled
      : { ...cancelled, rollSelection: [], rollTimeRange: null }
  if (!model.seqClearArmed && seq === model.seq) return model
  return { ...model, seqClearArmed: false, seq }
}

const sheetKindOf = (sheet: SheetState): SheetKind | null =>
  sheet._tag === "Closed" ? null : sheet._tag === "Decks" ? "decks" : sheet._tag === "Monitor" ? "monitor" : "lphelp"

const resetSoundForFocus = (sound: AppModel["sound"]): AppModel["sound"] => ({
  ...sound,
  engineMode: "presets",
  engineError: null,
  presets: { _tag: "Idle" },
  fx: { ...sound.fx, add: { _tag: "Closed" }, error: null, pendingRemove: null },
})

const resetSoundAfterRestore = (sound: AppModel["sound"]): AppModel["sound"] => ({
  ...sound,
  engineMode: "presets",
  presets: { _tag: "Idle" },
  fx: { ...sound.fx, add: { _tag: "Closed" }, error: null, pendingRemove: null },
})

const routeRulesOf = (model: Pick<AppModel, "routes">): ReadonlyArray<RouteRule> =>
  model.routes._tag === "Ready" ? model.routes.rules : []

const firstRoutingDeckChan = (model: Pick<AppModel, "z">): number =>
  decksOf(model).find((d) => d.midiChan !== null)?.midiChan ?? 0

const upsertRouteDraft = (model: AppModel, draft: AppModel["routeDrafts"][number]): AppModel => ({
  ...model,
  routeDrafts: [...model.routeDrafts.filter((d) => d.dev !== draft.dev), draft],
  routeDraftError: null,
})

const ensureFavorites = (model: AppModel): UpdateResult => {
  if (model.favorites.loaded || model.favorites.pending) return noCmd(model)
  return [
    { ...model, favorites: { ...model.favorites, pending: true, error: null } },
    [{ _tag: "FetchFavorites" }],
  ]
}

const bankLabelFor = (model: AppModel, deckId: number, synthName: string): string => {
  const st = model.sound.presets
  if (st._tag !== "Idle" && st.deckId === deckId && st.synthName === synthName) {
    return bankLabelOf(st.banks, st.bank)
  }
  return "0"
}

const recentPresetCmd = (
  engine: string,
  bank: string,
  preset: string,
  name?: string,
): CoreCmd => ({
  _tag: "RecordRecent",
  engine,
  bank,
  preset,
  name: name !== undefined && name.trim() !== "" ? name.trim() : favoriteEntryName(bank, preset),
})

// ---------------------------------------------------------------------------
// Resource-intent helpers (return commands; never touch the environment)

const releaseAll = (model: AppModel): UpdateResult => {
  if (
    model.keyboard.activeUi.length === 0 &&
    model.keyboard.heldKeys.length === 0 &&
    model.keyboard.pointers.length === 0
  ) {
    return [model, []]
  }
  const chan = deckChannel(focusDeck(model))
  const cmds: CoreCmd[] = model.keyboard.activeUi.map((note) => ({
    _tag: "MidiSynth",
    bytes: [0x80 | chan, note, 0],
  }))
  const released: AppModel = {
    ...model,
    keyboard: { ...model.keyboard, activeUi: [], heldKeys: [], pointers: [] },
  }
  const next =
    released.seq.record.clientCapture && released.seq.record.held.length > 0
      ? { ...released, seq: seqRecordClientFinalizeHeld(released.seq) }
      : released
  return [next, cmds]
}

const panicAll = (model: AppModel): UpdateResult => {
  const [relModel, relCmds] = releaseAll(model)
  return [relModel, [{ _tag: "MidiPanic" }, ...relCmds]]
}

const applySeqTransition = (
  model: AppModel,
  tr: { readonly seq: AppModel["seq"]; readonly requests: ReadonlyArray<SeqRequest> },
): UpdateResult => [
  { ...model, seq: tr.seq },
  tr.requests.map((request) => ({ _tag: "SeqEdit", request })),
]

const toggleSeqPlay = (model: AppModel): UpdateResult => {
  if (model.seqScene === 0) {
    const tr = model.seq.playing ? seqStop(model.seq) : seqStart(model.seq)
    const seq = { ...tr.seq, queuedScene: null }
    return [{ ...model, seq }, tr.requests.map((request) => ({ _tag: "SeqEdit", request }))]
  }
  // Non-default scenes launch/stop through the phrase-aware scene routes.
  const next = model.seq.playing ? seqSceneStop(model.seq) : seqSceneStart(model.seq)
  if (next === model.seq) {
    return model.seq.queuedScene === null
      ? noCmd(model)
      : noCmd({ ...model, seq: { ...model.seq, queuedScene: null } })
  }
  const seq = { ...next, queuedScene: null }
  const cmd: CoreCmd = model.seq.playing
    ? { _tag: "SeqSceneStop" }
    : { _tag: "SeqScenePlay", index: model.seqScene }
  return [{ ...model, seq }, [cmd]]
}

const focusChannel = (model: AppModel): number => deckChannel(focusDeck(model))

const addUiNote = (
  model: AppModel,
  note: number,
  velocity: number,
  atMs?: number,
): UpdateResult => {
  if (model.keyboard.activeUi.includes(note)) return [model, []]
  const chan = focusChannel(model)
  const next: AppModel = {
    ...model,
    keyboard: { ...model.keyboard, activeUi: [...model.keyboard.activeUi, note] },
    seq: seqRecordClientNoteOn(
      model.seq,
      chan,
      note,
      velocity,
      atMs,
      monitorPlaybackLatencyMs(model.monitorState),
    ),
  }
  return [next, [{ _tag: "MidiSynth", bytes: [0x90 | chan, note, clamp(velocity, 1, 127)] }]]
}

const removeUiNote = (model: AppModel, note: number, atMs?: number): UpdateResult => {
  if (!model.keyboard.activeUi.includes(note)) return [model, []]
  const chan = focusChannel(model)
  const next: AppModel = {
    ...model,
    keyboard: {
      ...model.keyboard,
      activeUi: model.keyboard.activeUi.filter((n) => n !== note),
    },
    seq: seqRecordClientNoteOff(model.seq, chan, note, atMs),
  }
  return [next, [{ _tag: "MidiSynth", bytes: [0x80 | chan, note, 0] }]]
}

const closeSheet = (model: AppModel): UpdateResult => {
  if (model.sheet._tag === "Closed") return noCmd(model)
  const hadHistory = model.location.historySheet !== null
  const next: AppModel = {
    ...model,
    sheet: { _tag: "Closed" },
    location: { ...model.location, historySheet: null },
  }
  return [next, hadHistory ? [{ _tag: "HistoryBack" }] : []]
}

const dismissSheet = (model: AppModel): UpdateResult => {
  if (model.sheet._tag === "Closed") return noCmd(model)
  const hadHistory = model.location.historySheet !== null
  const next: AppModel = {
    ...model,
    sheet: { _tag: "Closed" },
    location: { ...model.location, historySheet: null, from: hadHistory ? null : model.location.from },
  }
  return [
    next,
    hadHistory
      ? [
          {
            _tag: "HistoryReplace",
            hash: model.location.hash,
            sameUrl: true,
            historySheet: null,
            from: null,
          },
        ]
      : [],
  ]
}

const openSheet = (model: AppModel, kind: SheetKind): UpdateResult => {
  if (!isCompact(model)) return noCmd(model)
  const sheet: SheetState =
    kind === "decks"
      ? { _tag: "Decks", edit: { _tag: "None" } }
      : kind === "monitor"
        ? { _tag: "Monitor" }
        : { _tag: "LpHelp" }
  const next: AppModel = {
    ...model,
    sheet,
    location: { ...model.location, historySheet: kind, from: null },
  }
  return [
    next,
    [
      {
        _tag: "HistoryPush",
        hash: model.location.hash,
        sameUrl: true,
        historySheet: kind,
        from: null,
      },
    ],
  ]
}

// ---------------------------------------------------------------------------
// Sound pane loading intents

const ensureEngineCatalog = (model: AppModel, force = false): UpdateResult => {
  if (model.engineCatalog._tag === "Idle" || (force && model.engineCatalog._tag === "Failed")) {
    return [
      { ...model, engineCatalog: { _tag: "Loading" } },
      [{ _tag: "LoadEngineCatalog" }],
    ]
  }
  return noCmd(model)
}

const beginEnginePicker = (model: AppModel): UpdateResult => {
  let next: AppModel = {
    ...model,
    sound: { ...model.sound, engineMode: "engines", engineQuery: "", engineError: null },
  }
  const ensured = ensureEngineCatalog(next, true)
  next = ensured[0]
  return [next, ensured[1]]
}

const ensureSoundPresetsPane = (model: AppModel): UpdateResult => {
  if (!isCompact(model)) return noCmd(model)
  const route = routeOf(model)
  if (route._tag !== "SoundPresets") return noCmd(model)
  const deck = focusDeck(model)
  if (deck === null) return noCmd(model)
  const syn = synthOf(deck)
  if (model.sound.engineMode === "engines" || syn === null) {
    return ensureEngineCatalog(model)
  }
  const current = model.sound.presets
  const sameTarget =
    current._tag !== "Idle" && current.deckId === deck.id && current.synthName === syn.name
  if (sameTarget) {
    if (current._tag === "Loading" || current._tag === "Ready" || current._tag === "Failed") return noCmd(model)
  }
  const base = { banks: [], presets: [], bank: 0, query: "" }
  const next: AppModel = {
    ...model,
    sound: {
      ...model.sound,
      presets: {
        _tag: "Loading",
        deckId: deck.id,
        synthName: syn.name,
        banks: [...base.banks],
        presets: [...base.presets],
        bank: base.bank,
        query: base.query,
      },
    },
  }
  return [next, [{ _tag: "LoadSoundPresets", deckId: deck.id, synthName: syn.name }]]
}

const ensureResources = (model: AppModel): UpdateResult => {
  let next = model
  const cmds: CoreCmd[] = []
  const compact = isCompact(next)
  const route = routeOf(next)
  if (compact && route._tag === "SoundPresets") {
    const e = ensureSoundPresetsPane(next)
    next = e[0]
    cmds.push(...e[1])
  } else if (compact && route._tag === "SoundFx" && next.sound.fx.add._tag === "Open") {
    const e = ensureEngineCatalog(next)
    next = e[0]
    cmds.push(...e[1])
  }
  if (compact && route._tag === "MoreSnapshots" && next.snapshot._tag === "Closed") {
    next = { ...next, snapshot: { _tag: "Loading" } }
    cmds.push({ _tag: "FetchSnapshots" })
  }
  if (compact && route._tag === "MoreSetlist" && next.setlist._tag === "Closed") {
    next = { ...next, setlist: { _tag: "Loading" } }
    cmds.push({ _tag: "FetchSetlist" })
  }
  if (
    compact &&
    route._tag === "MoreDevice" &&
    !isLaunchpadName(route.name) &&
    !isMpkName(route.name) &&
    next.routes._tag === "Idle"
  ) {
    next = { ...next, routes: { _tag: "Loading" } }
    cmds.push({ _tag: "FetchRoutes" })
  }
  if (next.browserOverlay._tag === "Engines") {
    const e = ensureEngineCatalog(next)
    next = e[0]
    cmds.push(...e[1])
  }
  if (next.browserOverlay._tag === "DeviceRoute" && next.routes._tag === "Idle") {
    next = { ...next, routes: { _tag: "Loading" } }
    cmds.push({ _tag: "FetchRoutes" })
  }
  if (route._tag === "SoundPresets" || next.browserOverlay._tag === "Presets") {
    const fav = ensureFavorites(next)
    next = fav[0]
    cmds.push(...fav[1])
  }
  return [next, cmds]
}

const applyRouteChange = (
  model: AppModel,
  prevRoute: Route | null,
  options: { readonly resetResources?: boolean } = {},
): UpdateResult => {
  let next = model
  const cmds: CoreCmd[] = []
  const route = routeOf(next)
  const compact = isCompact(next)

  if (prevRoute !== null && routeTab(prevRoute) === "play" && routeTab(route) !== "play") {
    const rel = releaseAll(next)
    next = rel[0]
    cmds.push(...rel[1])
  }
  if (prevRoute?._tag === "Seq" && route._tag !== "Seq") {
    next = clearSeqTransient(next)
  }
  if (compact) {
    const st = soundTabOfRoute(route)
    if (st !== null && next.sound.tab !== st) {
      next = { ...next, sound: { ...next.sound, tab: st } }
    }
    if (route._tag === "MoreSnapshots" && prevRoute?._tag !== "MoreSnapshots") {
      next = { ...next, snapshot: { _tag: "Loading" } }
      cmds.push({ _tag: "FetchSnapshots" })
    } else if (route._tag === "MoreSnapshots" && options.resetResources === true) {
      next = { ...next, snapshot: { _tag: "Loading" } }
      cmds.push({ _tag: "FetchSnapshots" })
    }
    if (route._tag === "MoreSetlist" && prevRoute?._tag !== "MoreSetlist") {
      next = { ...next, setlist: { _tag: "Loading" } }
      cmds.push({ _tag: "FetchSetlist" })
    } else if (route._tag === "MoreSetlist" && options.resetResources === true) {
      next = { ...next, setlist: { _tag: "Loading" } }
      cmds.push({ _tag: "FetchSetlist" })
    }
    if (route._tag === "MoreDevice" && !isLaunchpadName(route.name) && !isMpkName(route.name)) {
      const same = prevRoute !== null && prevRoute._tag === "MoreDevice" && prevRoute.name === route.name
      if (!same || options.resetResources === true) {
        next = { ...next, routes: { _tag: "Loading" }, routeDrafts: [], routeDraftError: null }
        cmds.push({ _tag: "FetchRoutes" })
      }
    }
    if (route._tag === "MoreAbout" && prevRoute !== null && prevRoute._tag !== "MoreAbout") {
      next = { ...next, health: { _tag: "Loading" } }
      cmds.push({ _tag: "FetchHealth" })
    }
  }
  if (route._tag === "Seq" && prevRoute?._tag !== "Seq") {
    if (!next.seq.scenesLoaded) cmds.push({ _tag: "FetchSeqScenes" })
    if (!next.seq.timingLoaded) cmds.push({ _tag: "FetchSeqTiming" })
    cmds.push({ _tag: "FetchSeqRecord" })
    if (!next.seq.arrangement.loaded) cmds.push({ _tag: "FetchSeqArrangement" })
  }
  next = syncVncStatus(next)
  const ensured = ensureResources(next)
  next = ensured[0]
  cmds.push(...ensured[1])
  return [next, cmds]
}

// ---------------------------------------------------------------------------
// Navigation helpers

const navigateTo = (model: AppModel, target: Route, push: boolean, opts: { readonly from?: string | null } = {}): UpdateResult => {
  const prevRoute = routeOf(model)
  const prevHash = model.location.hash
  const newHash = routeHash(target)
  const from = opts.from === undefined ? prevHash : opts.from
  const next: AppModel = {
    ...model,
    location: { hash: newHash, historySheet: null, from },
  }
  const cmd: CoreCmd = push
    ? { _tag: "HistoryPush", hash: newHash, sameUrl: false, historySheet: null, from }
    : { _tag: "HistoryReplace", hash: newHash, sameUrl: false, historySheet: null, from }
  const changed = applyRouteChange(next, prevRoute)
  return [changed[0], [cmd, ...changed[1]]]
}

const goParent = (model: AppModel): UpdateResult => {
  const route = routeOf(model)
  const parent = parentRoute(route)
  const parentHash = routeHash(parent)
  if (model.location.from === parentHash) {
    return [model, [{ _tag: "HistoryBack" }]]
  }
  return navigateTo(model, parent, false)
}

const replaceSoundRoute = (model: AppModel, tab: "presets" | "params" | "fx"): UpdateResult => {
  const target = soundRoute(tab)
  const newHash = routeHash(target)
  const prevRoute = routeOf(model)
  if (model.location.hash === newHash && model.sound.tab === tab) {
    return ensureResources(model)
  }
  // setSoundTab replaces history state with {app:true} (drops from/msheet).
  const next: AppModel = {
    ...model,
    location: { hash: newHash, historySheet: null, from: null },
    sound: { ...model.sound, tab },
  }
  const cmd: CoreCmd = {
    _tag: "HistoryReplace",
    hash: newHash,
    sameUrl: false,
    historySheet: null,
    from: null,
  }
  const changed = applyRouteChange(next, prevRoute)
  return [changed[0], [cmd, ...changed[1]]]
}

const navigateFromSheet = (model: AppModel, target: Route): UpdateResult => {
  const prevRoute = routeOf(model)
  const prevHash = model.location.hash
  const newHash = routeHash(target)
  const cleared: AppModel = {
    ...model,
    sheet: { _tag: "Closed" },
    location: { hash: newHash, historySheet: null, from: prevHash },
  }
  const cmd: CoreCmd = {
    _tag: "HistoryReplace",
    hash: newHash,
    sameUrl: false,
    historySheet: null,
    from: prevHash,
  }
  const changed = applyRouteChange(cleared, prevRoute)
  return [changed[0], [cmd, ...changed[1]]]
}

// ---------------------------------------------------------------------------
// Server state application

/** Numeric values within this tolerance count as the server confirming a local edit. */
const OVERRIDE_EPSILON = 1e-6

/** Newer mismatching polls tolerated before a pending local value yields to the server. */
const MAX_MISMATCH_POLLS = 2

const numConfirmed = (server: number, local: number): boolean =>
  Math.abs(server - local) <= OVERRIDE_EPSILON

/** The box's active chain when it names a real, non-main chain; otherwise null. */
const activeChainIdOf = (z: ZynthianState): number | null => {
  const id = z.activeChainId
  if (id === null || id === 0) return null
  return z.chains.some((c) => c.id === id) ? id : null
}

/**
 * Focus after a state snapshot: follow the box's active chain on the first
 * snapshot and whenever it changes (hardware focus knob, another client),
 * keep a valid local focus while it is unchanged, and fall back to the first
 * deck otherwise.
 */
const resolvedFocusId = (model: AppModel, z: ZynthianState): number | null => {
  const oldFocus = model.focusDeckId
  const active = activeChainIdOf(z)
  if (active !== null && active !== activeChainIdOf(model.z)) return active
  const focusValid = oldFocus !== null && oldFocus !== 0 && z.chains.some((c) => c.id === oldFocus)
  if (focusValid) return oldFocus
  if (active !== null) return active
  return normalizedFocusId(z.chains, oldFocus)
}

const reconcilePendingParam = (
  model: AppModel,
  pending: ParamOverride | null,
): { readonly model: AppModel; readonly pending: ParamOverride | null } => {
  if (pending === null) return { model, pending: null }
  const found = controllerChain(model, pending.procId, pending.symbol)
  // Controller or its chain is gone: nothing left to hold.
  if (found === null || found.chainId !== pending.chainId) return { model, pending: null }
  // The server reports the value we sent: the mutation landed.
  if (numConfirmed(found.ctrl.value, pending.value)) return { model, pending: null }
  const reapply: AppModel = withControllerValue(model, pending.procId, pending.symbol, pending.value)
  // A snapshot from before (or at) the mutation cannot overwrite the local
  // value, so a pre-mutation poll cannot snap a knob back.
  if (model.z.ts <= pending.baseTs) return { model: reapply, pending }
  // A newer snapshot disagrees: hold for at most MAX_MISMATCH_POLLS polls in
  // case the command is still in flight, then accept the server value.
  const mismatchPolls = pending.mismatchPolls + 1
  if (mismatchPolls < MAX_MISMATCH_POLLS) {
    return { model: reapply, pending: { ...pending, mismatchPolls } }
  }
  return { model, pending: null }
}

type MixerField = "level" | "balance" | "mute" | "solo"

const MIXER_FIELDS: ReadonlyArray<MixerField> = ["level", "balance", "mute", "solo"]

const mixerFieldConfirmed = (
  mixer: MixerData,
  field: MixerField,
  pending: MixerOverride,
): boolean => {
  switch (field) {
    case "level":
      return pending.level === null || numConfirmed(mixer.level, pending.level)
    case "balance":
      return pending.balance === null || numConfirmed(mixer.balance, pending.balance)
    case "mute":
      return pending.mute === null || mixer.mute === pending.mute
    case "solo":
      return pending.solo === null || mixer.solo === pending.solo
  }
}

const mixerPatch = (
  pending: MixerOverride,
): Partial<{ level: number; balance: number; mute: boolean; solo: boolean }> => {
  const patch: { level?: number; balance?: number; mute?: boolean; solo?: boolean } = {}
  if (pending.level !== null) patch.level = pending.level
  if (pending.balance !== null) patch.balance = pending.balance
  if (pending.mute !== null) patch.mute = pending.mute
  if (pending.solo !== null) patch.solo = pending.solo
  return patch
}

const reconcilePendingMixer = (
  model: AppModel,
  pending: MixerOverride | null,
): { readonly model: AppModel; readonly pending: MixerOverride | null } => {
  if (pending === null) return { model, pending: null }
  const deck = model.z.chains.find((c) => c.id === pending.chainId)
  // Deck gone: nothing left to hold.
  if (deck === undefined) return { model, pending: null }
  // Every held field matches the server: the mixer writes landed.
  if (MIXER_FIELDS.every((field) => mixerFieldConfirmed(deck.mixer, field, pending))) {
    return { model, pending: null }
  }
  const reapply: AppModel = withDeckMixer(model, pending.chainId, mixerPatch(pending))
  // A snapshot from before (or at) the mutation cannot overwrite the local
  // faders, so a pre-mutation poll cannot snap them back.
  if (model.z.ts <= pending.baseTs) return { model: reapply, pending }
  const mismatchPolls = pending.mismatchPolls + 1
  if (mismatchPolls < MAX_MISMATCH_POLLS) {
    return { model: reapply, pending: { ...pending, mismatchPolls } }
  }
  return { model, pending: null }
}

/** Record a local controller edit that a debounced `SetParam` still has to confirm. */
const withPendingParam = (
  model: AppModel,
  chainId: number,
  procId: number,
  symbol: string,
  value: number,
): AppModel => ({
  ...model,
  pendingParam: { chainId, procId, symbol, value, baseTs: model.z.ts, mismatchPolls: 0 },
})

/** Record local mixer edits that a debounced `MixerSet` still has to confirm. */
const withPendingMixer = (
  model: AppModel,
  chainId: number,
  patch: Partial<{ level: number; balance: number; mute: boolean; solo: boolean }>,
): AppModel => {
  if (!model.z.chains.some((c) => c.id === chainId)) return model
  const existing =
    model.pendingMixer !== null && model.pendingMixer.chainId === chainId ? model.pendingMixer : null
  return {
    ...model,
    pendingMixer: {
      chainId,
      level: patch.level ?? existing?.level ?? null,
      balance: patch.balance ?? existing?.balance ?? null,
      mute: patch.mute ?? existing?.mute ?? null,
      solo: patch.solo ?? existing?.solo ?? null,
      baseTs: model.z.ts,
      mismatchPolls: 0,
    },
  }
}

const applyApiState = (
  model: AppModel,
  z: ZynthianState,
  bridgeDevices?: AppModel["bridgeDevices"],
): { readonly model: AppModel; readonly focusChanged: boolean } => {
  // Stale snapshot guard: an out-of-order poll from before the newest applied
  // snapshot must not overwrite local state or move focus.  `ts === 0` means
  // "unknown" (legacy payloads and fixtures) and is always accepted.
  if (z.ts > 0 && model.z.ts > 0 && z.ts < model.z.ts) {
    return { model, focusChanged: false }
  }
  const oldFocus = model.focusDeckId
  const focusId = resolvedFocusId(model, z)
  const focusChanged = focusId !== oldFocus
  let next: AppModel = {
    ...model,
    z,
    focusDeckId: focusId,
    ...(bridgeDevices === undefined ? {} : { bridgeDevices: [...bridgeDevices] }),
  }
  if (focusChanged) {
    next = {
      ...next,
      selectedProcId: null,
      sound: resetSoundForFocus(next.sound),
    }
  }
  // Keep optimistic local values the server has not confirmed yet so a
  // pre-mutation poll cannot visually snap a knob or fader back.
  const param = reconcilePendingParam(next, next.pendingParam)
  next = { ...param.model, pendingParam: param.pending }
  const mixer = reconcilePendingMixer(next, next.pendingMixer)
  next = { ...mixer.model, pendingMixer: mixer.pending }
  return { model: next, focusChanged }
}

const applyLp = (model: AppModel, lp: LpState): AppModel => ({ ...model, lp })

const saveArrangementUpdate = (model: AppModel, next: SeqArrangementState): UpdateResult => {
  const requested = seqArrangementSaveRequested(next)
  return [
    { ...model, seq: { ...model.seq, arrangement: requested } },
    [{ _tag: "SeqArrangementSave", items: requested.items, loop: requested.loop }],
  ]
}

// ---------------------------------------------------------------------------
// Core update

export const update = (model: AppModel, msg: AppMessage): UpdateResult => {
  switch (msg._tag) {
    // ---- initialization / external events ---------------------------------
    case "Bootstrapped": {
      let next: AppModel = { ...model, seqScene: 0, seqSceneDialog: { _tag: "None" } }
      if (msg.state !== null) {
        const applied = applyApiState(next, msg.state.zynthian, msg.state.devices)
        next = applied.model
      } else {
        next = withStatus(next, "box unreachable", "err")
      }
      if (msg.stateError !== null) next = withStatus(next, "box unreachable", "err")
      if (msg.lp !== null) next = applyLp(next, msg.lp)
      if (msg.seq !== null) next = { ...next, seq: applySeqState(next.seq, msg.seq, decksOf(next)) }
      else if (msg.seqError !== null) next = { ...next, seq: { ...next.seq, error: msg.seqError } }
      if (msg.seqScenes !== null) next = { ...next, seq: applySeqScenes(next.seq, msg.seqScenes.scenes) }
      else if (msg.seqScenesError !== null) {
        next = { ...next, seq: { ...next.seq, sceneError: msg.seqScenesError } }
      }
      if (msg.seqTiming !== null) next = { ...next, seq: applySeqTiming(next.seq, msg.seqTiming) }
      else if (msg.seqTimingError !== null) {
        next = { ...next, seq: { ...next.seq, sceneError: msg.seqTimingError } }
      }
      if (msg.health !== null) next = { ...next, health: { _tag: "Ready", report: msg.health } }
      else if (msg.healthError !== null) {
        next = { ...next, health: { _tag: "Failed", message: msg.healthError } }
      }
      next = { ...next, audioOutputs: msg.audioOutputs }
      const cmds: CoreCmd[] = [{ _tag: "ControlFollow", on: next.followFocus, zmip: null }]
      const routed = applyRouteChange(next, null)
      next = routed[0]
      cmds.push(...routed[1])
      const ensured = ensureResources(next)
      next = ensured[0]
      cmds.push(...ensured[1])
      return [next, cmds]
    }

    case "StatePolled": {
      const applied = applyApiState(model, msg.state.zynthian, msg.state.devices)
      let next = applied.model
      // Clear a prior unreachable status when the box answers again.
      if (next.status.tone === "err" && next.status.text === "box unreachable") {
        next = withStatus(next, next.midiConnected ? "ready" : "connecting…", next.midiConnected ? "ok" : "neutral")
      }
      // The box answered, so we are reachable again: clear the offline banner.
      if (!next.online) next = { ...next, online: true }
      const ensured = ensureResources(next)
      return ensured
    }

    case "StatePollFailed": {
      // The box is unreachable even when the browser still reports
      // `navigator.onLine === true` (cached PWA shell served offline), so mark
      // the model offline to surface `#offline-banner`.
      return noCmd({ ...withStatus(model, "box unreachable", "err"), online: false })
    }

    case "OnlineChanged": {
      if (msg.online === model.online) return noCmd(model)
      const next: AppModel = { ...model, online: msg.online }
      // Back online: refresh the box state that went stale while offline.
      if (!msg.online) return noCmd(next)
      return [next, [{ _tag: "RefreshAll", reason: "restore" }]]
    }

    case "LpPolled": {
      return noCmd(applyLp(model, msg.lp))
    }

    case "LpRefreshFailed": {
      return noCmd(model)
    }

    case "LpActionCompleted": {
      const next = applyLp(model, msg.state)
      return [next, [{ _tag: "RefreshAll", reason: "lp" }]]
    }

    case "LpActionFailed": {
      return noCmd(model)
    }

    case "MpkPolled": {
      // A poll rendered before the newest action reply carries an older view
      // revision: ignore it so a stale snapshot cannot undo an action.
      if (msg.mpk.rev > 0 && model.mpk.rev > 0 && msg.mpk.rev < model.mpk.rev) return noCmd(model)
      return noCmd({ ...model, mpk: msg.mpk })
    }

    case "MpkRefreshFailed": {
      return noCmd(model)
    }

    case "MpkActionCompleted": {
      // Ignore a stale action reply (an older view revision than the model has).
      if (msg.mpk.rev > 0 && model.mpk.rev > 0 && msg.mpk.rev < model.mpk.rev) return noCmd(model)
      const next: AppModel = { ...model, mpk: msg.mpk, mpkError: null }
      return [next, [{ _tag: "RefreshAll", reason: "mpk" }]]
    }

    case "MpkActionFailed": {
      return noCmd({ ...model, mpkError: msg.message })
    }

    case "ClickedMpkPresetStep": {
      const step = clamp(Math.round(msg.step), -16, 16)
      if (step === 0) return noCmd(model)
      return [model, [{ _tag: "MpkAction", action: { _tag: "Preset", step } }]]
    }

    case "ClickedMpkFocusStep": {
      const step = clamp(Math.round(msg.step), -16, 16)
      if (step === 0) return noCmd(model)
      return [model, [{ _tag: "MpkAction", action: { _tag: "Focus", step } }]]
    }

    case "SelectedMpkKeysChan": {
      if (!validMpkChan(msg.chan)) return noCmd(model)
      return [model, [{ _tag: "MpkAction", action: { _tag: "Set", keysChan: msg.chan } }]]
    }

    case "SelectedMpkPadsChan": {
      if (!validMpkChan(msg.chan)) return noCmd(model)
      return [model, [{ _tag: "MpkAction", action: { _tag: "Set", padsChan: msg.chan } }]]
    }

    case "SelectedMpkKnobAction": {
      if (!Number.isInteger(msg.index) || msg.index < 0 || msg.index >= MPK_KNOB_COUNT) {
        return noCmd(model)
      }
      if (!(MPK_KNOB_ACTIONS as ReadonlyArray<string>).includes(msg.action)) return noCmd(model)
      const current = model.mpk.knobActions
      const knobActions: MpkKnobAction[] = Array.from({ length: MPK_KNOB_COUNT }, (_, i) => {
        if (i === msg.index) return msg.action
        return current[i] ?? MPK_DEFAULT_KNOB_ACTIONS[i] ?? "none"
      })
      return [model, [{ _tag: "MpkAction", action: { _tag: "Set", knobActions } }]]
    }

    case "SeqStatePolled": {
      return noCmd({ ...model, seq: seqPollState(model.seq, msg.state, decksOf(model), model.seqScene) })
    }

    case "SeqPlayheadPolled": {
      if (msg.phrase !== model.seqScene) return noCmd(model)
      return noCmd({
        ...model,
        seq: seqPollPlayhead(model.seq, msg.playhead, msg.atMs ?? 0, msg.rttMs ?? 0),
      })
    }

    case "SeqPollFailed": {
      // Scene mutations/loads change the polled scene; a failure that belongs to
      // a stale scene or arrives mid-mutation must not surface as an error.
      if (model.seq.scenesBusy) return noCmd(model)
      if (msg.phrase !== undefined && msg.phrase !== model.seqScene) return noCmd(model)
      return noCmd({ ...model, seq: seqPollFailed(model.seq, msg.message) })
    }

    case "MidiConnectionChanged": {
      const next: AppModel = { ...model, midiConnected: msg.connected }
      return noCmd(
        msg.connected ? withStatus(next, "ready", "ok") : withStatus(next, "midi lost — reconnecting", "err"),
      )
    }

    case "MidiTapReceived": {
      const bytes = msg.bytes
      if (bytes.length < 2) return noCmd(model)
      const status = (bytes[0] ?? 0) & 0xf0
      if (status !== 0x90 && status !== 0x80 && status !== 0xb0) return noCmd(model)
      const num = (bytes[1] ?? 0) & 0x7f
      const val = (bytes[2] ?? 0) & 0x7f
      const on = status === 0xb0 ? val >= 64 : status === 0x90 && val > 0
      const hw = model.keyboard.activeHw
      if (on) {
        if (hw.includes(num)) return noCmd(model)
        return noCmd({ ...model, keyboard: { ...model.keyboard, activeHw: [...hw, num] } })
      }
      if (!hw.includes(num)) return noCmd(model)
      return noCmd({
        ...model,
        keyboard: { ...model.keyboard, activeHw: hw.filter((n) => n !== num) },
      })
    }

    case "MonitorStateChanged": {
      return noCmd({ ...model, monitorState: msg.state })
    }

    case "PlatformHistoryChanged": {
      // Routes are history-driven on desktop too (#/seq workspace), so apply
      // popstate/hashchange everywhere; compact-only sheet logic below is inert
      // when no sheet is open.
      const snap = msg.snapshot
      const prevRoute = routeOf(model)
      const prevSheet = sheetKindOf(model.sheet)
      const next: AppModel = {
        ...model,
        location: { hash: snap.hash, historySheet: snap.historySheet, from: snap.from },
      }
      if (prevSheet !== null && snap.historySheet !== prevSheet) {
        // Browser back closed the sheet (old popstate handler returned here).
        return noCmd({ ...next, sheet: { _tag: "Closed" } })
      }
      const prevHash = model.location.hash
      if (snap.hash === prevHash && prevSheet === null) {
        // Popstate from a same-route history entry (e.g. sheet back): just sync location.
        return noCmd(syncVncStatus(next))
      }
      return applyRouteChange(next, prevRoute)
    }

    case "WindowResized": {
      const wasCompact = isCompact(model)
      const nextBase: AppModel = { ...model, viewport: { width: msg.width, height: msg.height } }
      const nowCompact = isCompact(nextBase)
      if (wasCompact === nowCompact) return noCmd(syncVncStatus(nextBase))
      if (nowCompact) {
        // entering compact: close desktop overlays and continue on the route in the URL
        const hash = routeHash(routeOfHash(model.location.hash || "#/play"))
        let next: AppModel = {
          ...nextBase,
          location: { hash, historySheet: null, from: null },
          browserOverlay: { _tag: "Closed" },
          mixerOpen: false,
          desktopVncOpen: false,
          snapshot: { _tag: "Closed" },
          setlist: { _tag: "Closed" },
          setlistOpen: false,
          sheet: { _tag: "Closed" },
        }
        next = syncVncStatus(next)
        const routed = applyRouteChange(next, null)
        next = routed[0]
        const cmds: CoreCmd[] = [
          { _tag: "HistoryReplace", hash, sameUrl: false, historySheet: null, from: null },
          ...routed[1],
        ]
        return [next, cmds]
      }
      // leaving compact: close sheet/vnc; drop snapshot/setlist overlay state so
      // desktop does not unexpectedly show a modal
      let next: AppModel = {
        ...nextBase,
        sheet: { _tag: "Closed" },
        location: { ...nextBase.location, historySheet: null },
        snapshot: nextBase.snapshot._tag === "Closed" ? nextBase.snapshot : { _tag: "Closed" },
        setlist: nextBase.setlist._tag === "Closed" ? nextBase.setlist : { _tag: "Closed" },
        setlistOpen: false,
      }
      next = syncVncStatus(next)
      return noCmd(next)
    }

    case "FullscreenChanged": {
      return noCmd({ ...model, fullscreen: msg.active })
    }

    case "FullscreenFailed": {
      return noCmd(withStatus(model, msg.message, "err"))
    }

    case "AudioOutputsLoaded": {
      return noCmd({ ...model, audioOutputs: msg.outputs })
    }

    case "AudioDevicesChanged": {
      return [model, [{ _tag: "LoadAudioOutputs" }]]
    }

    case "VncStatusChanged": {
      return noCmd({ ...model, vnc: msg.status })
    }

    // ---- navigation / compact shell ----------------------------------------
    case "ClickedNavTab": {
      const target = navTabRoute(msg.tab, model.sound.tab)
      const current = routeOf(model)
      if (routeHash(current) === routeHash(target)) return noCmd(model)
      return navigateTo(model, target, true)
    }

    case "ClickedSoundSubTab": {
      const tab = msg.tab
      let next = model
      if (tab === "presets" && next.sound.engineMode !== "engines") {
        next = { ...next, sound: { ...next.sound, engineMode: "presets" } }
      }
      if (!isCompact(next)) {
        return noCmd({ ...next, sound: { ...next.sound, tab } })
      }
      const route = routeOf(next)
      if (routeTab(route) === "sound") {
        const res = replaceSoundRoute(next, tab)
        return res
      }
      return noCmd({ ...next, sound: { ...next.sound, tab } })
    }

    case "ClickedMoreItem": {
      return navigateTo(model, morePageRoute(msg.page), true)
    }

    case "ClickedMoreDevice": {
      return navigateTo(model, { _tag: "MoreDevice", name: msg.name }, true)
    }

    case "ClickedMoreBack":
    case "ClickedVncClose": {
      return goParent(model)
    }

    case "ClickedDesktopScreenButton": {
      const open = !model.desktopVncOpen
      const next: AppModel = {
        ...model,
        desktopVncOpen: open,
        vnc: open ? { _tag: "Connecting" } : { _tag: "Closed" },
      }
      return noCmd(next)
    }

    case "ClickedDeckPill": {
      return openSheet(model, "decks")
    }

    case "ClickedMonitorPill": {
      return openSheet(model, "monitor")
    }

    case "ClickedLpHelp": {
      if (isCompact(model)) return openSheet(model, "lphelp")
      return noCmd({ ...model, browserOverlay: { _tag: "LpHelp" } })
    }

    case "ClickedSheetClose":
    case "ClickedSheetScrim":
    case "ShortcutCloseSheet": {
      return closeSheet(model)
    }

    case "ClickedMonitorToggle": {
      const intent = monitorToggleIntent(model.monitorState)
      if (intent === "start") {
        return [
          { ...model, monitorState: { _tag: "Starting" } },
          [{ _tag: "MonitorStart", mode: model.monitorMode, sinkId: model.monitorSink }],
        ]
      }
      return [model, [{ _tag: "MonitorStop" }]]
    }

    case "SelectedMonitorMode": {
      const next: AppModel = { ...model, monitorMode: msg.mode }
      return [
        next,
        [
          { _tag: "MonitorSetMode", mode: msg.mode },
          makePref("monitorMode", msg.mode),
        ],
      ]
    }

    case "SelectedMonitorSink": {
      const next: AppModel = { ...model, monitorSink: msg.sinkId }
      return [
        next,
        [
          { _tag: "MonitorSetSink", sinkId: msg.sinkId },
          makePref("monitorSink", msg.sinkId),
        ],
      ]
    }

    case "ClickedMixerButton": {
      return noCmd({ ...model, mixerOpen: !model.mixerOpen })
    }

    case "ClickedCloseMixer": {
      return noCmd({ ...model, mixerOpen: false })
    }

    case "ClickedSnapshotsButton": {
      if (model.snapshot._tag === "Closed") {
        return [{ ...model, snapshot: { _tag: "Loading" } }, [{ _tag: "FetchSnapshots" }]]
      }
      return noCmd({ ...model, snapshot: { _tag: "Closed" } })
    }

    case "ClickedFollowButton": {
      const on = !model.followFocus
      return [
        { ...model, followFocus: on },
        [
          { _tag: "ControlFollow", on, zmip: null },
          makePref("followFocus", on ? "1" : "0"),
        ],
      ]
    }

    case "ClickedPanicButton":
    case "ShortcutPanic": {
      return panicAll(model)
    }

    case "ShortcutToggleSeqPlay": {
      return toggleSeqPlay(model)
    }

    case "ClickedHealthButton": {
      if (model.healthOpen) return noCmd({ ...model, healthOpen: false })
      return [
        { ...model, healthOpen: true, health: { _tag: "Loading" } },
        [{ _tag: "FetchHealth" }],
      ]
    }

    case "ClickedCloseHealth": {
      return model.healthOpen ? noCmd({ ...model, healthOpen: false }) : noCmd(model)
    }

    case "ClickedRetryHealth": {
      return [{ ...model, health: { _tag: "Loading" } }, [{ _tag: "FetchHealth" }]]
    }

    case "HealthFetched": {
      if (model.health._tag !== "Loading") return noCmd(model)
      return noCmd({ ...model, health: { _tag: "Ready", report: msg.report } })
    }

    case "HealthFetchFailed": {
      if (model.health._tag !== "Loading") return noCmd(model)
      return noCmd({ ...model, health: { _tag: "Failed", message: msg.message } })
    }

    // ---- backup & restore --------------------------------------------------
    case "SelectedBackupFile": {
      if (msg.name === null) return noCmd(model)
      return noCmd({
        ...model,
        backup: { ...EMPTY_BACKUP, fileName: msg.name, fileSize: msg.size },
      })
    }

    case "ClickedBackupRestore": {
      const busy = model.backup.phase === "reading" || model.backup.phase === "restoring"
      if (busy) return noCmd(model)
      if (model.backup.fileName === null) {
        return noCmd({
          ...model,
          backup: {
            ...model.backup,
            phase: "error",
            summary: null,
            message: "choose a backup file first",
            restored: [],
            restartRequired: [],
          },
        })
      }
      return [
        {
          ...model,
          backup: {
            ...model.backup,
            phase: "reading",
            summary: null,
            message: null,
            restored: [],
            restartRequired: [],
          },
        },
        [{ _tag: "InspectBackupFile" }],
      ]
    }

    case "BackupFileInspected": {
      if (model.backup.phase !== "reading") return noCmd(model)
      return noCmd({
        ...model,
        backup: { ...model.backup, phase: "confirming", summary: msg.summary, message: null },
      })
    }

    case "BackupFileRejected": {
      return noCmd({
        ...model,
        backup: {
          ...model.backup,
          phase: "error",
          summary: null,
          message: msg.message,
          restored: [],
          restartRequired: [],
        },
      })
    }

    case "ClickedBackupConfirm": {
      if (model.backup.phase !== "confirming") return noCmd(model)
      return [
        { ...model, backup: { ...model.backup, phase: "restoring", message: null } },
        [{ _tag: "RestoreBackup" }],
      ]
    }

    case "ClickedBackupCancel": {
      if (model.backup.phase !== "confirming" && model.backup.phase !== "error") return noCmd(model)
      return noCmd({ ...model, backup: { ...model.backup, phase: "idle", summary: null, message: null } })
    }

    case "BackupRestored": {
      return [
        {
          ...model,
          backup: {
            ...model.backup,
            phase: "done",
            summary: null,
            message: null,
            restored: [...msg.restored],
            restartRequired: [...msg.restartRequired],
          },
        },
        // Restored files can change routes, scenes and snapshots: refresh them.
        [{ _tag: "RefreshAll", reason: "restore" }, { _tag: "FetchRoutes" }],
      ]
    }

    case "BackupRestoreFailed": {
      return noCmd({
        ...model,
        backup: {
          ...model.backup,
          phase: "error",
          summary: null,
          message: msg.message,
          restored: [],
          restartRequired: [],
        },
      })
    }

    case "ClickedFullscreenButton": {
      return [model, [{ _tag: "ToggleFullscreen" }]]
    }

    case "ClickedCloseBrowserOverlay": {
      return noCmd({ ...model, browserOverlay: { _tag: "Closed" } })
    }

    // ---- surface / pads / canvas pointers ---------------------------------
    case "ClickedSurface": {
      if (model.surface === msg.surface) return noCmd(model)
      const [relModel, relCmds] = releaseAll(model)
      let next: AppModel = {
        ...relModel,
        surface: msg.surface,
      }
      const cmds: CoreCmd[] = [...relCmds, makePref("surface", msg.surface)]
      if (msg.surface === "pads") cmds.push({ _tag: "FetchLp" })
      return [next, cmds]
    }

    case "ClickedOctaveShift":
    case "ShortcutOctaveShift": {
      const [relModel, relCmds] = releaseAll(model)
      const octave = clamp(relModel.octave + msg.delta, 12, 96)
      const next: AppModel = { ...relModel, octave }
      return [next, [...relCmds, makePref("octave", String(octave))]]
    }

    case "SelectedPadMode": {
      let next = model
      const cmds: CoreCmd[] = []
      if (next.surface !== "pads") {
        const surfaceRes = update(next, AppMessage.ClickedSurface({ surface: "pads" }))
        next = surfaceRes[0]
        cmds.push(...surfaceRes[1])
      }
      cmds.push({ _tag: "LpAction", action: makeLpSet({ padMode: msg.padMode }) })
      return [next, cmds]
    }

    case "SelectedPadMixFn": {
      return [model, [{ _tag: "LpAction", action: makeLpSet({ mixFn: msg.mixFn }) }]]
    }

    case "SelectedPadRoot": {
      return [model, [{ _tag: "LpAction", action: makeLpSet({ root: msg.root }) }]]
    }

    case "SelectedPadScale": {
      return [model, [{ _tag: "LpAction", action: makeLpSet({ scale: msg.scale }) }]]
    }

    case "ClickedPadNav": {
      return [model, [{ _tag: "LpAction", action: { _tag: "Top", t: clamp(Math.round(msg.top), 0, 7) } }]]
    }

    case "RequestedLpAction": {
      return [model, [{ _tag: "LpAction", action: msg.action }]]
    }

    case "ShortcutTogglePadMode": {
      if (model.surface !== "pads") return noCmd(model)
      const padMode: PadMode = model.lp.padMode === "roll" ? "notes" : "roll"
      return [model, [{ _tag: "LpAction", action: makeLpSet({ padMode }) }]]
    }

    case "CanvasResized": {
      const size = effectiveCanvasSize(msg.width, msg.height)
      if (size.width === model.canvas.width && size.height === model.canvas.height) return noCmd(model)
      return noCmd({ ...model, canvas: size })
    }

    case "CanvasPointerDown": {
      const hit = hitSurface(model.surface, model.octave, model.canvas, msg.x, msg.y)
      if (hit._tag === "None") return noCmd(model)
      if (hit._tag === "Top") {
        return [model, [{ _tag: "LpAction", action: { _tag: "Top", t: hit.t } }]]
      }
      if (hit._tag === "Right") {
        return [model, [{ _tag: "LpAction", action: { _tag: "Right", q: hit.q } }]]
      }
      if (hit._tag === "Pad") {
        const pointers = [
          ...model.keyboard.pointers.filter((p) => p.pointerId !== msg.pointerId),
          { pointerId: msg.pointerId, target: { _tag: "Pad" as const, index: hit.index } },
        ]
        return [
          { ...model, keyboard: { ...model.keyboard, pointers } },
          [{ _tag: "LpAction", action: { _tag: "Pad", i: hit.index, on: true, vel: 100 } }],
        ]
      }
      // Key
      const pointers = [
        ...model.keyboard.pointers.filter((p) => p.pointerId !== msg.pointerId),
        { pointerId: msg.pointerId, target: { _tag: "Key" as const, note: hit.note, velocity: hit.velocity } },
      ]
      let next: AppModel = { ...model, keyboard: { ...model.keyboard, pointers } }
      const cmds: CoreCmd[] = []
      const noted = addUiNote(next, hit.note, hit.velocity, msg.atMs)
      next = noted[0]
      cmds.push(...noted[1])
      return [next, cmds]
    }

    case "CanvasPointerMove": {
      if (model.surface !== "keys") return noCmd(model)
      const pointer = model.keyboard.pointers.find((p) => p.pointerId === msg.pointerId)
      if (pointer === undefined || pointer.target._tag !== "Key") return noCmd(model)
      const hit = hitSurface(model.surface, model.octave, model.canvas, msg.x, msg.y)
      if (hit._tag === "Key" && hit.note === pointer.target.note) return noCmd(model)
      // release previous
      const rel = removeUiNote(model, pointer.target.note, msg.atMs)
      let next = rel[0]
      const cmds: CoreCmd[] = [...rel[1]]
      if (hit._tag === "Key") {
        const pointers = next.keyboard.pointers.map((p) =>
          p.pointerId === msg.pointerId
            ? { pointerId: p.pointerId, target: { _tag: "Key" as const, note: hit.note, velocity: hit.velocity } }
            : p,
        )
        next = { ...next, keyboard: { ...next.keyboard, pointers } }
        const noted = addUiNote(next, hit.note, hit.velocity, msg.atMs)
        next = noted[0]
        cmds.push(...noted[1])
      } else {
        next = {
          ...next,
          keyboard: {
            ...next.keyboard,
            pointers: next.keyboard.pointers.filter((p) => p.pointerId !== msg.pointerId),
          },
        }
      }
      return [next, cmds]
    }

    case "CanvasPointerUp":
    case "CanvasPointerCancel": {
      const pointer = model.keyboard.pointers.find((p) => p.pointerId === msg.pointerId)
      if (pointer === undefined) return noCmd(model)
      const pointers = model.keyboard.pointers.filter((p) => p.pointerId !== msg.pointerId)
      let next: AppModel = { ...model, keyboard: { ...model.keyboard, pointers } }
      const cmds: CoreCmd[] = []
      if (pointer.target._tag === "Pad") {
        cmds.push({ _tag: "LpAction", action: { _tag: "Pad", i: pointer.target.index, on: false, vel: 0 } })
      } else {
        const rel = removeUiNote(next, pointer.target.note, msg.atMs)
        next = rel[0]
        cmds.push(...rel[1])
      }
      return [next, cmds]
    }

    case "ShortcutKeyDown": {
      const key = msg.key.toLowerCase()
      if (model.keyboard.heldKeys.includes(key)) return noCmd(model)
      const next: AppModel = {
        ...model,
        keyboard: { ...model.keyboard, heldKeys: [...model.keyboard.heldKeys, key] },
      }
      const note = next.octave + msg.semitone
      if (note > keyboardEnd(next.octave)) return noCmd(next)
      return addUiNote(next, note, 100, msg.atMs)
    }

    case "ShortcutKeyUp": {
      const key = msg.key.toLowerCase()
      if (!model.keyboard.heldKeys.includes(key)) return noCmd(model)
      const cleared: AppModel = {
        ...model,
        keyboard: { ...model.keyboard, heldKeys: model.keyboard.heldKeys.filter((k) => k !== key) },
      }
      const semitone = SETTINGS_KEY.semitoneMap[key]
      if (semitone === undefined) return noCmd(cleared)
      return removeUiNote(cleared, cleared.octave + semitone, msg.atMs)
    }

    case "WindowBlurred": {
      const [relModel, relCmds] = releaseAll(model)
      const next =
        relModel.seq.rollDrag === null
          ? relModel
          : { ...relModel, seq: seqRollDragCancel(relModel.seq, decksOf(relModel)) }
      return [next, relCmds]
    }

    // ---- decks / rack ------------------------------------------------------
    case "ClickedDeckCard": {
      const [relModel, relCmds] = releaseAll(model)
      const deck = decksOf(relModel).find((d) => d.id === msg.deckId)
      if (deck === undefined) return [relModel, relCmds]
      const next: AppModel = {
        ...relModel,
        focusDeckId: deck.id,
        selectedProcId: null,
        sound: resetSoundForFocus(relModel.sound),
      }
      const cmds: CoreCmd[] = [
        ...relCmds,
        makePref("focusDeck", String(deck.id)),
        { _tag: "ControlFocus", deckId: deck.id },
      ]
      const ensured = ensureResources(next)
      return [ensured[0], [...cmds, ...ensured[1]]]
    }

    case "ClickedDeckCardFx": {
      const [relModel, relCmds] = releaseAll(model)
      const deck = decksOf(relModel).find((d) => d.id === msg.deckId)
      if (deck === undefined) return [relModel, relCmds]
      const proc = fxOf(deck).find((p) => p.id === msg.procId) ?? synthOf(deck)
      const next: AppModel = {
        ...relModel,
        focusDeckId: deck.id,
        selectedProcId: proc?.id ?? null,
        sound: resetSoundForFocus(relModel.sound),
      }
      const cmds: CoreCmd[] = [
        ...relCmds,
        makePref("focusDeck", String(deck.id)),
        { _tag: "ControlFocus", deckId: deck.id },
      ]
      const ensured = ensureResources(next)
      return [ensured[0], [...cmds, ...ensured[1]]]
    }

    case "ClickedDeckCardFxAdd": {
      const [relModel, relCmds] = releaseAll(model)
      const deck = decksOf(relModel).find((d) => d.id === msg.deckId)
      if (deck === undefined || synthOf(deck) === null) return [relModel, relCmds]
      const cleared = resetSoundForFocus(relModel.sound)
      const next: AppModel = {
        ...relModel,
        focusDeckId: deck.id,
        selectedProcId: null,
        sound: {
          ...cleared,
          fx: { ...cleared.fx, add: { _tag: "Open", query: "" }, error: null },
        },
      }
      const ensured = ensureEngineCatalog(next)
      return [
        ensured[0],
        [
          ...relCmds,
          makePref("focusDeck", String(deck.id)),
          { _tag: "ControlFocus", deckId: deck.id },
          ...ensured[1],
        ],
      ]
    }

    case "ClickedDeckSheetRow": {
      const [relModel, relCmds] = releaseAll(model)
      const deck = decksOf(relModel).find((d) => d.id === msg.deckId)
      if (deck === undefined) return [relModel, relCmds]
      const closed = dismissSheet(relModel)
      const next: AppModel = {
        ...closed[0],
        focusDeckId: deck.id,
        selectedProcId: null,
        sound: resetSoundForFocus(closed[0].sound),
      }
      const cmds: CoreCmd[] = [
        ...relCmds,
        ...closed[1],
        makePref("focusDeck", String(deck.id)),
        { _tag: "ControlFocus", deckId: deck.id },
      ]
      const ensured = ensureResources(next)
      return [ensured[0], [...cmds, ...ensured[1]]]
    }

    case "ClickedDeckSheetPresets": {
      const deck = decksOf(model).find((d) => d.id === msg.deckId)
      if (deck === undefined) return noCmd(model)
      const [relModel, relCmds] = releaseAll(model)
      let next: AppModel = {
        ...relModel,
        focusDeckId: deck.id,
        selectedProcId: null,
        sound: resetSoundForFocus(relModel.sound),
      }
      const nav = navigateFromSheet(next, { _tag: "SoundPresets" })
      next = nav[0]
      const cmds: CoreCmd[] = [
        ...relCmds,
        makePref("focusDeck", String(deck.id)),
        { _tag: "ControlFocus", deckId: deck.id },
        ...nav[1],
      ]
      return [next, cmds]
    }

    case "ClickedDeckSheetInstrument": {
      const deck = decksOf(model).find((d) => d.id === msg.deckId)
      if (deck === undefined) return noCmd(model)
      const [relModel, relCmds] = releaseAll(model)
      const next: AppModel = {
        ...relModel,
        focusDeckId: deck.id,
        selectedProcId: null,
        sound: {
          ...resetSoundForFocus(relModel.sound),
          engineMode: "engines",
          engineQuery: "",
          engineError: null,
        },
      }
      const nav = navigateFromSheet(next, { _tag: "SoundPresets" })
      const cmds: CoreCmd[] = [
        ...relCmds,
        makePref("focusDeck", String(deck.id)),
        { _tag: "ControlFocus", deckId: deck.id },
        ...nav[1],
      ]
      return [nav[0], cmds]
    }

    case "ClickedDeckSheetFx": {
      const deck = decksOf(model).find((d) => d.id === msg.deckId)
      if (deck === undefined) return noCmd(model)
      const [relModel, relCmds] = releaseAll(model)
      const clearedSound = resetSoundForFocus(relModel.sound)
      const nextBase: AppModel = {
        ...relModel,
        focusDeckId: deck.id,
        selectedProcId: null,
        sound: { ...clearedSound, tab: "fx" },
      }
      const nav = navigateFromSheet(nextBase, { _tag: "SoundFx" })
      return [
        nav[0],
        [
          ...relCmds,
          makePref("focusDeck", String(deck.id)),
          { _tag: "ControlFocus", deckId: deck.id },
          ...nav[1],
        ],
      ]
    }

    case "ClickedDeckSheetRename": {
      const deck = decksOf(model).find((d) => d.id === msg.deckId)
      if (deck === undefined) return noCmd(model)
      if (model.sheet._tag !== "Decks") return noCmd(model)
      return noCmd({
        ...model,
        sheet: {
          _tag: "Decks",
          edit: { _tag: "Rename", deckId: deck.id, value: deck.title ?? "", error: null },
        },
      })
    }

    case "UpdatedDeckSheetRename": {
      if (model.sheet._tag !== "Decks" || model.sheet.edit._tag !== "Rename") return noCmd(model)
      return noCmd({
        ...model,
        sheet: {
          _tag: "Decks",
          edit: { ...model.sheet.edit, value: msg.value, error: null },
        },
      })
    }

    case "ClickedDeckSheetRenameSave":
    case "SubmittedDeckSheetRename": {
      if (model.sheet._tag !== "Decks" || model.sheet.edit._tag !== "Rename") return noCmd(model)
      const edit = model.sheet.edit
      const title = edit.value.trim().slice(0, 64)
      if (title === "") {
        return noCmd({
          ...model,
          sheet: {
            _tag: "Decks",
            edit: { ...edit, error: "Enter a name" },
          },
        })
      }
      return [
        model,
        [{ _tag: "RenameDeck", deckId: edit.deckId, title }],
      ]
    }

    case "ClickedDeckSheetRenameCancel":
    case "CancelledDeckSheetRename": {
      if (model.sheet._tag !== "Decks") return noCmd(model)
      return noCmd({ ...model, sheet: { _tag: "Decks", edit: { _tag: "None" } } })
    }

    case "ClickedDeckSheetDelete": {
      if (model.sheet._tag !== "Decks") return noCmd(model)
      return noCmd({
        ...model,
        sheet: { _tag: "Decks", edit: { _tag: "ConfirmDelete", deckId: msg.deckId } },
      })
    }

    case "ClickedDeckSheetDeleteCancel": {
      if (model.sheet._tag !== "Decks") return noCmd(model)
      return noCmd({ ...model, sheet: { _tag: "Decks", edit: { _tag: "None" } } })
    }

    case "ClickedDeckSheetDeleteConfirm": {
      return [model, [{ _tag: "DeleteDeck", deckId: msg.deckId }]]
    }

    case "ClickedDeckCardRename": {
      const deck = decksOf(model).find((d) => d.id === msg.deckId)
      if (deck === undefined) return noCmd(model)
      return noCmd({
        ...model,
        browserOverlay: {
          _tag: "RenameDeck",
          deckId: deck.id,
          value: deck.title ?? "",
          error: null,
        },
      })
    }

    case "UpdatedRenameDialogValue": {
      if (model.browserOverlay._tag !== "RenameDeck") return noCmd(model)
      return noCmd({
        ...model,
        browserOverlay: { ...model.browserOverlay, value: msg.value, error: null },
      })
    }

    case "ClickedSaveRenameDialog":
    case "SubmittedRenameDialog": {
      if (model.browserOverlay._tag !== "RenameDeck") return noCmd(model)
      const ov = model.browserOverlay
      const title = ov.value.trim().slice(0, 64)
      if (title === "") {
        return noCmd({
          ...model,
          browserOverlay: { ...ov, error: "Enter a name" },
        })
      }
      return [model, [{ _tag: "RenameDeck", deckId: ov.deckId, title }]]
    }

    case "CancelledRenameDialog": {
      if (model.browserOverlay._tag !== "RenameDeck") return noCmd(model)
      return noCmd({ ...model, browserOverlay: { _tag: "Closed" } })
    }

    case "ClickedDeckCardDelete": {
      return noCmd({
        ...model,
        browserOverlay: { _tag: "DeleteDeck", deckId: msg.deckId },
      })
    }

    case "ClickedConfirmDeleteDialog": {
      return [model, [{ _tag: "DeleteDeck", deckId: msg.deckId }]]
    }

    case "ClickedAddDeckButton": {
      let next = model
      const cmds: CoreCmd[] = []
      if (isCompact(next) && next.sheet._tag !== "Closed") {
        const dismissed = dismissSheet(next)
        next = dismissed[0]
        cmds.push(...dismissed[1])
      }
      next = {
        ...next,
        browserOverlay: { _tag: "Engines", deckId: null, query: "" },
      }
      const ensured = ensureEngineCatalog(next, true)
      next = ensured[0]
      cmds.push(...ensured[1])
      return [next, cmds]
    }

    case "ClickedDeckCardInstrument": {
      const next: AppModel = {
        ...model,
        browserOverlay: { _tag: "Engines", deckId: msg.deckId, query: "" },
      }
      const ensured = ensureEngineCatalog(next, true)
      return [ensured[0], ensured[1]]
    }

    case "ClickedDeckCardPresets": {
      const deck = decksOf(model).find((d) => d.id === msg.deckId)
      if (deck === undefined || synthOf(deck) === null) {
        const next: AppModel = {
          ...model,
          browserOverlay: { _tag: "Engines", deckId: msg.deckId, query: "" },
        }
        const ensured = ensureEngineCatalog(next, true)
        return [ensured[0], ensured[1]]
      }
      const opened: AppModel = {
        ...model,
        browserOverlay: {
          _tag: "Presets",
          deckId: msg.deckId,
          banks: [],
          bank: 0,
          presets: [],
          query: "",
          favOnly: false,
          loading: true,
          error: null,
        },
      }
      const fav = ensureFavorites(opened)
      return [fav[0], [{ _tag: "LoadOverlayPresetBanks", deckId: msg.deckId }, ...fav[1]]]
    }

    case "UpdatedOverlayEngineQuery": {
      if (model.browserOverlay._tag !== "Engines") return noCmd(model)
      return noCmd({
        ...model,
        browserOverlay: { ...model.browserOverlay, query: msg.query },
      })
    }

    case "UpdatedOverlayPresetQuery": {
      if (model.browserOverlay._tag !== "Presets") return noCmd(model)
      return noCmd({
        ...model,
        browserOverlay: { ...model.browserOverlay, query: msg.query },
      })
    }

    case "ClickedOverlayFavToggle": {
      if (model.browserOverlay._tag !== "Presets") return noCmd(model)
      return noCmd({
        ...model,
        browserOverlay: { ...model.browserOverlay, favOnly: !model.browserOverlay.favOnly },
      })
    }

    case "ClickedOverlayEngine": {
      if (model.browserOverlay._tag !== "Engines") return noCmd(model)
      const deckId = model.browserOverlay.deckId
      if (deckId === null) {
        return [model, [{ _tag: "AddDeck", engineCode: msg.engineCode }]]
      }
      return [model, [{ _tag: "SetDeckEngine", deckId, engineCode: msg.engineCode }]]
    }

    case "SelectedOverlayBank": {
      if (model.browserOverlay._tag !== "Presets") return noCmd(model)
      return [
        {
          ...model,
          browserOverlay: {
            ...model.browserOverlay,
            bank: msg.bank,
            loading: true,
            error: null,
          },
        },
        [{ _tag: "LoadOverlayPresetBank", deckId: model.browserOverlay.deckId, bank: msg.bank }],
      ]
    }

    case "ClickedOverlayPreset": {
      if (model.browserOverlay._tag !== "Presets") return noCmd(model)
      const overlay = model.browserOverlay
      const cmds: CoreCmd[] = [
        {
          _tag: "ChooseOverlayPreset",
          deckId: overlay.deckId,
          bank: overlay.bank,
          index: msg.index,
        },
      ]
      const deck = decksOf(model).find((d) => d.id === overlay.deckId)
      const syn = synthOf(deck ?? null)
      const preset = overlay.presets.find((p) => p.index === msg.index)
      if (syn !== null && preset !== undefined) {
        const bank = bankLabelOf(overlay.banks, overlay.bank)
        cmds.push(recentPresetCmd(syn.name, bank, preset.name))
      }
      return [model, cmds]
    }

    case "OverlayPresetBanksLoaded": {
      if (model.browserOverlay._tag !== "Presets" || model.browserOverlay.deckId !== msg.deckId) {
        return noCmd(model)
      }
      return noCmd({
        ...model,
        browserOverlay: {
          ...model.browserOverlay,
          banks: [...msg.banks],
          bank: msg.bank,
          presets: [...msg.presets],
          loading: false,
          error: null,
        },
      })
    }

    case "OverlayPresetBankLoaded": {
      if (model.browserOverlay._tag !== "Presets" || model.browserOverlay.deckId !== msg.deckId) {
        return noCmd(model)
      }
      return noCmd({
        ...model,
        browserOverlay: {
          ...model.browserOverlay,
          bank: msg.bank,
          presets: [...msg.presets],
          loading: false,
          error: null,
        },
      })
    }

    case "OverlayPresetsFailed": {
      if (model.browserOverlay._tag !== "Presets" || model.browserOverlay.deckId !== msg.deckId) {
        return noCmd(model)
      }
      return noCmd({
        ...model,
        browserOverlay: {
          ...model.browserOverlay,
          loading: false,
          error: msg.message,
        },
      })
    }

    case "OverlayPresetChosen": {
      const applied = applyApiState(model, msg.state)
      const next: AppModel = { ...applied.model, browserOverlay: { _tag: "Closed" } }
      const ensured = ensureResources(next)
      return ensured
    }

    // ---- favorites / recents ----------------------------------------------
    case "ClickedRetryFavorites": {
      return [
        { ...model, favorites: { ...model.favorites, pending: true, error: null } },
        [{ _tag: "FetchFavorites" }],
      ]
    }

    case "FavoritesLoaded": {
      return noCmd({
        ...model,
        favorites: {
          loaded: true,
          favorites: [...msg.favorites],
          recents: [...msg.recents],
          error: null,
          pending: false,
        },
      })
    }

    case "FavoritesLoadFailed": {
      return noCmd({
        ...model,
        favorites: {
          ...model.favorites,
          loaded: true,
          pending: false,
          error: msg.message,
        },
      })
    }

    case "ClickedFavoriteToggle": {
      if (model.favorites.pending) return noCmd(model)
      return [
        {
          ...model,
          favorites: { ...model.favorites, pending: true, error: null },
        },
        [
          {
            _tag: "ToggleFavorite",
            engine: msg.engine,
            bank: msg.bank,
            preset: msg.preset,
            name: msg.name,
          },
        ],
      ]
    }

    case "FavoriteToggled": {
      return noCmd({
        ...model,
        favorites: {
          loaded: true,
          favorites: [...msg.favorites],
          recents: [...msg.recents],
          error: null,
          pending: false,
        },
      })
    }

    case "FavoriteToggleFailed": {
      return noCmd({
        ...model,
        favorites: { ...model.favorites, pending: false, error: msg.message },
      })
    }

    case "ClickedFavoritePreset": {
      const deck =
        msg.deckId === null
          ? focusDeck(model)
          : (decksOf(model).find((d) => d.id === msg.deckId) ?? null)
      if (deck === null) {
        return noCmd({
          ...model,
          favorites: { ...model.favorites, error: "No deck selected for this preset" },
        })
      }
      const entry = {
        engine: msg.engine,
        bank: msg.bank,
        preset: msg.preset,
        name: msg.name !== "" ? msg.name : favoriteEntryName(msg.bank, msg.preset),
      }
      return [
        { ...model, favorites: { ...model.favorites, error: null } },
        [
          {
            _tag: "ChooseFavoritePreset",
            deckId: deck.id,
            engine: entry.engine,
            bank: entry.bank,
            preset: entry.preset,
            context: msg.context,
          },
          recentPresetCmd(entry.engine, entry.bank, entry.preset, entry.name),
        ],
      ]
    }

    case "FavoritePresetChosen": {
      const applied = applyApiState(model, msg.state)
      const next: AppModel = {
        ...applied.model,
        favorites: { ...applied.model.favorites, error: null },
        browserOverlay: msg.context === "overlay" ? { _tag: "Closed" } : applied.model.browserOverlay,
      }
      const ensured = ensureResources(next)
      return ensured
    }

    case "FavoritePresetFailed": {
      return noCmd({
        ...model,
        favorites: { ...model.favorites, pending: false, error: msg.message },
      })
    }

    case "RecentRecorded": {
      return noCmd({
        ...model,
        favorites: {
          ...model.favorites,
          loaded: true,
          favorites: [...msg.favorites],
          recents: [...msg.recents],
          error: null,
        },
      })
    }

    case "RecentRecordFailed": {
      return noCmd({
        ...model,
        favorites: { ...model.favorites, error: msg.message },
      })
    }

    case "SelectedFavoriteFilter": {
      return noCmd({ ...model, sound: { ...model.sound, favFilter: msg.filter } })
    }

    // ---- deck operation results -------------------------------------------
    case "DeckRenamed": {
      const applied = applyApiState(model, msg.state)
      let next: AppModel = applied.model
      const cmds: CoreCmd[] = []
      if (next.browserOverlay._tag === "RenameDeck" && next.browserOverlay.deckId === msg.deckId) {
        next = { ...next, browserOverlay: { _tag: "Closed" } }
      }
      if (next.sheet._tag === "Decks" && next.sheet.edit._tag === "Rename" && next.sheet.edit.deckId === msg.deckId) {
        next = { ...next, sheet: { _tag: "Decks", edit: { _tag: "None" } } }
      }
      const ensured = ensureResources(next)
      return [ensured[0], [...cmds, ...ensured[1]]]
    }

    case "DeckDeleted": {
      const oldFocus = model.focusDeckId
      const applied = applyApiState(model, msg.state)
      let next: AppModel = applied.model
      const cmds: CoreCmd[] = []
      const stillExists = decksOf(next).some((d) => d.id === msg.deckId)
      if (model.browserOverlay._tag === "DeleteDeck" && model.browserOverlay.deckId === msg.deckId) {
        next = { ...next, browserOverlay: { _tag: "Closed" } }
      }
      if (next.sheet._tag === "Decks" && next.sheet.edit._tag === "ConfirmDelete" && next.sheet.edit.deckId === msg.deckId) {
        next = { ...next, sheet: { _tag: "Decks", edit: { _tag: "None" } } }
      }
      // Old deleteDeck explicitly re-focused/persisted after refresh.
      const focusNow = focusDeck(next)
      if (!stillExists && focusNow !== null) {
        if (oldFocus === msg.deckId) {
          next = {
            ...next,
            focusDeckId: focusNow.id,
            selectedProcId: null,
            sound: resetSoundForFocus(next.sound),
          }
        }
        cmds.push(makePref("focusDeck", String(focusNow.id)), { _tag: "ControlFocus", deckId: focusNow.id })
      }
      const ensured = ensureResources(next)
      return [ensured[0], [...cmds, ...ensured[1]]]
    }

    case "DeckAdded": {
      const applied = applyApiState(model, msg.state)
      let next: AppModel = { ...applied.model, browserOverlay: { _tag: "Closed" } }
      if (next.sound.engineMode === "engines") {
        next = { ...next, sound: { ...next.sound, engineMode: "presets" } }
      }
      const ensured = ensureResources(next)
      return ensured
    }

    case "DeckEngineSet": {
      const applied = applyApiState(model, msg.state)
      let next: AppModel = {
        ...applied.model,
        browserOverlay: { _tag: "Closed" },
        selectedProcId: null,
        sound: resetSoundForFocus(applied.model.sound),
      }
      next = { ...next, sound: { ...next.sound, engineError: null } }
      const ensured = ensureResources(next)
      return ensured
    }

    case "DeckActionFailed": {
      let next = model
      if (msg.operation === "rename") {
        if (next.browserOverlay._tag === "RenameDeck" && next.browserOverlay.deckId === msg.deckId) {
          next = {
            ...next,
            browserOverlay: { ...next.browserOverlay, error: msg.message },
          }
        }
        if (next.sheet._tag === "Decks" && next.sheet.edit._tag === "Rename" && next.sheet.edit.deckId === msg.deckId) {
          next = {
            ...next,
            sheet: {
              _tag: "Decks",
              edit: { ...next.sheet.edit, error: msg.message },
            },
          }
        }
      }
      if (msg.operation === "delete") {
        next = withStatus(next, msg.message, "err")
      }
      if (msg.operation === "engine" || msg.operation === "add") {
        next = withStatus(next, msg.message, "err")
      }
      return noCmd(next)
    }

    case "SelectedRackProc": {
      return noCmd({ ...model, selectedProcId: msg.procId })
    }

    case "SelectedRackPage": {
      return [
        { ...model, rackPage: msg.page },
        [makePref("rackPage", msg.page)],
      ]
    }

    case "KnobPointerDown": {
      const found = findController(model, msg.procId, msg.symbol)
      if (found === null) return noCmd(model)
      return noCmd({
        ...model,
        knobDrag: {
          procId: msg.procId,
          symbol: msg.symbol,
          pointerId: msg.pointerId,
          startY: msg.y,
          startValue: found.value,
        },
      })
    }

    case "KnobPointerMove": {
      const drag = model.knobDrag
      if (drag === null || drag.pointerId !== msg.pointerId) return noCmd(model)
      const found = controllerChain(model, drag.procId, drag.symbol)
      if (found === null) return noCmd({ ...model, knobDrag: null })
      const value = knobValueDuringDrag(
        drag.startValue,
        found.ctrl.min,
        found.ctrl.max,
        found.ctrl.toggle,
        drag.startY,
        msg.y,
        msg.shift,
      )
      if (value === found.ctrl.value) return noCmd(model)
      return [
        withPendingParam(
          withControllerValue(model, drag.procId, drag.symbol, value),
          found.chainId,
          drag.procId,
          drag.symbol,
          value,
        ),
        [
          {
            _tag: "SetParam",
            chainId: found.chainId,
            procId: drag.procId,
            symbol: drag.symbol,
            value,
          },
        ],
      ]
    }

    case "KnobPointerUp": {
      if (model.knobDrag === null || model.knobDrag.pointerId !== msg.pointerId) return noCmd(model)
      return noCmd({ ...model, knobDrag: null })
    }

    case "KnobClicked": {
      const found = controllerChain(model, msg.procId, msg.symbol)
      if (found === null || !found.ctrl.toggle) return noCmd(model)
      const value = found.ctrl.value ? 0 : 1
      return [
        withPendingParam(
          withControllerValue(model, msg.procId, msg.symbol, value),
          found.chainId,
          msg.procId,
          msg.symbol,
          value,
        ),
        [
          {
            _tag: "SetParam",
            chainId: found.chainId,
            procId: msg.procId,
            symbol: msg.symbol,
            value,
          },
        ],
      ]
    }

    case "KnobDoubleClicked": {
      const found = controllerChain(model, msg.procId, msg.symbol)
      if (found === null || found.ctrl.default === null) return noCmd(model)
      const value = clamp(found.ctrl.default, found.ctrl.min, found.ctrl.max)
      return [
        withPendingParam(
          withControllerValue(model, msg.procId, msg.symbol, value),
          found.chainId,
          msg.procId,
          msg.symbol,
          value,
        ),
        [
          {
            _tag: "SetParam",
            chainId: found.chainId,
            procId: msg.procId,
            symbol: msg.symbol,
            value,
          },
        ],
      ]
    }

    // ---- mixer -------------------------------------------------------------
    case "UpdatedMixerLevel": {
      const level = clamp(msg.level, 0, 1)
      return [
        withPendingMixer(withDeckMixer(model, msg.chainId, { level }), msg.chainId, { level }),
        [{ _tag: "MixerSet", chainId: msg.chainId, field: { _tag: "Level", value: level } }],
      ]
    }

    case "UpdatedMixerBalance": {
      const balance = clamp(msg.balance, -1, 1)
      return [
        withPendingMixer(withDeckMixer(model, msg.chainId, { balance }), msg.chainId, { balance }),
        [{ _tag: "MixerSet", chainId: msg.chainId, field: { _tag: "Balance", value: balance } }],
      ]
    }

    case "ResetMixerLevel": {
      return [
        withPendingMixer(withDeckMixer(model, msg.chainId, { level: 0.8 }), msg.chainId, { level: 0.8 }),
        [{ _tag: "MixerSet", chainId: msg.chainId, field: { _tag: "Level", value: 0.8 } }],
      ]
    }

    case "ResetMixerBalance": {
      return [
        withPendingMixer(withDeckMixer(model, msg.chainId, { balance: 0 }), msg.chainId, { balance: 0 }),
        [{ _tag: "MixerSet", chainId: msg.chainId, field: { _tag: "Balance", value: 0 } }],
      ]
    }

    case "ClickedMixerMute": {
      const deck = decksOf(model).find((d) => d.id === msg.chainId)
      if (deck === undefined) return noCmd(model)
      const mute = !deck.mixer.mute
      return [
        withPendingMixer(withDeckMixer(model, msg.chainId, { mute }), msg.chainId, { mute }),
        [{ _tag: "MixerSet", chainId: msg.chainId, field: { _tag: "Mute", value: mute } }],
      ]
    }

    case "ClickedMixerSolo": {
      const deck = decksOf(model).find((d) => d.id === msg.chainId)
      if (deck === undefined) return noCmd(model)
      const solo = !deck.mixer.solo
      return [
        withPendingMixer(withDeckMixer(model, msg.chainId, { solo }), msg.chainId, { solo }),
        [{ _tag: "MixerSet", chainId: msg.chainId, field: { _tag: "Solo", value: solo } }],
      ]
    }

    // ---- sequencer ---------------------------------------------------------
    case "ClickedSeqPlay": {
      return toggleSeqPlay(model)
    }

    case "UpdatedSeqTempoDraft": {
      // The tempo field is editable while polled state refreshes; keep the
      // in-progress text as a draft so a 2 s poll cannot overwrite the user's
      // keystrokes before the change/blur commits them.
      return noCmd({ ...model, seq: { ...model.seq, tempoDraft: msg.value.slice(0, 12) } })
    }

    case "UpdatedSeqTempo": {
      const n = Number(msg.value)
      const tr = seqSetTempo({ ...model.seq, tempoDraft: null }, n)
      return [{ ...model, seq: tr.seq }, tr.requests.map((request) => ({ _tag: "SeqEdit", request }))]
    }

    case "UpdatedSeqLength": {
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      const tr = seqSetLength(model.seq, decksOf(model), deck.id, msg.steps, model.seqScene)
      return [{ ...model, seq: tr.seq }, tr.requests.map((request) => ({ _tag: "SeqEdit", request }))]
    }

    case "ClickedSeqClear": {
      // Two-step confirm on every viewport: the first click only arms the
      // button (`SeqClearTimerElapsed` disarms it). In steps view the second
      // click clears every lane; in roll view it clears the focused deck lane.
      if (!model.seqClearArmed) return noCmd({ ...model, seqClearArmed: true })
      if (model.seqView === "roll") {
        const deck = focusDeck(model)
        if (deck === null) return noCmd({ ...model, seqClearArmed: false })
        const cleared = seqClearLaneCore(model.seq, decksOf(model), deck.id, model.seqScene)
        return [
          { ...model, seq: { ...cleared.seq, rollDrag: null }, seqClearArmed: false },
          cleared.requests.map((request) => ({ _tag: "SeqEdit", request })),
        ]
      }
      const cleared = seqClearAllCore(model.seq, model.seqScene)
      return [
        { ...model, seq: { ...cleared.seq, rollDrag: null }, seqClearArmed: false },
        cleared.requests.map((request) => ({ _tag: "SeqEdit", request })),
      ]
    }

    case "SeqClearTimerElapsed": {
      return noCmd(model.seqClearArmed ? { ...model, seqClearArmed: false } : model)
    }

    case "ClickedSeqView": {
      const cleared = clearSeqTransient(model)
      return [{ ...cleared, seqView: msg.view }, [makePref("seqView", msg.view)]]
    }

    case "ClickedSeqCell": {
      if (model.seq.scenesBusy) return noCmd(model)
      const tr = seqToggle(model.seq, decksOf(model), msg.deckId, msg.step, model.seqScene)
      return [{ ...model, seq: tr.seq }, tr.requests.map((request) => ({ _tag: "SeqEdit", request }))]
    }

    case "ClickedSeqRollCell": {
      if (model.seq.scenesBusy) return noCmd(model)
      const tr = seqToggleRoll(model.seq, decksOf(model), msg.deckId, msg.step, msg.note, model.seqScene)
      return applySeqTransition(model, tr)
    }

    case "ClickedSeqRollTool": {
      return noCmd({ ...model, seq: seqRollSetTool(model.seq, msg.tool) })
    }

    case "SeqRollMoveStart": {
      if (model.seq.scenesBusy) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollMoveStart(model.seq, decksOf(model), msg.deckId, msg.step, msg.note, msg.pointerId),
      )
    }

    case "SeqRollResizeStart": {
      if (model.seq.scenesBusy) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollResizeStart(model.seq, decksOf(model), msg.deckId, msg.step, msg.note, msg.pointerId),
      )
    }

    case "SeqRollEraseStart": {
      if (model.seq.scenesBusy) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollEraseStart(model.seq, decksOf(model), msg.deckId, msg.step, msg.note, msg.pointerId),
      )
    }

    case "SeqRollMarqueeStart": {
      if (model.seq.scenesBusy) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollMarqueeStart(
          model.seq,
          decksOf(model),
          msg.deckId,
          msg.step,
          msg.note,
          msg.pointerId,
          msg.additive,
        ),
      )
    }

    case "SeqRollRangeStart": {
      if (model.seq.scenesBusy) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollRangeStart(model.seq, decksOf(model), msg.deckId, msg.step, msg.pointerId),
      )
    }

    case "SeqRollSelectNote": {
      if (model.seq.scenesBusy) return noCmd(model)
      return noCmd({
        ...model,
        seq: seqRollSelectNote(
          model.seq,
          decksOf(model),
          msg.deckId,
          msg.step,
          msg.note,
          msg.additive,
        ),
      })
    }

    case "SeqRollNudge": {
      if (model.seq.scenesBusy) return noCmd(model)
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollNudge(model.seq, decksOf(model), deck.id, msg.dStep, msg.dNote, model.seqScene),
      )
    }

    case "SeqRollNoteDelete": {
      if (model.seq.scenesBusy) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollDeleteNote(
          model.seq,
          decksOf(model),
          msg.deckId,
          msg.step,
          msg.note,
          model.seqScene,
        ),
      )
    }

    case "ClickedSeqRollSelectAll": {
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return noCmd({ ...model, seq: seqRollSelectAll(model.seq, decksOf(model), deck.id) })
    }

    case "ClickedSeqRollInvertSelection": {
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return noCmd({ ...model, seq: seqRollInvertSelection(model.seq, decksOf(model), deck.id) })
    }

    case "ClickedSeqRollClearSelection": {
      return noCmd({ ...model, seq: seqRollClearSelection(model.seq) })
    }

    case "ClickedSeqRollCopy": {
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return noCmd({ ...model, seq: seqRollCopy(model.seq, decksOf(model), deck.id) })
    }

    case "ClickedSeqRollCut": {
      if (model.seq.scenesBusy) return noCmd(model)
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollCut(model.seq, decksOf(model), deck.id, model.seqScene),
      )
    }

    case "ClickedSeqRollPaste": {
      if (model.seq.scenesBusy) return noCmd(model)
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollPaste(model.seq, decksOf(model), deck.id, model.seqScene),
      )
    }

    case "ClickedSeqRollDuplicate": {
      if (model.seq.scenesBusy) return noCmd(model)
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollDuplicate(model.seq, decksOf(model), deck.id, model.seqScene),
      )
    }

    case "ClickedSeqRollDelete": {
      if (model.seq.scenesBusy) return noCmd(model)
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return applySeqTransition(
        model,
        seqRollDeleteSelection(model.seq, decksOf(model), deck.id, model.seqScene),
      )
    }

    case "UpdatedSeqRollVelocity": {
      const value = parseRollVelocityInput(msg.value)
      if (value === null || value === model.seq.rollVelocity) return noCmd(model)
      return [
        { ...model, seq: { ...model.seq, rollVelocity: value } },
        [makePref("seqRollVelocity", String(value))],
      ]
    }

    case "UpdatedSeqRollDuration": {
      const value = parseRollDurationInput(msg.value)
      if (value === null || value === model.seq.rollDuration) return noCmd(model)
      return [
        { ...model, seq: { ...model.seq, rollDuration: value } },
        [makePref("seqRollDuration", String(value))],
      ]
    }

    case "ClickedSeqRollZoom": {
      const seq0 =
        model.seq.rollDrag === null ? model.seq : seqRollDragCancel(model.seq, decksOf(model))
      const next = clampRollZoom(seq0.rollZoom + msg.delta)
      if (next === seq0.rollZoom) {
        return seq0 === model.seq ? noCmd(model) : noCmd({ ...model, seq: seq0 })
      }
      return [
        { ...model, seq: { ...seq0, rollZoom: next } },
        [makePref("seqRollZoom", String(next))],
      ]
    }

    case "SeqRollDragStart": {
      if (model.seq.scenesBusy) return noCmd(model)
      const tr = seqRollDragStart(
        model.seq,
        decksOf(model),
        msg.deckId,
        msg.step,
        msg.note,
        msg.pointerId,
        model.seqScene,
      )
      if (tr.seq === model.seq) return noCmd(model)
      return applySeqTransition(model, tr)
    }

    case "SeqRollDragEnter": {
      if (model.seq.scenesBusy) return noCmd(model)
      const drag = model.seq.rollDrag
      if (drag === null || drag.pointerId !== msg.pointerId || drag.deckId !== msg.deckId) {
        return noCmd(model)
      }
      const decks = decksOf(model)
      const tr =
        drag._tag === "Paint"
          ? seqRollDragEnter(
              model.seq,
              decks,
              msg.deckId,
              msg.step,
              msg.note,
              msg.pointerId,
              model.seqScene,
            )
          : drag._tag === "Move"
            ? seqRollMoveEnter(model.seq, decks, msg.deckId, msg.step, msg.note, msg.pointerId)
            : drag._tag === "Resize"
              ? seqRollResizeEnter(model.seq, decks, msg.deckId, msg.step, msg.note, msg.pointerId)
              : drag._tag === "Erase"
                ? seqRollEraseEnter(model.seq, decks, msg.deckId, msg.step, msg.note, msg.pointerId)
                : drag._tag === "Marquee"
                  ? seqRollMarqueeEnter(model.seq, decks, msg.deckId, msg.step, msg.note, msg.pointerId)
                  : seqRollRangeEnter(model.seq, decks, msg.deckId, msg.step, msg.pointerId)
      if (tr.seq === model.seq) return noCmd(model)
      return applySeqTransition(model, tr)
    }

    case "SeqRollDragEnd": {
      const tr = seqRollDragEnd(model.seq, decksOf(model), msg.pointerId, model.seqScene)
      return tr.seq === model.seq && tr.requests.length === 0 ? noCmd(model) : applySeqTransition(model, tr)
    }

    case "SeqRollDragCancel": {
      const seq = seqRollDragCancel(model.seq, decksOf(model), msg.pointerId)
      return seq === model.seq ? noCmd(model) : noCmd({ ...model, seq })
    }

    case "UpdatedSeqRowNote": {
      return noCmd({ ...model, seq: seqSetNotePref(model.seq, decksOf(model), msg.deckId, Number(msg.value)) })
    }

    case "SeqEditCompleted": {
      const seq = seqEditSucceeded(model.seq, msg.state, decksOf(model), model.seqScene)
      return noCmd({ ...model, seq })
    }

    case "SeqEditFailed": {
      return noCmd({ ...model, seq: seqEditFailed(model.seq, msg.message) })
    }

    // ---- sequencer v2: scenes, history, timing -----------------------------
    case "ClickedSeqScene": {
      const index = seqSceneIndex(model.seq.scenes, msg.index)
      // A scene load is already in flight: queue the latest request and load it
      // when that round trip settles (rapid scene tapping stays deterministic).
      if (model.seq.sceneLoading) {
        const cleared = clearSeqTransient(model)
        return noCmd({ ...cleared, seq: { ...cleared.seq, queuedScene: index } })
      }
      if (model.seq.scenesBusy || model.seq.pending > 0) return noCmd(model)
      const cleared = clearSeqTransient(model)
      return [
        {
          ...cleared,
          seqScene: index,
          seqSceneDialog: { _tag: "None" },
          seq: {
            ...cleared.seq,
            scenesBusy: true,
            sceneLoading: true,
            queuedScene: null,
            sceneError: null,
            sceneNotice: null,
          },
        },
        [{ _tag: "SeqSceneLoad", index }],
      ]
    }

    case "ClickedSeqSceneRefresh": {
      if (model.seq.scenesBusy) return noCmd(model)
      return [
        { ...model, seq: { ...model.seq, sceneError: null } },
        [{ _tag: "FetchSeqScenes" }, { _tag: "FetchSeqTiming" }],
      ]
    }

    case "ClickedSeqSceneAdd": {
      if (model.seq.scenesBusy || model.seq.pending > 0) return noCmd(model)
      return [
        {
          ...model,
          seqSceneDialog: { _tag: "None" },
          seq: {
            ...model.seq,
            scenesBusy: true,
            sceneLoading: false,
            queuedScene: null,
            sceneError: null,
            sceneNotice: null,
          },
        },
        [{ _tag: "SeqSceneAdd", name: null }],
      ]
    }

    case "ClickedSeqSceneDuplicate": {
      if (model.seq.scenesBusy || model.seq.pending > 0) return noCmd(model)
      return [
        {
          ...model,
          seqSceneDialog: { _tag: "None" },
          seq: {
            ...model.seq,
            scenesBusy: true,
            sceneLoading: false,
            queuedScene: null,
            sceneError: null,
            sceneNotice: null,
          },
        },
        [{ _tag: "SeqSceneDuplicate", index: model.seqScene, name: null }],
      ]
    }

    case "ClickedSeqSceneRename": {
      if (model.seq.scenesBusy) return noCmd(model)
      const scene = model.seq.scenes.find((s) => s.index === model.seqScene)
      const value = scene?.name ?? `Scene ${model.seqScene + 1}`
      return noCmd({
        ...model,
        seqSceneDialog: { _tag: "Rename", index: model.seqScene, value, error: null },
      })
    }

    case "UpdatedSeqSceneRename": {
      if (model.seqSceneDialog._tag !== "Rename") return noCmd(model)
      return noCmd({
        ...model,
        seqSceneDialog: { ...model.seqSceneDialog, value: msg.value, error: null },
      })
    }

    case "ClickedSeqSceneRenameSave": {
      if (model.seqSceneDialog._tag !== "Rename" || model.seq.scenesBusy) return noCmd(model)
      const dialog = model.seqSceneDialog
      const name = dialog.value.trim()
      if (name === "") {
        return noCmd({
          ...model,
          seqSceneDialog: { ...dialog, error: "name is required" },
        })
      }
      if (Array.from(name).length > 64) {
        return noCmd({
          ...model,
          seqSceneDialog: { ...dialog, error: "name is too long (max 64)" },
        })
      }
      return [
        {
          ...model,
          seq: {
            ...model.seq,
            scenesBusy: true,
            sceneLoading: false,
            queuedScene: null,
            sceneError: null,
            sceneNotice: null,
          },
        },
        [{ _tag: "SeqSceneRename", index: dialog.index, name }],
      ]
    }

    case "ClickedSeqSceneRenameCancel": {
      if (model.seqSceneDialog._tag !== "Rename") return noCmd(model)
      return noCmd({ ...model, seqSceneDialog: { _tag: "None" } })
    }

    case "ClickedSeqSceneRemove": {
      if (model.seq.scenesBusy || model.seq.pending > 0 || model.seqScene <= 0) return noCmd(model)
      return noCmd({
        ...model,
        seqSceneDialog: { _tag: "ConfirmRemove", index: model.seqScene },
      })
    }

    case "ClickedSeqSceneRemoveConfirm": {
      if (
        model.seqSceneDialog._tag !== "ConfirmRemove" ||
        model.seq.scenesBusy ||
        model.seq.pending > 0
      ) {
        return noCmd(model)
      }
      const index = model.seqSceneDialog.index
      if (index <= 0) return noCmd({ ...model, seqSceneDialog: { _tag: "None" } })
      const base = clearSeqTransient(model)
      return [
        {
          ...base,
          seqSceneDialog: { _tag: "None" },
          seq: {
            ...base.seq,
            scenesBusy: true,
            sceneLoading: false,
            queuedScene: null,
            sceneError: null,
            sceneNotice: null,
          },
        },
        [{ _tag: "SeqSceneRemove", index }],
      ]
    }

    case "ClickedSeqSceneRemoveCancel": {
      if (model.seqSceneDialog._tag !== "ConfirmRemove") return noCmd(model)
      return noCmd({ ...model, seqSceneDialog: { _tag: "None" } })
    }

    case "ClickedSeqScenePlay": {
      const next = model.seq.playing ? seqSceneStop(model.seq) : seqSceneStart(model.seq)
      if (next === model.seq) {
        return model.seq.queuedScene === null
          ? noCmd(model)
          : noCmd({ ...model, seq: { ...model.seq, queuedScene: null } })
      }
      const seq = { ...next, queuedScene: null }
      const cmd: CoreCmd = model.seq.playing
        ? { _tag: "SeqSceneStop" }
        : { _tag: "SeqScenePlay", index: model.seqScene }
      return [{ ...model, seq }, [cmd]]
    }

    case "ClickedSeqUndo":
    case "ClickedSeqRedo": {
      const deck = focusDeck(model)
      if (deck === null || model.seq.scenesBusy || model.seq.pending > 0) return noCmd(model)
      const chan = deckChannel(deck)
      const cmd: CoreCmd =
        msg._tag === "ClickedSeqUndo"
          ? { _tag: "SeqUndo", phrase: model.seqScene, chan }
          : { _tag: "SeqRedo", phrase: model.seqScene, chan }
      return [
        {
          ...model,
          seq: {
            ...model.seq,
            pending: model.seq.pending + 1,
            sceneError: null,
            sceneNotice: null,
          },
        },
        [cmd],
      ]
    }

    case "ClickedSeqTimingButton": {
      const open = !model.seqTimingOpen
      return [
        { ...model, seqTimingOpen: open },
        open && !model.seq.timingLoaded ? [{ _tag: "FetchSeqTiming" }] : [],
      ]
    }

    case "UpdatedSeqTimingDraft": {
      return noCmd({ ...model, seq: seqTimingDraftUpdated(model.seq, msg.field, msg.value) })
    }

    case "UpdatedSeqTiming": {
      const value = parseSeqTimingInput(msg.field, msg.value)
      if (value === null) {
        return noCmd({
          ...model,
          seq: {
            ...seqTimingDraftCleared(model.seq, msg.field),
            sceneError: "invalid timing value",
          },
        })
      }
      return [
        { ...model, seq: seqTimingCommitted(model.seq, msg.field, value) },
        [{ _tag: "SeqTimingSet", patch: seqTimingPatchFor(msg.field, value) }],
      ]
    }

    case "SeqScenesFetched": {
      const base = clearSeqTransient(model)
      const seq = applySeqScenes(base.seq, msg.scenes)
      const selected = seqSceneIndex(seq.scenes, model.seqScene)
      if (selected === model.seqScene) return noCmd({ ...base, seq })
      return [
        {
          ...base,
          seqScene: selected,
          seq: { ...seq, scenesBusy: true, sceneLoading: true, queuedScene: null },
        },
        [{ _tag: "SeqSceneLoad", index: selected }],
      ]
    }

    case "SeqScenesFailed": {
      return noCmd({ ...model, seq: { ...model.seq, sceneError: msg.message } })
    }

    case "SeqSceneLoaded": {
      if (msg.state.phrase !== model.seqScene) return noCmd(model)
      const base = clearSeqTransient(model)
      const applied = applySeqState(base.seq, msg.state, decksOf(base))
      const loaded = {
        ...applied,
        scenes: applied.scenes.map((s) =>
          s.index === model.seqScene ? { ...s, playing: msg.state.playing } : s,
        ),
        scenesBusy: false,
        sceneLoading: false,
        queuedScene: null,
        sceneError: null,
        error: null,
      }
      const queued = model.seq.queuedScene
      if (queued !== null) {
        const index = seqSceneIndex(loaded.scenes, queued)
        if (index !== model.seqScene) {
          return [
            {
              ...base,
              seqScene: index,
              seqSceneDialog: { _tag: "None" },
              seq: { ...loaded, scenesBusy: true, sceneLoading: true },
            },
            [{ _tag: "SeqSceneLoad", index }],
          ]
        }
      }
      return noCmd({ ...base, seq: loaded })
    }

    case "SeqSceneLoadFailed": {
      if (msg.index !== model.seqScene) return noCmd(model)
      return noCmd({
        ...model,
        seq: {
          ...model.seq,
          scenesBusy: false,
          sceneLoading: false,
          queuedScene: null,
          sceneError: msg.message,
        },
      })
    }

    case "SeqSceneAdded": {
      const base = clearSeqTransient(model)
      const seq = {
        ...applySeqScenes(base.seq, msg.scenes),
        scenesBusy: true,
        sceneLoading: true,
        queuedScene: null,
        sceneNotice: "scene added",
      }
      return [
        { ...base, seqScene: msg.index, seqSceneDialog: { _tag: "None" }, seq },
        [{ _tag: "SeqSceneLoad", index: msg.index }],
      ]
    }

    case "SeqSceneDuplicated": {
      const base = clearSeqTransient(model)
      const seq = {
        ...applySeqScenes(base.seq, msg.scenes),
        scenesBusy: true,
        sceneLoading: true,
        queuedScene: null,
        sceneNotice: "scene duplicated",
      }
      return [
        { ...base, seqScene: msg.index, seqSceneDialog: { _tag: "None" }, seq },
        [{ _tag: "SeqSceneLoad", index: msg.index }],
      ]
    }

    case "SeqSceneRenamed": {
      const seq = {
        ...applySeqScenes(model.seq, msg.scenes),
        scenesBusy: false,
        sceneLoading: false,
        queuedScene: null,
        sceneNotice: `renamed to “${msg.name}”`,
      }
      return noCmd({ ...model, seqSceneDialog: { _tag: "None" }, seq })
    }

    case "SeqSceneRemoved": {
      const cleared = clearSeqTransient(model)
      const base = {
        ...applySeqScenes(cleared.seq, msg.scenes),
        scenesBusy: false,
        sceneLoading: false,
        queuedScene: null,
        sceneNotice: "scene removed",
        playing: false,
        step: 0,
        playSteps: [],
      }
      const selected = seqSceneAfterRemove(model.seqScene, msg.index, msg.scenes.length)
      if (selected !== model.seqScene) {
        return [
          {
            ...cleared,
            seqScene: selected,
            seqSceneDialog: { _tag: "None" },
            seq: { ...base, scenesBusy: true, sceneLoading: true },
          },
          [{ _tag: "SeqSceneLoad", index: selected }],
        ]
      }
      return noCmd({ ...cleared, seqSceneDialog: { _tag: "None" }, seq: base })
    }

    case "SeqScenePlayed": {
      const seq = seqScenePlaySucceeded(model.seq, msg.state, decksOf(model), model.seqScene)
      return [{ ...model, seq }, [{ _tag: "FetchSeqScenes" }]]
    }

    case "SeqSceneStopped": {
      const seq = seqSceneStopSucceeded(model.seq, msg.state, decksOf(model), model.seqScene)
      return [{ ...model, seq }, [{ _tag: "FetchSeqScenes" }]]
    }

    case "SeqScenePlayFailed": {
      return noCmd({ ...model, seq: seqQueueFailed(model.seq, msg.message) })
    }

    case "SeqSceneActionFailed": {
      const dialog =
        msg.operation === "rename" && model.seqSceneDialog._tag === "Rename"
          ? { ...model.seqSceneDialog, error: msg.message }
          : model.seqSceneDialog
      return noCmd({
        ...model,
        seqSceneDialog: dialog,
        seq: {
          ...model.seq,
          scenesBusy: false,
          sceneLoading: false,
          queuedScene: null,
          sceneError: msg.message,
          sceneNotice: null,
        },
      })
    }

    case "SeqHistoryCompleted": {
      const seq = seqHistorySucceeded(
        model.seq,
        msg.state,
        decksOf(model),
        model.seqScene,
        msg.kind,
        msg.changed,
      )
      return noCmd({ ...model, seq })
    }

    case "SeqHistoryFailed": {
      return noCmd({ ...model, seq: seqQueueFailed(model.seq, msg.message) })
    }

    case "SeqTimingLoaded": {
      const seq = applySeqTiming(model.seq, msg.timing)
      // A first successful load clears a bootstrap fetch error; a resync after
      // a rejected set keeps that rejection visible in the scene notice.
      return noCmd({
        ...model,
        seq: !model.seq.timingLoaded ? { ...seq, sceneError: null } : seq,
      })
    }

    case "SeqTimingFailed": {
      return noCmd({ ...model, seq: { ...model.seq, sceneError: msg.message } })
    }

    case "SeqTimingSetFailed": {
      return [
        { ...model, seq: { ...model.seq, sceneError: msg.message } },
        [{ _tag: "FetchSeqTiming" }],
      ]
    }

    // ---- sequencer v3: MIDI recording + song arrangement -------------------
    case "ClickedSeqRecord": {
      const record = model.seq.record
      if (record.pending > 0 || model.seq.scenesBusy) return noCmd(model)
      if (record.recording) {
        const finalizedSeq = seqRecordClientFinalizeHeld(model.seq)
        const stopRecord = finalizedSeq.record
        const notes =
          stopRecord.clientCapture && stopRecord.clientNotes.length > 0
            ? [...stopRecord.clientNotes]
            : []
        const next: AppModel = {
          ...model,
          seq: { ...finalizedSeq, record: seqRecordRequested(stopRecord) },
        }
        const cmd: CoreCmd =
          notes.length > 0 ? { _tag: "SeqRecordStop", notes } : { _tag: "SeqRecordStop" }
        return [next, [cmd]]
      }
      const requested: typeof record = {
        ...seqRecordRequested(record),
        clientCapture: true,
        clientNotes: [],
        held: [],
        takeStartedAtMs: 0,
      }
      const next: AppModel = {
        ...model,
        seq: { ...model.seq, record: requested },
      }
      return [
        next,
        [
          {
            _tag: "SeqRecordStart",
            phrase: model.seqScene,
            chan: null,
            countIn: record.countIn,
            quantize: record.quantize,
            replace: record.replace,
            clientCapture: true,
          },
        ],
      ]
    }

    case "ClickedSeqRecordCancel": {
      const record = model.seq.record
      if (record.pending > 0 || !record.recording) return noCmd(model)
      return [
        { ...model, seq: { ...model.seq, record: seqRecordRequested(record) } },
        [{ _tag: "SeqRecordCancel" }],
      ]
    }

    case "UpdatedSeqRecordCountIn": {
      if (model.seq.record.recording || model.seq.record.pending > 0) return noCmd(model)
      return noCmd({
        ...model,
        seq: { ...model.seq, record: seqRecordCountInUpdated(model.seq.record, msg.value) },
      })
    }

    case "UpdatedSeqRecordQuantize": {
      if (model.seq.record.recording || model.seq.record.pending > 0) return noCmd(model)
      return noCmd({
        ...model,
        seq: { ...model.seq, record: seqRecordQuantizeUpdated(model.seq.record, msg.value) },
      })
    }

    case "SeqRecordFetched": {
      return noCmd({
        ...model,
        seq: { ...model.seq, record: seqRecordFetched(model.seq.record, msg.status) },
      })
    }

    case "SeqRecordPushed": {
      // A push that races an in-flight start/stop must not clobber the
      // optimistic/pending action; the action reply reconciles it.
      if (model.seq.record.pending > 0) return noCmd(model)
      return noCmd({
        ...model,
        seq: { ...model.seq, record: seqRecordFetched(model.seq.record, msg.status) },
      })
    }

    case "SeqScenesPushed": {
      if (model.seq.scenesBusy) return noCmd(model)
      return [model, [{ _tag: "FetchSeqScenes" }]]
    }

    case "SeqWatchSynced": {
      return noCmd(model)
    }

    case "EventsReconnected": {
      return [
        model,
        [
          { _tag: "RefreshAll", reason: "restore" },
          { _tag: "FetchSeqScenes" },
          { _tag: "FetchSeqTiming" },
          { _tag: "FetchSeqRecord" },
          { _tag: "FetchSeqArrangement" },
        ],
      ]
    }

    case "SeqRecordStarted": {
      const nextRecord = seqRecordStarted(model.seq.record, msg.status, msg.atMs ?? 0)
      const nextSeq = {
        ...model.seq,
        record: nextRecord,
        playing: msg.status.recording ? true : model.seq.playing,
        step: msg.status.recording ? 0 : model.seq.step,
        clock: msg.status.recording
          ? { ...model.seq.clock, playing: true, synced: false, anchors: [] }
          : model.seq.clock,
        scenes: model.seq.scenes.map((scene) =>
          scene.index === model.seqScene && msg.status.recording
            ? { ...scene, playing: true }
            : scene,
        ),
      }
      return noCmd({ ...model, seq: nextSeq })
    }

    case "SeqRecordStopped": {
      const seq = seqRecordStoppedApplied(
        model.seq,
        msg.status,
        msg.view,
        decksOf(model),
        model.seqScene,
      )
      return noCmd({ ...model, seq })
    }

    case "SeqRecordCancelled": {
      return noCmd({
        ...model,
        seq: { ...model.seq, record: seqRecordCancelled(model.seq.record, msg.status) },
      })
    }

    case "SeqRecordFailed": {
      return noCmd({
        ...model,
        seq: { ...model.seq, record: seqRecordFailed(model.seq.record, msg.message) },
      })
    }

    case "SeqRecordActionFailed": {
      return noCmd({
        ...model,
        seq: { ...model.seq, record: seqRecordActionFailed(model.seq.record, msg.message) },
      })
    }

    case "ClickedSeqArrAdd": {
      const arrangement = model.seq.arrangement
      if (arrangement.playing) return noCmd(model)
      const next = seqArrangementAdd(arrangement, model.seqScene)
      if (next.items === arrangement.items) {
        return noCmd({ ...model, seq: { ...model.seq, arrangement: next } })
      }
      return saveArrangementUpdate(model, next)
    }

    case "ClickedSeqArrRemove": {
      const arrangement = model.seq.arrangement
      if (arrangement.playing) return noCmd(model)
      const next = seqArrangementRemove(arrangement, msg.index)
      if (next === arrangement) return noCmd(model)
      return saveArrangementUpdate(model, next)
    }

    case "ClickedSeqArrMove": {
      const arrangement = model.seq.arrangement
      if (arrangement.playing) return noCmd(model)
      const next = seqArrangementMove(arrangement, msg.index, msg.delta)
      if (next === arrangement) return noCmd(model)
      return saveArrangementUpdate(model, next)
    }

    case "UpdatedSeqArrScene": {
      const arrangement = model.seq.arrangement
      if (arrangement.playing) return noCmd(model)
      const phrase = Number(msg.value)
      const next = seqArrangementSetPhrase(arrangement, msg.index, phrase)
      if (next.items === arrangement.items) {
        return noCmd({ ...model, seq: { ...model.seq, arrangement: next } })
      }
      return saveArrangementUpdate(model, next)
    }

    case "UpdatedSeqArrRepeats": {
      const arrangement = model.seq.arrangement
      if (arrangement.playing) return noCmd(model)
      const repeats = parseSeqArrangementRepeats(msg.value)
      if (repeats === null) {
        return noCmd({
          ...model,
          seq: {
            ...model.seq,
            arrangement: { ...arrangement, error: "repeats must be 1..32" },
          },
        })
      }
      const next = seqArrangementSetRepeats(arrangement, msg.index, repeats)
      if (next.items === arrangement.items) {
        return noCmd({ ...model, seq: { ...model.seq, arrangement: next } })
      }
      return saveArrangementUpdate(model, next)
    }

    case "UpdatedSeqArrLoop": {
      const arrangement = model.seq.arrangement
      if (arrangement.playing) return noCmd(model)
      const next = seqArrangementSetLoop(arrangement, msg.loop)
      if (next === arrangement) return noCmd(model)
      return saveArrangementUpdate(model, next)
    }

    case "ClickedSeqArrPlay": {
      const arrangement = model.seq.arrangement
      if (
        arrangement.playing ||
        arrangement.pending > 0 ||
        arrangement.items.length === 0 ||
        model.seq.record.recording
      ) {
        return noCmd(model)
      }
      return [
        {
          ...model,
          seq: { ...model.seq, arrangement: seqArrangementPlayRequested(arrangement) },
        },
        [{ _tag: "SeqArrangementPlay" }],
      ]
    }

    case "ClickedSeqArrStop": {
      const arrangement = model.seq.arrangement
      if (!arrangement.playing || arrangement.pending > 0) return noCmd(model)
      return [
        {
          ...model,
          seq: { ...model.seq, arrangement: seqArrangementStopRequested(arrangement) },
        },
        [{ _tag: "SeqArrangementStop" }],
      ]
    }

    case "SeqArrangementFetched": {
      if (model.seq.arrangement.pending > 0) return noCmd(model)
      return noCmd({
        ...model,
        seq: {
          ...model.seq,
          arrangement: applySeqArrangementView(model.seq.arrangement, msg.view),
        },
      })
    }

    case "SeqArrangementSaved": {
      return noCmd({
        ...model,
        seq: {
          ...model.seq,
          arrangement: seqArrangementSaveSucceeded(model.seq.arrangement, msg.view),
        },
      })
    }

    case "SeqArrangementPlayed": {
      const arrangement = seqArrangementPlayed(model.seq.arrangement, msg.view)
      const phrase = seqArrangementSelectedPhrase(msg.view)
      const targetScene =
        phrase !== null &&
        phrase !== model.seqScene &&
        (model.seq.scenes.length === 0 || model.seq.scenes.some((s) => s.index === phrase))
          ? phrase
          : null
      const nextSeq = {
        ...model.seq,
        arrangement,
        playing: msg.view.playing,
        step: 0,
        queuedScene: null,
        ...(targetScene !== null ? { scenesBusy: true, sceneLoading: true } : {}),
      }
      const cmds: CoreCmd[] =
        targetScene !== null ? [{ _tag: "SeqSceneLoad", index: targetScene }] : []
      return [
        {
          ...model,
          seqScene: targetScene ?? model.seqScene,
          seq: nextSeq,
        },
        cmds,
      ]
    }

    case "SeqArrangementStopped": {
      const arrangement = seqArrangementStopped(model.seq.arrangement, msg.view)
      return [
        {
          ...model,
          seq: {
            ...model.seq,
            arrangement,
            playing: false,
            step: 0,
            playSteps: [],
          },
        },
        [{ _tag: "FetchSeqScenes" }],
      ]
    }

    case "SeqArrangementPolled": {
      const current = model.seq.arrangement
      if (current.pending > 0) return noCmd(model)
      const arrangement = seqArrangementPolled(current, msg.view)
      const cmds: CoreCmd[] = []
      let nextSeq = { ...model.seq, arrangement }
      let seqScene = model.seqScene
      if (current.playing && !msg.view.playing) {
        nextSeq = { ...nextSeq, playing: false, step: 0, playSteps: [] }
        cmds.push({ _tag: "FetchSeqScenes" })
      } else if (msg.view.playing) {
        nextSeq = { ...nextSeq, playing: true }
      }
      const phrase = seqArrangementSelectedPhrase(msg.view)
      const canSelect =
        msg.view.playing &&
        phrase !== null &&
        (model.seq.scenes.length === 0 || model.seq.scenes.some((s) => s.index === phrase))
      if (canSelect && phrase !== null && phrase !== seqScene) {
        seqScene = phrase
        nextSeq = { ...nextSeq, scenesBusy: true, sceneLoading: true, queuedScene: null }
        cmds.push({ _tag: "SeqSceneLoad", index: phrase })
      }
      return [{ ...model, seqScene, seq: nextSeq }, cmds]
    }

    case "SeqArrangementActionFailed": {
      const arrangement = seqArrangementActionFailed(
        model.seq.arrangement,
        msg.operation,
        msg.message,
      )
      const next: AppModel = { ...model, seq: { ...model.seq, arrangement } }
      if (msg.operation !== "fetch" && arrangement.pending === 0) {
        return [next, [{ _tag: "FetchSeqArrangement" }]]
      }
      return noCmd(next)
    }

    case "SeqArrangementPollFailed": {
      return noCmd({
        ...model,
        seq: {
          ...model.seq,
          arrangement: seqArrangementPollFailed(model.seq.arrangement, msg.message),
        },
      })
    }

    // ---- sound: presets ----------------------------------------------------
    case "ClickedSoundPresetPrev":
    case "ClickedSoundPresetNext": {
      const deck = focusDeck(model)
      const syn = synthOf(deck)
      if (deck === null || syn === null) return noCmd(model)
      const step = msg._tag === "ClickedSoundPresetPrev" ? -1 : 1
      return [
        model,
        [{ _tag: "PresetStep", deckId: deck.id, synthName: syn.name, step }],
      ]
    }

    case "ClickedSoundPreset": {
      const deck = focusDeck(model)
      const syn = synthOf(deck)
      if (deck === null || syn === null) return noCmd(model)
      const st = model.sound.presets
      const sameTarget = st._tag !== "Idle" && st.deckId === deck.id && st.synthName === syn.name
      const bank = sameTarget ? st.bank : 0
      const cmds: CoreCmd[] = [
        {
          _tag: "ChooseSoundPreset",
          deckId: deck.id,
          synthName: syn.name,
          bank,
          index: msg.index,
        },
      ]
      if (sameTarget) {
        const preset = st.presets.find((p) => p.index === msg.index)
        if (preset !== undefined) {
          const bankName = bankLabelOf(st.banks, st.bank)
          cmds.push(recentPresetCmd(syn.name, bankName, preset.name))
        }
      }
      return [model, cmds]
    }

    case "ClickedSoundPresetRetry": {
      const deck = focusDeck(model)
      const syn = synthOf(deck)
      if (deck === null || syn === null) return noCmd(model)
      const st = model.sound.presets
      const base =
        st._tag !== "Idle" && st.deckId === deck.id && st.synthName === syn.name
          ? { banks: [...st.banks], presets: [...st.presets], bank: st.bank, query: st.query }
          : { banks: [], presets: [], bank: 0, query: "" }
      const next: AppModel = {
        ...model,
        sound: {
          ...model.sound,
          presets: { _tag: "Loading", deckId: deck.id, synthName: syn.name, ...base },
        },
      }
      return [next, [{ _tag: "LoadSoundPresets", deckId: deck.id, synthName: syn.name }]]
    }

    case "SelectedSoundBank": {
      const deck = focusDeck(model)
      const syn = synthOf(deck)
      if (deck === null || syn === null) return noCmd(model)
      const st = model.sound.presets
      if (st._tag === "Idle" || st.deckId !== deck.id || st.synthName !== syn.name) return noCmd(model)
      const next: AppModel = {
        ...model,
        sound: {
          ...model.sound,
          presets: {
            _tag: "Loading",
            deckId: deck.id,
            synthName: syn.name,
            banks: [...st.banks],
            presets: [...st.presets],
            bank: msg.bank,
            query: st.query,
          },
        },
      }
      return [
        next,
        [{ _tag: "LoadSoundBank", deckId: deck.id, synthName: syn.name, bank: msg.bank }],
      ]
    }

    case "UpdatedSoundPresetQuery": {
      const st = model.sound.presets
      if (st._tag === "Idle") return noCmd(model)
      return noCmd({
        ...model,
        sound: { ...model.sound, presets: { ...st, query: msg.query } },
      })
    }

    case "SoundPresetsLoaded": {
      const deck = focusDeck(model)
      const syn = synthOf(deck)
      if (deck === null || syn === null) return noCmd(model)
      if (deck.id !== msg.deckId || syn.name !== msg.synthName) return noCmd(model)
      const st = model.sound.presets
      const query =
        st._tag !== "Idle" && st.deckId === msg.deckId && st.synthName === msg.synthName ? st.query : ""
      return noCmd({
        ...model,
        sound: {
          ...model.sound,
          presets: {
            _tag: "Ready",
            deckId: msg.deckId,
            synthName: msg.synthName,
            banks: [...msg.banks],
            presets: [...msg.presets],
            bank: msg.bank,
            query,
          },
        },
      })
    }

    case "SoundPresetsFailed": {
      const deck = focusDeck(model)
      const syn = synthOf(deck)
      if (deck === null || syn === null) return noCmd(model)
      if (deck.id !== msg.deckId || syn.name !== msg.synthName) return noCmd(model)
      const st = model.sound.presets
      const base =
        st._tag !== "Idle" && st.deckId === msg.deckId && st.synthName === msg.synthName
          ? { banks: [...st.banks], presets: [...st.presets], bank: st.bank, query: st.query }
          : { banks: [], presets: [], bank: 0, query: "" }
      return noCmd({
        ...model,
        sound: {
          ...model.sound,
          presets: {
            _tag: "Failed",
            deckId: msg.deckId,
            synthName: msg.synthName,
            message: msg.message,
            ...base,
          },
        },
      })
    }

    case "SoundBankLoaded": {
      const deck = focusDeck(model)
      const syn = synthOf(deck)
      if (deck === null || syn === null) return noCmd(model)
      if (deck.id !== msg.deckId || syn.name !== msg.synthName) return noCmd(model)
      const st = model.sound.presets
      if (st._tag === "Idle") return noCmd(model)
      const same = st.deckId === msg.deckId && st.synthName === msg.synthName
      return noCmd({
        ...model,
        sound: {
          ...model.sound,
          presets: {
            _tag: "Ready",
            deckId: msg.deckId,
            synthName: msg.synthName,
            banks: same ? [...st.banks] : [],
            presets: [...msg.presets],
            bank: msg.bank,
            query: same ? st.query : "",
          },
        },
      })
    }

    case "SoundPresetChosen": {
      const applied = applyApiState(model, msg.state)
      const ensured = ensureResources(applied.model)
      return ensured
    }

    case "PresetStepped": {
      const applied = applyApiState(model, msg.state)
      const ensured = ensureResources(applied.model)
      const next = ensured[0]
      const deck = focusDeck(next)
      const syn = synthOf(deck)
      const preset = syn?.preset?.trim() ?? ""
      if (deck === null || syn === null || preset === "") return ensured
      const bank = bankLabelFor(next, deck.id, syn.name)
      return [next, [...ensured[1], recentPresetCmd(syn.name, bank, preset)]]
    }

    case "SoundPresetActionFailed": {
      const deck = focusDeck(model)
      const syn = synthOf(deck)
      const st = model.sound.presets
      if (st._tag === "Idle") return noCmd(withStatus(model, msg.message, "err"))
      const matchesTarget =
        st.deckId === msg.deckId &&
        st.synthName === msg.synthName &&
        (deck === null || (deck.id === msg.deckId && syn?.name === msg.synthName))
      if (!matchesTarget) return noCmd(withStatus(model, msg.message, "err"))
      return noCmd({
        ...withStatus(model, "ready", "ok"),
        sound: {
          ...model.sound,
          presets: {
            _tag: "Failed",
            deckId: msg.deckId,
            synthName: msg.synthName,
            message: msg.message,
            banks: [...st.banks],
            presets: [...st.presets],
            bank: st.bank,
            query: st.query,
          },
        },
      })
    }

    // ---- sound: engine picker ---------------------------------------------
    case "ClickedSoundChangeInstrument": {
      return beginEnginePicker(model)
    }

    case "ClickedSoundBackToPresets": {
      const next: AppModel = { ...model, sound: { ...model.sound, engineMode: "presets" } }
      return ensureResources(next)
    }

    case "UpdatedSoundEngineQuery": {
      return noCmd({ ...model, sound: { ...model.sound, engineQuery: msg.query } })
    }

    case "ClickedSoundEngine": {
      const deck = focusDeck(model)
      if (deck === null) return noCmd(model)
      return [
        { ...model, sound: { ...model.sound, engineError: null } },
        [{ _tag: "ChooseSoundEngine", deckId: deck.id, engineCode: msg.engineCode }],
      ]
    }

    case "ClickedRetrySoundEngines": {
      let next: AppModel = { ...model, sound: { ...model.sound, engineError: null } }
      const ensured = ensureEngineCatalog(next, true)
      return [ensured[0], ensured[1]]
    }

    case "SoundEngineChosen": {
      const applied = applyApiState(model, msg.state)
      let next: AppModel = {
        ...applied.model,
        selectedProcId: null,
        sound: {
          ...applied.model.sound,
          engineMode: "presets",
          engineError: null,
          presets: { _tag: "Idle" },
        },
      }
      const ensured = ensureResources(next)
      return ensured
    }

    case "SoundEngineActionFailed": {
      return noCmd({
        ...model,
        sound: { ...model.sound, engineError: msg.message },
      })
    }

    case "EngineCatalogLoaded": {
      return noCmd({
        ...model,
        engineCatalog: { _tag: "Ready", engines: [...msg.engines] },
      })
    }

    case "EngineCatalogFailed": {
      return noCmd({ ...model, engineCatalog: { _tag: "Failed", message: msg.message } })
    }

    case "ClickedRetryEngineCatalog": {
      return ensureEngineCatalog(model, true)
    }

    // ---- sound: FX ---------------------------------------------------------
    case "ClickedFxAdd": {
      let next: AppModel = {
        ...model,
        sound: {
          ...model.sound,
          fx: { ...model.sound.fx, add: { _tag: "Open", query: "" }, error: null },
        },
      }
      const ensured = ensureEngineCatalog(next)
      next = ensured[0]
      return [next, ensured[1]]
    }

    case "ClickedFxAddCancel": {
      if (model.sound.fx.add._tag === "Closed") return noCmd(model)
      return noCmd({
        ...model,
        sound: {
          ...model.sound,
          fx: { ...model.sound.fx, add: { _tag: "Closed" } },
        },
      })
    }

    case "UpdatedFxQuery": {
      if (model.sound.fx.add._tag === "Closed") return noCmd(model)
      return noCmd({
        ...model,
        sound: {
          ...model.sound,
          fx: { ...model.sound.fx, add: { _tag: "Open", query: msg.query } },
        },
      })
    }

    case "ClickedFxAddEngine": {
      const deck = decksOf(model).find((d) => d.id === msg.deckId)
      if (deck === undefined) return noCmd(model)
      const before = fxOf(deck).length
      return [
        {
          ...model,
          sound: {
            ...model.sound,
            fx: { ...model.sound.fx, busy: true, error: null },
          },
        },
        [
          {
            _tag: "AddFx",
            deckId: msg.deckId,
            engineCode: msg.engineCode,
            engineName: msg.engineName,
            before,
          },
        ],
      ]
    }

    case "FxAdded": {
      const applied = applyApiState(model, msg.state)
      let next: AppModel = applied.model
      const deck = decksOf(next).find((d) => d.id === msg.deckId)
      const success = deck !== undefined && fxOf(deck).length > msg.before
      const sound = next.sound
      next = {
        ...next,
        sound: {
          ...sound,
          fx: {
            ...sound.fx,
            busy: false,
            error: success ? null : `could not add ${msg.engineName} — see the Zynthian journal`,
            add: success ? { _tag: "Closed" } : sound.fx.add,
          },
        },
      }
      return noCmd(next)
    }

    case "ClickedFxRemove": {
      const fx = model.sound.fx
      const pendingRemove = fx.pendingRemove === msg.procId ? null : msg.procId
      return noCmd({
        ...model,
        sound: { ...model.sound, fx: { ...fx, pendingRemove } },
      })
    }

    case "ClickedFxRemoveCancel": {
      return noCmd({
        ...model,
        sound: { ...model.sound, fx: { ...model.sound.fx, pendingRemove: null } },
      })
    }

    case "ClickedFxRemoveConfirm": {
      const deck = decksOf(model).find((d) => d.id === msg.deckId)
      if (deck === undefined) return noCmd(model)
      const before = fxOf(deck).length
      return [
        {
          ...model,
          sound: {
            ...model.sound,
            fx: { ...model.sound.fx, busy: true, error: null, pendingRemove: null },
          },
        },
        [{ _tag: "RemoveFx", deckId: msg.deckId, procId: msg.procId, before }],
      ]
    }

    case "FxRemoved": {
      const applied = applyApiState(model, msg.state)
      let next: AppModel = applied.model
      const deck = decksOf(next).find((d) => d.id === msg.deckId)
      const failed = deck !== undefined && fxOf(deck).length >= msg.before
      next = {
        ...next,
        sound: {
          ...next.sound,
          fx: {
            ...next.sound.fx,
            busy: false,
            error: failed ? "could not remove the effect — see the Zynthian journal" : null,
            pendingRemove: null,
          },
        },
      }
      return noCmd(next)
    }

    case "FxActionFailed": {
      return noCmd({
        ...model,
        sound: {
          ...model.sound,
          fx: { ...model.sound.fx, busy: false, error: msg.message, pendingRemove: null },
        },
      })
    }

    case "ClickedFxParams": {
      let next: AppModel = {
        ...model,
        selectedProcId: msg.procId,
        sound: { ...model.sound, tab: "params" },
      }
      if (isCompact(next)) {
        return replaceSoundRoute(next, "params")
      }
      return noCmd(next)
    }

    // ---- device routing ----------------------------------------------------
    case "ClickedDeviceChip": {
      if (isLaunchpadName(msg.name) || isMpkName(msg.name)) {
        return noCmd({ ...model, browserOverlay: { _tag: "DeviceInfo", name: msg.name } })
      }
      const next: AppModel = {
        ...model,
        browserOverlay: { _tag: "DeviceRoute", name: msg.name },
        routes: { _tag: "Loading" },
        routeDrafts: [],
        routeDraftError: null,
      }
      return [next, [{ _tag: "FetchRoutes" }]]
    }

    case "UpdatedRouteLo":
    case "UpdatedRouteHi": {
      const dev = msg.dev
      const rules = routeRulesOf(model)
      const draft =
        routeDraftOf(model, dev) ?? defaultRouteDraft(dev, rules, decksOf(model))
      const zones = draft.zones.map((zone, i) => {
        if (i !== msg.zone) return zone
        return msg._tag === "UpdatedRouteLo"
          ? { ...zone, lo: msg.value }
          : { ...zone, hi: msg.value }
      })
      return noCmd(upsertRouteDraft(model, { dev, zones }))
    }

    case "SelectedRouteZoneDeck": {
      const rules = routeRulesOf(model)
      const draft =
        routeDraftOf(model, msg.dev) ?? defaultRouteDraft(msg.dev, rules, decksOf(model))
      const zones = draft.zones.map((zone, i) =>
        i === msg.zone ? { ...zone, chan: msg.chan } : zone,
      )
      return noCmd(upsertRouteDraft(model, { dev: msg.dev, zones }))
    }

    case "ClickedRouteAddZone": {
      const rules = routeRulesOf(model)
      const draft =
        routeDraftOf(model, msg.dev) ?? defaultRouteDraft(msg.dev, rules, decksOf(model))
      if (draft.zones.length >= MAX_ROUTE_ZONES) return noCmd(model)
      const zone = { lo: "0", hi: "127", chan: firstRoutingDeckChan(model) }
      return noCmd(upsertRouteDraft(model, { dev: msg.dev, zones: [...draft.zones, zone] }))
    }

    case "ClickedRouteRemoveZone": {
      const rules = routeRulesOf(model)
      const draft =
        routeDraftOf(model, msg.dev) ?? defaultRouteDraft(msg.dev, rules, decksOf(model))
      if (draft.zones.length <= 1) return noCmd(model)
      const zones = draft.zones.filter((_, i) => i !== msg.zone)
      return noCmd(upsertRouteDraft(model, { dev: msg.dev, zones }))
    }

    case "ClickedRouteApply": {
      const rules = routeRulesOf(model)
      const draft =
        routeDraftOf(model, msg.capture) ??
        defaultRouteDraft(msg.capture, rules, decksOf(model))
      const validation = validateRouteDraft(draft)
      if (!validation.ok) {
        return noCmd({ ...model, routeDraftError: validation.error })
      }
      const context = isCompact(model) && routeOf(model)._tag === "MoreDevice" ? "page" : "overlay"
      return [
        { ...model, routeDraftError: null },
        [
          {
            _tag: "ConfigureDeviceZones",
            deviceName: msg.deviceName,
            capture: msg.capture,
            zmip: msg.zmip,
            zones: [...validation.zones],
            context,
          },
        ],
      ]
    }

    case "SelectedDeviceRouteMode": {
      if (msg.mode._tag === "Zones") {
        const rules = routeRulesOf(model)
        const draft =
          routeDraftOf(model, msg.capture) ??
          defaultRouteDraft(msg.capture, rules, decksOf(model))
        return noCmd(upsertRouteDraft(model, draft))
      }
      const context = isCompact(model) && routeOf(model)._tag === "MoreDevice" ? "page" : "overlay"
      return [
        { ...model, routeDraftError: null },
        [
          {
            _tag: "ConfigureDevice",
            deviceName: msg.deviceName,
            capture: msg.capture,
            zmip: msg.zmip,
            mode: msg.mode,
            context,
          },
        ],
      ]
    }

    case "RoutesLoaded": {
      return noCmd({
        ...model,
        routes: { _tag: "Ready", rules: [...msg.rules] },
        routeDrafts: [...draftsFromRules(msg.rules)],
        routeDraftError: null,
      })
    }

    case "RoutesLoadFailed": {
      return noCmd({
        ...model,
        routes: { _tag: "Failed", message: msg.message },
        routeDraftError: msg.message,
      })
    }

    case "ClickedRetryRoutes": {
      return [
        { ...model, routes: { _tag: "Loading" }, routeDraftError: null },
        [{ _tag: "FetchRoutes" }],
      ]
    }

    case "DeviceConfigured": {
      const captureRules = rulesForDev(msg.rules, msg.capture)
      const draft =
        captureRules.length > 0
          ? { dev: msg.capture, zones: captureRules.map((r) => ({ lo: String(r.lo), hi: String(r.hi), chan: r.chan })) }
          : null
      let next: AppModel = {
        ...model,
        routes: { _tag: "Ready", rules: [...msg.rules] },
        routeDrafts: [
          ...model.routeDrafts.filter((d) => d.dev !== msg.capture),
          ...(draft === null ? [] : [draft]),
        ],
        routeDraftError: null,
        browserOverlay: msg.context === "overlay" ? { _tag: "Closed" } : model.browserOverlay,
      }
      if (msg.mode._tag === "Follow") {
        if (!next.devFollow.includes(msg.zmip)) {
          next = { ...next, devFollow: [...next.devFollow, msg.zmip] }
        }
      } else {
        next = { ...next, devFollow: next.devFollow.filter((z) => z !== msg.zmip) }
      }
      const cmds: CoreCmd[] = [makePref("devFollow", encodeDevFollow(next.devFollow))]
      if (msg.state !== null) {
        const applied = applyApiState(next, msg.state.zynthian, msg.state.devices)
        next = applied.model
      }
      return [next, cmds]
    }

    case "DeviceConfigureFailed": {
      return noCmd({
        ...withStatus(model, msg.message, "err"),
        routes: { _tag: "Failed", message: msg.message },
        routeDraftError: msg.message,
      })
    }

    // ---- snapshots / ZS3 ---------------------------------------------------
    case "ClickedCloseSnapshots": {
      return noCmd({ ...model, snapshot: { _tag: "Closed" } })
    }

    case "ClickedRetrySnapshots": {
      return [{ ...model, snapshot: { _tag: "Loading" } }, [{ _tag: "FetchSnapshots" }]]
    }

    case "SnapshotsFetched": {
      if (model.snapshot._tag !== "Loading") return noCmd(model)
      return noCmd({ ...model, snapshot: { _tag: "Open", state: initialSnapshotOpenState(msg.view) } })
    }

    case "SnapshotsFetchFailed": {
      if (model.snapshot._tag === "Loading") {
        return noCmd({ ...model, snapshot: { _tag: "Failed", message: msg.message } })
      }
      return noCmd(model)
    }

    case "UpdatedSnapshotSaveName": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      return noCmd({
        ...model,
        snapshot: {
          _tag: "Open",
          state: { ...model.snapshot.state, saveName: msg.value },
        },
      })
    }

    case "ClickedSnapshotSave": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      const validated = validateSnapshotName(state.saveName)
      if (!validated.ok) {
        return noCmd({
          ...model,
          snapshot: {
            _tag: "Open",
            state: { ...state, error: validated.error, notice: null },
          },
        })
      }
      const name = validated.name
      if (snapshotExists(state.view, name)) {
        return noCmd({
          ...model,
          snapshot: {
            _tag: "Open",
            state: {
              ...state,
              saveName: name,
              pending: { _tag: "Overwrite", name },
              error: null,
              notice: null,
            },
          },
        })
      }
      return [
        {
          ...model,
          snapshot: {
            _tag: "Open",
            state: {
              ...state,
              saveName: name,
              pending: { _tag: "None" },
              busy: "saving",
              error: null,
              notice: null,
            },
          },
        },
        [{ _tag: "SaveSnapshot", name, overwrite: false }],
      ]
    }

    case "ClickedSnapshotOverwriteConfirm": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      if (state.pending._tag !== "Overwrite") return noCmd(model)
      const name = state.pending.name
      return [
        {
          ...model,
          snapshot: {
            _tag: "Open",
            state: { ...state, pending: { _tag: "None" }, busy: "saving", error: null, notice: null },
          },
        },
        [{ _tag: "SaveSnapshot", name, overwrite: true }],
      ]
    }

    case "ClickedSnapshotCancelOverwrite": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      if (state.pending._tag !== "Overwrite") return noCmd(model)
      return noCmd({
        ...model,
        snapshot: {
          _tag: "Open",
          state: { ...state, pending: { _tag: "None" } },
        },
      })
    }

    case "ClickedSnapshotLoad": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      return noCmd({
        ...model,
        snapshot: {
          _tag: "Open",
          state: {
            ...state,
            pending: { _tag: "Load", name: msg.name },
            error: null,
            notice: null,
          },
        },
      })
    }

    case "ClickedSnapshotLoadCancel": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      if (state.pending._tag !== "Load") return noCmd(model)
      return noCmd({
        ...model,
        snapshot: { _tag: "Open", state: { ...state, pending: { _tag: "None" } } },
      })
    }

    case "ClickedSnapshotLoadConfirm": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      return [
        {
          ...model,
          snapshot: {
            _tag: "Open",
            state: {
              ...state,
              pending: { _tag: "None" },
              busy: "loading",
              error: null,
              notice: null,
            },
          },
        },
        [{ _tag: "LoadSnapshot", name: msg.name }],
      ]
    }

    case "UpdatedZs3Title": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      return noCmd({
        ...model,
        snapshot: {
          _tag: "Open",
          state: { ...model.snapshot.state, zs3Title: msg.value },
        },
      })
    }

    case "ClickedZs3Save": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      const title = state.zs3Title.trim()
      return [
        {
          ...model,
          snapshot: {
            _tag: "Open",
            state: { ...state, busy: "zs3_saving", error: null, notice: null },
          },
        },
        [{ _tag: "SaveZs3", title: title === "" ? null : title }],
      ]
    }

    case "ClickedZs3Load": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      return [
        {
          ...model,
          snapshot: {
            _tag: "Open",
            state: {
              ...model.snapshot.state,
              busy: "zs3_loading",
              error: null,
              notice: null,
            },
          },
        },
        [{ _tag: "LoadZs3", id: msg.id }],
      ]
    }

    case "ClickedZs3Step": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      return [
        {
          ...model,
          snapshot: {
            _tag: "Open",
            state: {
              ...model.snapshot.state,
              busy: "stepping",
              error: null,
              notice: null,
            },
          },
        },
        [{ _tag: "StepZs3", forward: msg.forward }],
      ]
    }

    case "SnapshotSaved": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      return noCmd({
        ...model,
        snapshot: {
          _tag: "Open",
          state: {
            ...state,
            view: msg.view,
            busy: "idle",
            error: null,
            notice: snapshotSavedNotice(msg.saved, state.saveName),
            saveName: "",
            pending: { _tag: "None" },
          },
        },
      })
    }

    case "SnapshotLoaded": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      const cleared = resetSoundAfterRestore(model.sound)
      const next: AppModel = {
        ...model,
        selectedProcId: null,
        sound: cleared,
        snapshot: {
          _tag: "Open",
          state: {
            ...state,
            view: msg.view,
            busy: "idle",
            error: null,
            notice: snapshotLoadedNotice(msg.loaded, msg.loaded),
            pending: { _tag: "None" },
          },
        },
      }
      return [next, [{ _tag: "RefreshAll", reason: "restore" }]]
    }

    case "Zs3Saved": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      return noCmd({
        ...model,
        snapshot: {
          _tag: "Open",
          state: {
            ...state,
            view: msg.view,
            busy: "idle",
            error: null,
            notice: zs3SavedNotice(msg.savedZs3, msg.title),
            zs3Title: "",
            pending: { _tag: "None" },
          },
        },
      })
    }

    case "Zs3Loaded": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      const title = zs3Title(msg.view, msg.requestedId)
      const cleared = resetSoundAfterRestore(model.sound)
      const next: AppModel = {
        ...model,
        selectedProcId: null,
        sound: cleared,
        snapshot: {
          _tag: "Open",
          state: {
            ...state,
            view: msg.view,
            busy: "idle",
            error: null,
            notice: `loaded ZS3 ${title}`,
            pending: { _tag: "None" },
          },
        },
      }
      return [next, [{ _tag: "RefreshAll", reason: "restore" }]]
    }

    case "Zs3Stepped": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      const resolvedNotice = msg.changed
        ? `loaded ZS3 ${zs3Title(msg.view, msg.loadedZs3 ?? msg.view.currentZs3 ?? "")}`
        : (msg.message ?? (msg.forward ? "no next ZS3" : "no previous ZS3"))
      const nextState: SnapshotOpenState = {
        ...state,
        view: msg.view,
        busy: "idle",
        error: null,
        notice: resolvedNotice,
        pending: { _tag: "None" },
      }
      let next: AppModel = { ...model, snapshot: { _tag: "Open", state: nextState } }
      if (msg.changed) {
        next = {
          ...next,
          selectedProcId: null,
          sound: resetSoundAfterRestore(next.sound),
        }
        return [next, [{ _tag: "RefreshAll", reason: "restore" }]]
      }
      return noCmd(next)
    }

    case "SnapshotActionFailed": {
      if (model.snapshot._tag !== "Open") return noCmd(model)
      const state = model.snapshot.state
      return noCmd({
        ...model,
        snapshot: {
          _tag: "Open",
          state: {
            ...state,
            busy: "idle",
            error: msg.message,
            notice: null,
            pending: { _tag: "None" },
          },
        },
      })
    }

    // ---- setlist -----------------------------------------------------------
    case "ClickedSetlistButton": {
      if (model.setlistOpen) return noCmd({ ...model, setlistOpen: false })
      if (model.setlist._tag === "Closed" || model.setlist._tag === "Failed") {
        return [
          { ...model, setlistOpen: true, setlist: { _tag: "Loading" } },
          [{ _tag: "FetchSetlist" }],
        ]
      }
      return noCmd({ ...model, setlistOpen: true })
    }

    case "ClickedCloseSetlist": {
      return model.setlistOpen ? noCmd({ ...model, setlistOpen: false }) : noCmd(model)
    }

    case "ClickedRefreshSetlist": {
      return [{ ...model, setlist: { _tag: "Loading" } }, [{ _tag: "FetchSetlist" }]]
    }

    case "SetlistFetched": {
      if (model.setlist._tag !== "Loading") return noCmd(model)
      return noCmd({ ...model, setlist: initialSetlistReady(msg.view) })
    }

    case "SetlistFetchFailed": {
      if (model.setlist._tag !== "Loading") return noCmd(model)
      return noCmd({ ...model, setlist: { _tag: "Failed", message: msg.message } })
    }

    case "UpdatedSetlistSnapshotChoice": {
      if (model.setlist._tag !== "Ready") return noCmd(model)
      return noCmd({ ...model, setlist: { ...model.setlist, snapshotChoice: msg.value } })
    }

    case "UpdatedSetlistZs3Choice": {
      if (model.setlist._tag !== "Ready") return noCmd(model)
      return noCmd({ ...model, setlist: { ...model.setlist, zs3Choice: msg.value } })
    }

    case "ClickedSetlistAddSnapshot": {
      if (model.setlist._tag !== "Ready" || model.setlist.busy) return noCmd(model)
      const snapshot = setlistSnapshotChoice(model.setlist)
      if (snapshot === "") {
        return noCmd({
          ...model,
          setlist: { ...model.setlist, error: "no snapshot available to add", notice: null },
        })
      }
      return [
        { ...model, setlist: { ...model.setlist, busy: true, error: null, notice: null } },
        [{ _tag: "SetlistAdd", target: { _tag: "Snapshot", snapshot } }],
      ]
    }

    case "ClickedSetlistAddZs3": {
      if (model.setlist._tag !== "Ready" || model.setlist.busy) return noCmd(model)
      const zs3Id = setlistZs3Choice(model.setlist)
      if (zs3Id === "") {
        return noCmd({
          ...model,
          setlist: { ...model.setlist, error: "no ZS3 in the current snapshot", notice: null },
        })
      }
      return [
        { ...model, setlist: { ...model.setlist, busy: true, error: null, notice: null } },
        [{ _tag: "SetlistAdd", target: { _tag: "Zs3", zs3Id } }],
      ]
    }

    case "ClickedSetlistRemove": {
      if (model.setlist._tag !== "Ready" || model.setlist.busy) return noCmd(model)
      return [
        { ...model, setlist: { ...model.setlist, busy: true, error: null, notice: null } },
        [{ _tag: "SetlistRemove", id: msg.id }],
      ]
    }

    case "ClickedSetlistMove": {
      if (model.setlist._tag !== "Ready" || model.setlist.busy) return noCmd(model)
      if (msg.delta === 0) return noCmd(model)
      return [
        { ...model, setlist: { ...model.setlist, busy: true, error: null, notice: null } },
        [{ _tag: "SetlistMove", id: msg.id, delta: msg.delta }],
      ]
    }

    case "ClickedSetlistLoad": {
      if (model.setlist._tag !== "Ready" || model.setlist.busy) return noCmd(model)
      return [
        { ...model, setlist: { ...model.setlist, busy: true, error: null, notice: null } },
        [{ _tag: "SetlistLoad", id: msg.id }],
      ]
    }

    case "ClickedSetlistStep": {
      if (model.setlist._tag !== "Ready" || model.setlist.busy) return noCmd(model)
      if (model.setlist.view.items.length === 0) return noCmd(model)
      return [
        { ...model, setlist: { ...model.setlist, busy: true, error: null, notice: null } },
        [{ _tag: "SetlistStep", forward: msg.forward }],
      ]
    }

    case "SetlistAdded": {
      if (model.setlist._tag !== "Ready") return noCmd(model)
      return noCmd({
        ...model,
        setlist: {
          ...model.setlist,
          view: msg.view,
          busy: false,
          error: null,
          notice: setlistAddedNotice(msg.item),
        },
      })
    }

    case "SetlistRemoved": {
      if (model.setlist._tag !== "Ready") return noCmd(model)
      return noCmd({
        ...model,
        setlist: {
          ...model.setlist,
          view: msg.view,
          busy: false,
          error: null,
          notice: setlistRemovedNotice(msg.item),
        },
      })
    }

    case "SetlistMoved": {
      if (model.setlist._tag !== "Ready") return noCmd(model)
      return noCmd({
        ...model,
        setlist: {
          ...model.setlist,
          view: msg.view,
          busy: false,
          error: null,
          notice: setlistMovedNotice(msg.item),
        },
      })
    }

    case "SetlistLoaded": {
      if (model.setlist._tag !== "Ready") return noCmd(model)
      const next: AppModel = {
        ...model,
        selectedProcId: null,
        sound: resetSoundAfterRestore(model.sound),
        setlist: {
          ...model.setlist,
          view: msg.view,
          busy: false,
          error: null,
          notice: setlistLoadedNotice(msg.item),
          snapshotChoice: "",
          zs3Choice: "",
        },
      }
      if (!msg.changed) return noCmd(next)
      return [next, [{ _tag: "RefreshAll", reason: "restore" }]]
    }

    case "SetlistStepped": {
      if (model.setlist._tag !== "Ready") return noCmd(model)
      const next: AppModel = {
        ...model,
        setlist: {
          ...model.setlist,
          view: msg.view,
          busy: false,
          error: null,
          notice: setlistStepNotice(msg.item, msg.changed, msg.forward),
        },
      }
      if (!msg.changed) return noCmd(next)
      return [
        {
          ...next,
          selectedProcId: null,
          sound: resetSoundAfterRestore(next.sound),
        },
        [{ _tag: "RefreshAll", reason: "restore" }],
      ]
    }

    case "SetlistActionFailed": {
      if (model.setlist._tag !== "Ready") return noCmd(model)
      return noCmd({
        ...model,
        setlist: { ...model.setlist, busy: false, error: msg.message, notice: null },
      })
    }

    case "BackendRefreshed": {
      let next = model
      if (msg.state !== null) {
        const applied = applyApiState(next, msg.state.zynthian, msg.state.devices)
        next = applied.model
        if (!next.online) next = { ...next, online: true }
        if (next.status.tone === "err" && next.status.text === "box unreachable") {
          next = withStatus(next, next.midiConnected ? "ready" : "connecting…", next.midiConnected ? "ok" : "neutral")
        }
      }
      if (msg.seq !== null) {
        next = { ...next, seq: seqPollState(next.seq, msg.seq, decksOf(next), next.seqScene) }
      }
      if (msg.lp !== null) next = applyLp(next, msg.lp)
      const ensured = ensureResources(next)
      return ensured
    }
  }
}

export const initialUpdate = (props: InitialProps): { readonly model: AppModel; readonly commands: ReadonlyArray<CoreCmd> } => {
  const model = EMPTY_MODEL(props)
  return {
    model,
    commands: [{ _tag: "Bootstrap" }, { _tag: "ControlFollow", on: model.followFocus, zmip: null }],
  }
}
