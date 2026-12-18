// Domain model for the Zynthian instrument UI.
//
// Everything the UI renders or decides from is plain, serializable data described
// by Effect Schema. Illegal states (e.g. a closed sheet holding an edit draft, a
// monitor that is "off" while still owning audio resources, mutually exclusive
// dialogs) are represented by tagged unions instead of nullable flags. All
// transitions live in `web/core` as pure functions and are tested there.

import { Schema } from "effect"
import { UiSchema } from "effect/ui"

// ---------------------------------------------------------------------------
// Primitive vocabularies

export const SCALE_ORDER = [
  "minor pentatonic",
  "major pentatonic",
  "minor",
  "major",
  "dorian",
  "chromatic",
] as const
export const ScaleName = Schema.Literals(SCALE_ORDER)
export type ScaleName = typeof ScaleName.Type

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const

export const PadMode = Schema.Literals(["stepper", "notes", "roll", "setlist"])
export type PadMode = typeof PadMode.Type
export const PadModeValues = PadMode.literals
export const MixFn = Schema.Literals(["none", "volume", "pan", "sendA", "sendB", "stop", "mute", "solo", "arm"])
export type MixFn = typeof MixFn.Type
export const MixFnValues = MixFn.literals
export const Surface = Schema.Literals(["keys", "pads"])
export type Surface = typeof Surface.Type
export const SeqView = Schema.Literals(["steps", "roll"])
export type SeqView = typeof SeqView.Type
export const MTab = Schema.Literals(["play", "sound", "seq", "mix", "more"])
export type MTab = typeof MTab.Type
export const SoundTab = Schema.Literals(["presets", "params", "fx"])
export type SoundTab = typeof SoundTab.Type
export const SoundEngineMode = Schema.Literals(["presets", "engines"])
export type SoundEngineMode = typeof SoundEngineMode.Type
export const RackPage = Schema.Literals(["Main", "Env", "All"])
export type RackPage = typeof RackPage.Type
export const MonitorMode = Schema.Literals(["auto", "low", "balanced", "safe"])
export type MonitorMode = typeof MonitorMode.Type
export const SheetKind = Schema.Literals(["decks", "monitor", "lphelp"])
export type SheetKind = typeof SheetKind.Type
export const MorePage = Schema.Literals(["setlist", "snapshots", "screen", "devices", "about"])
export type MorePage = typeof MorePage.Type
export const SnapshotBusy = Schema.Literals(["idle", "saving", "loading", "zs3_saving", "zs3_loading", "stepping"])
export type SnapshotBusy = typeof SnapshotBusy.Type
export const PrefKey = Schema.Literals([
  "focusDeck",
  "rackPage",
  "octave",
  "surface",
  "seqView",
  "followFocus",
  "devFollow",
  "monitorMode",
  "monitorSink",
  "seqRollVelocity",
  "seqRollDuration",
  "seqRollZoom",
])
export type PrefKey = typeof PrefKey.Type

export const StatusTone = Schema.Literals(["neutral", "ok", "err"])
export type StatusTone = typeof StatusTone.Type
export const StatusState = Schema.Struct({ text: Schema.String, tone: StatusTone })
export type StatusState = typeof StatusState.Type
export const Viewport = Schema.Struct({ width: Schema.Number, height: Schema.Number })
export type Viewport = typeof Viewport.Type

// ---------------------------------------------------------------------------
// Health / diagnostics

export const HealthLevel = Schema.Literals(["ok", "warn", "fail"])
export type HealthLevel = typeof HealthLevel.Type

export const HealthCheck = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  level: HealthLevel,
  detail: Schema.String,
})
export type HealthCheck = typeof HealthCheck.Type

export const HealthReport = Schema.Struct({
  ok: Schema.Boolean,
  summary: Schema.String,
  ts: Schema.Int,
  checks: Schema.Array(HealthCheck),
})
export type HealthReport = typeof HealthReport.Type

export const HealthState = UiSchema.TaggedEnum({
  Idle: {},
  Loading: {},
  Ready: { report: HealthReport },
  Failed: { message: Schema.String },
})
export type HealthState = typeof HealthState.Type

// ---------------------------------------------------------------------------
// Backup & restore (health overlay panel)

export const BackupPhase = Schema.Literals(["idle", "reading", "confirming", "restoring", "done", "error"])
export type BackupPhase = typeof BackupPhase.Type

/** Client-side summary of a chosen backup file (the server re-validates). */
export const BackupSummary = Schema.Struct({
  createdAt: Schema.NullOr(Schema.Int),
  files: Schema.Array(Schema.String),
})
export type BackupSummary = typeof BackupSummary.Type

export const BackupState = Schema.Struct({
  fileName: Schema.NullOr(Schema.String),
  fileSize: Schema.NullOr(Schema.Int),
  phase: BackupPhase,
  summary: Schema.NullOr(BackupSummary),
  message: Schema.NullOr(Schema.String),
  restored: Schema.Array(Schema.String),
  restartRequired: Schema.Array(Schema.String),
})
export type BackupState = typeof BackupState.Type

export const EMPTY_BACKUP: BackupState = {
  fileName: null,
  fileSize: null,
  phase: "idle",
  summary: null,
  message: null,
  restored: [],
  restartRequired: [],
}

// ---------------------------------------------------------------------------
// Zynthian / server data (canonical shape; raw API payloads are normalized)

export const MixerData = Schema.Struct({
  level: Schema.Number,
  balance: Schema.Number,
  mute: Schema.Boolean,
  solo: Schema.Boolean,
})
export type MixerData = typeof MixerData.Type

export const Controller = Schema.Struct({
  symbol: Schema.String,
  name: Schema.String,
  value: Schema.Number,
  min: Schema.Number,
  max: Schema.Number,
  default: Schema.NullOr(Schema.Number),
  toggle: Schema.Boolean,
  labels: Schema.NullOr(Schema.Array(Schema.String)),
  group: Schema.NullOr(Schema.String),
})
export type Controller = typeof Controller.Type

export const Processor = Schema.Struct({
  id: Schema.Int,
  kind: Schema.String,
  name: Schema.String,
  slot: Schema.NullOr(Schema.Int),
  engCode: Schema.NullOr(Schema.String),
  preset: Schema.NullOr(Schema.String),
  bypassed: Schema.Boolean,
  controllers: Schema.Array(Controller),
})
export type Processor = typeof Processor.Type

export const Deck = Schema.Struct({
  id: Schema.Int,
  midiChan: Schema.NullOr(Schema.Int),
  title: Schema.NullOr(Schema.String),
  processors: Schema.Array(Processor),
  mixer: MixerData,
})
export type Deck = typeof Deck.Type

export const ZynthDevice = Schema.Struct({
  zmip: Schema.Int,
  name: Schema.NullOr(Schema.String),
  uid: Schema.NullOr(Schema.String),
})
export type ZynthDevice = typeof ZynthDevice.Type

export const ZynthianState = Schema.Struct({
  chains: Schema.Array(Deck),
  devices: Schema.Array(ZynthDevice),
  /** Server snapshot timestamp (`zynthian.ts`, unix seconds); 0 when absent. */
  ts: Schema.Number,
  /** Zynthian's active chain (`active_chain_id`); null when the box has none. */
  activeChainId: Schema.NullOr(Schema.Int),
})
export type ZynthianState = typeof ZynthianState.Type

export const BridgeDevice = Schema.Struct({
  index: Schema.Int,
  name: Schema.String,
  aliases: Schema.Array(Schema.String),
})
export type BridgeDevice = typeof BridgeDevice.Type

export const ApiState = Schema.Struct({
  midiSlot: Schema.NullOr(Schema.String),
  audioListeners: Schema.Int,
  devices: Schema.Array(BridgeDevice),
  ports: Schema.Array(Schema.String),
  zynthian: ZynthianState,
})
export type ApiState = typeof ApiState.Type

export const EngineInfo = Schema.Struct({
  code: Schema.String,
  name: Schema.String,
  cat: Schema.String,
  type: Schema.String,
})
export type EngineInfo = typeof EngineInfo.Type

export const BankInfo = Schema.Struct({ index: Schema.Int, name: Schema.String })
export type BankInfo = typeof BankInfo.Type
export const PresetInfo = Schema.Struct({ index: Schema.Int, name: Schema.String })
export type PresetInfo = typeof PresetInfo.Type

export const Catalog = Schema.Struct({
  engines: Schema.Array(EngineInfo),
  banks: Schema.Array(BankInfo),
  presets: Schema.Array(PresetInfo),
})
export type Catalog = typeof Catalog.Type

export const RouteZone = Schema.Struct({
  lo: Schema.Int,
  hi: Schema.Int,
  chan: Schema.Int,
})
export type RouteZone = typeof RouteZone.Type

export const RouteRule = Schema.Struct({
  dev: Schema.Int,
  lo: Schema.Int,
  hi: Schema.Int,
  chan: Schema.Int,
})
export type RouteRule = typeof RouteRule.Type

export const RouteZoneDraft = Schema.Struct({
  lo: Schema.String,
  hi: Schema.String,
  chan: Schema.Int,
})
export type RouteZoneDraft = typeof RouteZoneDraft.Type

export const RouteDraft = Schema.Struct({
  dev: Schema.Int,
  zones: Schema.Array(RouteZoneDraft),
})
export type RouteDraft = typeof RouteDraft.Type

export const DeviceRouteMode = UiSchema.TaggedEnum({
  Native: {},
  Follow: {},
  Zones: {},
})
export type DeviceRouteMode = typeof DeviceRouteMode.Type

// Preset favorites / recents (`GET /api/favorites`), keyed by
// case-sensitive engine/bank/preset.
export const FavoritePreset = Schema.Struct({
  engine: Schema.String,
  bank: Schema.String,
  preset: Schema.String,
  name: Schema.String,
})
export type FavoritePreset = typeof FavoritePreset.Type

export const FavoritesView = Schema.Struct({
  favorites: Schema.Array(FavoritePreset),
  recents: Schema.Array(FavoritePreset),
})
export type FavoritesView = typeof FavoritesView.Type

export const FavoritesState = Schema.Struct({
  loaded: Schema.Boolean,
  favorites: Schema.Array(FavoritePreset),
  recents: Schema.Array(FavoritePreset),
  error: Schema.NullOr(Schema.String),
  pending: Schema.Boolean,
})
export type FavoritesState = typeof FavoritesState.Type

export const FavoriteFilter = Schema.Literals(["all", "favorites"])
export type FavoriteFilter = typeof FavoriteFilter.Type

// ---------------------------------------------------------------------------
// Launchpad mirror state (`GET /api/lp/state`)

export const LpLeds = Schema.Struct({
  grid: Schema.Array(Schema.Number),
  top: Schema.Array(Schema.Number),
  right: Schema.Array(Schema.Number),
})
export type LpLeds = typeof LpLeds.Type

export const LpDeviceState = Schema.Struct({
  name: Schema.String,
  capture: Schema.Int,
  zmip: Schema.NullOr(Schema.Int),
  kind: Schema.String,
})
export type LpDeviceState = typeof LpDeviceState.Type

export const LpDeckState = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  chan: Schema.NullOr(Schema.Int),
  level: Schema.Number,
  balance: Schema.Number,
  mute: Schema.Boolean,
  solo: Schema.Boolean,
})
export type LpDeckState = typeof LpDeckState.Type

export const LpSetlistItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
})
export type LpSetlistItem = typeof LpSetlistItem.Type

export const LpState = Schema.Struct({
  ok: Schema.Boolean,
  padMode: PadMode,
  mixFn: MixFn,
  armedDeck: Schema.NullOr(Schema.Int),
  armedChan: Schema.Int,
  armedTitle: Schema.NullOr(Schema.String),
  padPage: Schema.Int,
  rollBase: Schema.Int,
  octave: Schema.Int,
  root: Schema.Int,
  scale: ScaleName,
  playing: Schema.Boolean,
  step: Schema.Int,
  devices: Schema.Array(LpDeviceState),
  decks: Schema.Array(LpDeckState),
  leds: LpLeds,
  programmer: Schema.Boolean,
  setlistPage: Schema.Int,
  setlistActiveId: Schema.NullOr(Schema.String),
  setlistItems: Schema.Array(LpSetlistItem),
})
export type LpState = typeof LpState.Type

export const EMPTY_LP: LpState = {
  ok: false,
  padMode: "stepper",
  mixFn: "none",
  armedDeck: null,
  armedChan: 0,
  armedTitle: null,
  padPage: 0,
  rollBase: 48,
  octave: 48,
  root: 0,
  scale: "minor pentatonic",
  playing: false,
  step: 0,
  devices: [],
  decks: [],
  leds: { grid: [], top: [], right: [] },
  programmer: false,
  setlistPage: 0,
  setlistActiveId: null,
  setlistItems: [],
}

// ---------------------------------------------------------------------------
// MPK mini play profile state (`GET /api/mpk/state`)

export const MPK_KNOB_COUNT = 8

export const MPK_KNOB_ACTIONS = [
  "none",
  "presets",
  "focusDeck",
  "rack1",
  "rack2",
  "rack3",
  "rack4",
  "rack5",
  "rack6",
  "rack7",
  "rack8",
  "level",
  "balance",
] as const
export const MpkKnobAction = Schema.Literals(MPK_KNOB_ACTIONS)
export type MpkKnobAction = typeof MpkKnobAction.Type

export const MPK_DEFAULT_KNOB_ACTIONS: ReadonlyArray<MpkKnobAction> = [
  "presets",
  "focusDeck",
  "rack1",
  "rack2",
  "rack3",
  "rack4",
  "level",
  "balance",
]

export const MpkKind = Schema.Literals(["gen1", "mk3"])
export type MpkKind = typeof MpkKind.Type

export const MpkDeviceState = Schema.Struct({
  name: Schema.String,
  capture: Schema.Int,
  zmip: Schema.NullOr(Schema.Int),
  kind: MpkKind,
  ccs: Schema.Array(Schema.Int),
})
export type MpkDeviceState = typeof MpkDeviceState.Type

export const MpkDeckSummary = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  chan: Schema.NullOr(Schema.Int),
  engine: Schema.String,
  bank: Schema.NullOr(Schema.String),
  preset: Schema.NullOr(Schema.String),
  focused: Schema.Boolean,
})
export type MpkDeckSummary = typeof MpkDeckSummary.Type

export const MpkState = Schema.Struct({
  ok: Schema.Boolean,
  /** Monotonic view revision from `mpk.rs`; 0 for legacy payloads. */
  rev: Schema.Int,
  devices: Schema.Array(MpkDeviceState),
  owned: Schema.Boolean,
  keysChan: Schema.NullOr(Schema.Int),
  padsChan: Schema.NullOr(Schema.Int),
  keysTarget: Schema.Int,
  padsTarget: Schema.Int,
  keysTitle: Schema.NullOr(Schema.String),
  padsTitle: Schema.NullOr(Schema.String),
  focusedDeck: Schema.NullOr(Schema.Int),
  focusedTitle: Schema.NullOr(Schema.String),
  focusedChan: Schema.NullOr(Schema.Int),
  focusedEngine: Schema.NullOr(Schema.String),
  focusedBank: Schema.NullOr(Schema.String),
  focusedPreset: Schema.NullOr(Schema.String),
  knobActions: Schema.Array(MpkKnobAction),
  knobCcs: Schema.Array(Schema.Int),
  knobValues: Schema.Array(Schema.NullOr(Schema.Int)),
  lastAction: Schema.NullOr(Schema.String),
  decks: Schema.Array(MpkDeckSummary),
})
export type MpkState = typeof MpkState.Type

export const EMPTY_MPK: MpkState = {
  ok: false,
  rev: 0,
  devices: [],
  owned: false,
  keysChan: null,
  padsChan: null,
  keysTarget: 0,
  padsTarget: 0,
  keysTitle: null,
  padsTitle: null,
  focusedDeck: null,
  focusedTitle: null,
  focusedChan: null,
  focusedEngine: null,
  focusedBank: null,
  focusedPreset: null,
  knobActions: [...MPK_DEFAULT_KNOB_ACTIONS],
  knobCcs: [48, 49, 50, 51, 52, 53, 54, 55],
  knobValues: [null, null, null, null, null, null, null, null],
  lastAction: null,
  decks: [],
}

// ---------------------------------------------------------------------------
// Sequencer (engine-backed)

export const SeqNote = Schema.Struct({
  step: Schema.Int,
  note: Schema.Int,
  velocity: Schema.Int,
  duration: Schema.Number,
  /** Sub-step start offset in [0, 1] (fraction of an engine step). */
  offset: Schema.optional(Schema.Number),
})
export type SeqNote = typeof SeqNote.Type

export const SeqDeckState = Schema.Struct({
  chan: Schema.Int,
  scene: Schema.Int,
  phrase: Schema.Int,
  sequence: Schema.Int,
  track: Schema.Int,
  pattern: Schema.NullOr(Schema.Int),
  beats: Schema.Int,
  steps: Schema.Int,
  stepsPerBeat: Schema.Int,
  clocksPerStep: Schema.Int,
  playState: Schema.Int,
  playStep: Schema.Int,
  notes: Schema.Array(SeqNote),
})
export type SeqDeckState = typeof SeqDeckState.Type

export const SeqState = Schema.Struct({
  ok: Schema.Boolean,
  /** Monotonic snapshot revision (stale pushes are ignored). */
  rev: Schema.optional(Schema.Number),
  scene: Schema.Int,
  phrase: Schema.Int,
  tempo: Schema.Number,
  bpb: Schema.Int,
  beat: Schema.Int,
  playing: Schema.Boolean,
  playingSequences: Schema.Int,
  step: Schema.Int,
  decks: Schema.Array(SeqDeckState),
})
export type SeqState = typeof SeqState.Type

export const SeqPlayheadDeck = Schema.Struct({
  chan: Schema.Int,
  playState: Schema.Int,
  playStep: Schema.Int,
  /** Fractional engine step position for the client-side playhead clock. */
  position: Schema.Number,
})
export type SeqPlayheadDeck = typeof SeqPlayheadDeck.Type

export const SeqPlayhead = Schema.Struct({
  ok: Schema.Boolean,
  rev: Schema.optional(Schema.Number),
  beat: Schema.Int,
  playing: Schema.Boolean,
  playingSequences: Schema.Int,
  step: Schema.Int,
  position: Schema.Number,
  tempo: Schema.Number,
  bpb: Schema.Int,
  stepsPerBeat: Schema.Int,
  decks: Schema.Array(SeqPlayheadDeck),
})
export type SeqPlayhead = typeof SeqPlayhead.Type

/** Per-deck client-side playhead anchor: fractional step at clock.atMs. */
export const SeqClockAnchor = Schema.Struct({
  chan: Schema.Int,
  step: Schema.Number,
  len: Schema.Int,
})
export type SeqClockAnchor = typeof SeqClockAnchor.Type

/** Client-side transport clock used to animate the playhead smoothly and to
 * quantize client-recorded keyboard notes against the same timeline. */
export const SeqClock = Schema.Struct({
  playing: Schema.Boolean,
  synced: Schema.Boolean,
  atMs: Schema.Number,
  stepMs: Schema.Number,
  anchors: Schema.Array(SeqClockAnchor),
  length: Schema.Int,
})
export type SeqClock = typeof SeqClock.Type

export const EMPTY_SEQ_CLOCK: SeqClock = {
  playing: false,
  synced: false,
  atMs: 0,
  stepMs: 125,
  anchors: [],
  length: 16,
}

export const SeqSceneSummary = Schema.Struct({
  index: Schema.Int,
  name: Schema.String,
  playing: Schema.Boolean,
})
export type SeqSceneSummary = typeof SeqSceneSummary.Type

export const SeqScenesView = Schema.Struct({
  scenes: Schema.Array(SeqSceneSummary),
  active: Schema.Int,
})
export type SeqScenesView = typeof SeqScenesView.Type

export const SeqTiming = Schema.Struct({
  metronomeMode: Schema.Int,
  metronomeVolume: Schema.Number,
  swingAmount: Schema.Number,
  swingDiv: Schema.Int,
  quantize: Schema.Int,
})
export type SeqTiming = typeof SeqTiming.Type

export const DEFAULT_SEQ_TIMING: SeqTiming = {
  metronomeMode: 0,
  metronomeVolume: 1,
  swingAmount: 0,
  swingDiv: 4,
  quantize: 0,
}

export const SeqTimingField = Schema.Literals([
  "metronomeMode",
  "metronomeVolume",
  "swingAmount",
  "swingDiv",
  "quantize",
])
export type SeqTimingField = typeof SeqTimingField.Type

export const SeqTimingDrafts = Schema.Struct({
  metronomeMode: Schema.NullOr(Schema.String),
  metronomeVolume: Schema.NullOr(Schema.String),
  swingAmount: Schema.NullOr(Schema.String),
  swingDiv: Schema.NullOr(Schema.String),
  quantize: Schema.NullOr(Schema.String),
})
export type SeqTimingDrafts = typeof SeqTimingDrafts.Type

export const EMPTY_SEQ_TIMING_DRAFTS: SeqTimingDrafts = {
  metronomeMode: null,
  metronomeVolume: null,
  swingAmount: null,
  swingDiv: null,
  quantize: null,
}

// ---- server-side MIDI recording ------------------------------------------

/** One quantized take-preview note reported while recording. */
export const SeqRecordNote = Schema.Struct({
  chan: Schema.Int,
  step: Schema.Int,
  note: Schema.Int,
  velocity: Schema.Int,
  duration: Schema.Number,
  offset: Schema.optional(Schema.Number),
})
export type SeqRecordNote = typeof SeqRecordNote.Type

/** Status object returned by `GET/POST /api/seq/record` (camelCase wire shape). */
export const SeqRecordStatus = Schema.Struct({
  recording: Schema.Boolean,
  phrase: Schema.Int,
  chan: Schema.NullOr(Schema.Int),
  countIn: Schema.Int,
  quantize: Schema.Number,
  replace: Schema.Boolean,
  recorded: Schema.Int,
  elapsedSecs: Schema.Number,
  /** Quantized notes captured so far in the active take (live roll preview). */
  notes: Schema.Array(SeqRecordNote),
})
export type SeqRecordStatus = typeof SeqRecordStatus.Type

export const DEFAULT_SEQ_RECORD_STATUS: SeqRecordStatus = {
  recording: false,
  phrase: 0,
  chan: null,
  countIn: 0,
  quantize: 1,
  replace: false,
  recorded: 0,
  elapsedSecs: 0,
  notes: [],
}

/** Browser note held during a client-captured take (preview + completion). */
export const SeqClientHeldNote = Schema.Struct({
  chan: Schema.Int,
  note: Schema.Int,
  velocity: Schema.Int,
  rawStart: Schema.Number,
  step: Schema.Int,
  offset: Schema.Number,
  duration: Schema.Number,
  startedAtMs: Schema.Number,
})
export type SeqClientHeldNote = typeof SeqClientHeldNote.Type

/** UI state for the recorder controls (`pending` counts in-flight actions). */
export const SeqRecordState = Schema.Struct({
  recording: Schema.Boolean,
  phrase: Schema.Int,
  chan: Schema.NullOr(Schema.Int),
  countIn: Schema.Int,
  quantize: Schema.Number,
  replace: Schema.Boolean,
  recorded: Schema.Int,
  elapsedSecs: Schema.Number,
  /** Server-reported live preview (hardware/routed captures). */
  notes: Schema.Array(SeqRecordNote),
  /** True while this browser records its own keyboard notes client-side. */
  clientCapture: Schema.Boolean,
  /** Completed quantized browser notes for the active take. */
  clientNotes: Schema.Array(SeqRecordNote),
  /** Currently held browser notes (provisional preview). */
  held: Schema.Array(SeqClientHeldNote),
  /** Client receipt timestamp used for count-in gating. */
  takeStartedAtMs: Schema.Number,
  pending: Schema.Int,
  error: Schema.NullOr(Schema.String),
})
export type SeqRecordState = typeof SeqRecordState.Type

export const EMPTY_SEQ_RECORD: SeqRecordState = {
  recording: false,
  phrase: 0,
  chan: null,
  countIn: 0,
  quantize: 1,
  replace: false,
  recorded: 0,
  elapsedSecs: 0,
  notes: [],
  clientCapture: false,
  clientNotes: [],
  held: [],
  takeStartedAtMs: 0,
  pending: 0,
  error: null,
}

// ---- song arrangement -----------------------------------------------------

export const SeqArrangementItem = Schema.Struct({
  phrase: Schema.Int,
  repeats: Schema.Int,
})
export type SeqArrangementItem = typeof SeqArrangementItem.Type

export const SeqArrangementView = Schema.Struct({
  items: Schema.Array(SeqArrangementItem),
  loop: Schema.Boolean,
  playing: Schema.Boolean,
  currentIndex: Schema.NullOr(Schema.Int),
  currentRepeat: Schema.Int,
})
export type SeqArrangementView = typeof SeqArrangementView.Type

export const SeqArrangementState = Schema.Struct({
  loaded: Schema.Boolean,
  items: Schema.Array(SeqArrangementItem),
  loop: Schema.Boolean,
  playing: Schema.Boolean,
  currentIndex: Schema.NullOr(Schema.Int),
  currentRepeat: Schema.Int,
  pending: Schema.Int,
  error: Schema.NullOr(Schema.String),
})
export type SeqArrangementState = typeof SeqArrangementState.Type

export const EMPTY_SEQ_ARRANGEMENT: SeqArrangementState = {
  loaded: false,
  items: [],
  loop: false,
  playing: false,
  currentIndex: null,
  currentRepeat: 0,
  pending: 0,
  error: null,
}

export const SeqSceneDialog = UiSchema.TaggedEnum({
  None: {},
  Rename: { index: Schema.Int, value: Schema.String, error: Schema.NullOr(Schema.String) },
  ConfirmRemove: { index: Schema.Int },
})
export type SeqSceneDialog = typeof SeqSceneDialog.Type

export const SeqStepNotes = Schema.Struct({ step: Schema.Int, notes: Schema.Array(Schema.Int) })
export type SeqStepNotes = typeof SeqStepNotes.Type
export const SeqLane = Schema.Struct({
  chan: Schema.Int,
  note: Schema.Int,
  vel: Schema.Int,
  steps: Schema.Int,
  notes: Schema.Array(SeqStepNotes),
  /** Full engine note metadata, when known (start/pitch/velocity/duration). */
  meta: Schema.optional(Schema.Array(SeqNote)),
})
export type SeqLane = typeof SeqLane.Type

/** Active piano-roll tool (FL Studio Draw / Select / Delete/Erase tools). */
export const SeqRollTool = Schema.Literals(["draw", "select", "erase"])
export type SeqRollTool = typeof SeqRollTool.Type

/** Stable reference to a note by its start cell (pitch + start step). */
export const SeqNoteRef = Schema.Struct({ step: Schema.Int, note: Schema.Int })
export type SeqNoteRef = typeof SeqNoteRef.Type

/** Inclusive step range selected on the roll's time ruler. */
export const SeqRollTimeRange = Schema.Struct({
  start: Schema.Int,
  end: Schema.Int,
})
export type SeqRollTimeRange = typeof SeqRollTimeRange.Type

/**
 * Active pointer gesture on the piano roll. Paint/move/resize/erase preview
 * the change locally and commit one atomic batch on release; marquee/range
 * only resolve a selection on release.
 */
export const SeqRollDrag = UiSchema.TaggedEnum({
  Paint: {
    deckId: Schema.Int,
    pointerId: Schema.Int,
    base: Schema.Array(SeqNote),
    baseSelection: Schema.Array(SeqNoteRef),
  },
  Move: {
    deckId: Schema.Int,
    pointerId: Schema.Int,
    base: Schema.Array(SeqNote),
    selection: Schema.Array(SeqNoteRef),
    baseSelection: Schema.Array(SeqNoteRef),
    anchorStep: Schema.Int,
    anchorNote: Schema.Int,
    deltaStep: Schema.Int,
    deltaNote: Schema.Int,
  },
  Resize: {
    deckId: Schema.Int,
    pointerId: Schema.Int,
    base: Schema.Array(SeqNote),
    selection: Schema.Array(SeqNoteRef),
    baseSelection: Schema.Array(SeqNoteRef),
    anchorStep: Schema.Int,
    anchorNote: Schema.Int,
    deltaStep: Schema.Int,
  },
  Erase: {
    deckId: Schema.Int,
    pointerId: Schema.Int,
    base: Schema.Array(SeqNote),
    baseSelection: Schema.Array(SeqNoteRef),
  },
  Marquee: {
    deckId: Schema.Int,
    pointerId: Schema.Int,
    anchorStep: Schema.Int,
    anchorNote: Schema.Int,
    step: Schema.Int,
    note: Schema.Int,
    additive: Schema.Boolean,
    baseSelection: Schema.Array(SeqNoteRef),
  },
  Range: {
    deckId: Schema.Int,
    pointerId: Schema.Int,
    anchorStep: Schema.Int,
    step: Schema.Int,
    baseSelection: Schema.Array(SeqNoteRef),
    previousRange: Schema.NullOr(SeqRollTimeRange),
  },
})
export type SeqRollDrag = typeof SeqRollDrag.Type
export const SeqPlayStep = Schema.Struct({ chan: Schema.Int, step: Schema.Int })
export type SeqPlayStep = typeof SeqPlayStep.Type
export const SeqNotePref = Schema.Struct({ chan: Schema.Int, note: Schema.Int })
export type SeqNotePref = typeof SeqNotePref.Type

export const SeqModel = Schema.Struct({
  loaded: Schema.Boolean,
  phrase: Schema.Int,
  error: Schema.NullOr(Schema.String),
  tempo: Schema.Number,
  tempoDraft: Schema.NullOr(Schema.String),
  bpb: Schema.Int,
  beat: Schema.Int,
  playing: Schema.Boolean,
  step: Schema.Int,
  length: Schema.Int,
  lanes: Schema.Array(SeqLane),
  /** Velocity applied to newly painted roll notes (1..127). */
  rollVelocity: Schema.Int,
  /** Duration in steps applied to newly painted roll notes (1/2/4/8/16). */
  rollDuration: Schema.Number,
  /** Horizontal roll zoom level index (see SEQ_ROLL_ZOOMS in core/prefs). */
  rollZoom: Schema.Int,
  /** Active roll tool: draw paints on empty cells, select drags a marquee. */
  rollTool: SeqRollTool,
  /** Selected notes in the focused lane (by start key). */
  rollSelection: Schema.Array(SeqNoteRef),
  /** Time range selected on the roll ruler (inclusive steps), if any. */
  rollTimeRange: Schema.NullOr(SeqRollTimeRange),
  /** Internal note clipboard (notes keep their source positions). */
  rollClipboard: Schema.Array(SeqNote),
  /** Active pointer gesture on the roll, cleared on pointer end/blur/scene change. */
  rollDrag: Schema.NullOr(SeqRollDrag),
  playSteps: Schema.Array(SeqPlayStep),
  /** Client-side smooth transport clock anchored from fractional playhead polls. */
  clock: SeqClock,
  /** Highest seq snapshot revision applied (orders pushes vs action replies). */
  stateRev: Schema.Number,
  notePrefs: Schema.Array(SeqNotePref),
  pending: Schema.Int,
  scenes: Schema.Array(SeqSceneSummary),
  scenesLoaded: Schema.Boolean,
  scenesBusy: Schema.Boolean,
  // True while a SeqSceneLoad round trip is outstanding; the rail stays
  // clickable so rapid taps queue the latest scene in `queuedScene`.
  sceneLoading: Schema.Boolean,
  queuedScene: Schema.NullOr(Schema.Int),
  sceneError: Schema.NullOr(Schema.String),
  sceneNotice: Schema.NullOr(Schema.String),
  timing: SeqTiming,
  timingLoaded: Schema.Boolean,
  timingDrafts: SeqTimingDrafts,
  record: SeqRecordState,
  arrangement: SeqArrangementState,
})
export type SeqModel = typeof SeqModel.Type

export const EMPTY_SEQ: SeqModel = {
  loaded: false,
  phrase: 0,
  error: null,
  tempo: 120,
  tempoDraft: null,
  bpb: 4,
  beat: 0,
  playing: false,
  step: 0,
  length: 16,
  lanes: [],
  rollVelocity: 100,
  rollDuration: 1,
  rollZoom: 3,
  rollTool: "draw",
  rollSelection: [],
  rollTimeRange: null,
  rollClipboard: [],
  rollDrag: null,
  playSteps: [],
  clock: EMPTY_SEQ_CLOCK,
  stateRev: 0,
  notePrefs: [],
  pending: 0,
  scenes: [],
  scenesLoaded: false,
  scenesBusy: false,
  sceneLoading: false,
  queuedScene: null,
  sceneError: null,
  sceneNotice: null,
  timing: DEFAULT_SEQ_TIMING,
  timingLoaded: false,
  timingDrafts: EMPTY_SEQ_TIMING_DRAFTS,
  record: EMPTY_SEQ_RECORD,
  arrangement: EMPTY_SEQ_ARRANGEMENT,
}

// ---------------------------------------------------------------------------
// Snapshots / ZS3

export const Zs3 = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  index: Schema.Int,
})
export type Zs3 = typeof Zs3.Type

export const SnapshotView = Schema.Struct({
  snapshots: Schema.Array(Schema.String),
  current: Schema.NullOr(Schema.String),
  zs3: Schema.Array(Zs3),
  currentZs3: Schema.NullOr(Schema.String),
})
export type SnapshotView = typeof SnapshotView.Type

export const SnapshotPending = UiSchema.TaggedEnum({
  None: {},
  Overwrite: { name: Schema.String },
  Load: { name: Schema.String },
})
export type SnapshotPending = typeof SnapshotPending.Type

export const SnapshotOpenState = Schema.Struct({
  view: SnapshotView,
  busy: SnapshotBusy,
  error: Schema.NullOr(Schema.String),
  notice: Schema.NullOr(Schema.String),
  saveName: Schema.String,
  zs3Title: Schema.String,
  pending: SnapshotPending,
})
export type SnapshotOpenState = typeof SnapshotOpenState.Type

export const SnapshotPanelState = UiSchema.TaggedEnum({
  Closed: {},
  Loading: {},
  Failed: { message: Schema.String },
  Open: { state: SnapshotOpenState },
})
export type SnapshotPanelState = typeof SnapshotPanelState.Type

// ---------------------------------------------------------------------------
// Setlist (persistent performance order of snapshots and ZS3 sections)

export const SetlistKind = Schema.Literals(["snapshot", "zs3"])
export type SetlistKind = typeof SetlistKind.Type

export const SetlistItem = Schema.Struct({
  id: Schema.String,
  kind: SetlistKind,
  snapshot: Schema.String,
  title: Schema.String,
  zs3Id: Schema.NullOr(Schema.String),
})
export type SetlistItem = typeof SetlistItem.Type

/** What a setlist item can be picked from: the box's snapshot/ZS3 catalogue. */
export const SetlistAvailable = Schema.Struct({
  snapshots: Schema.Array(Schema.String),
  current: Schema.NullOr(Schema.String),
  zs3: Schema.Array(Zs3),
})
export type SetlistAvailable = typeof SetlistAvailable.Type

export const EMPTY_SETLIST_AVAILABLE: SetlistAvailable = { snapshots: [], current: null, zs3: [] }

export const SetlistView = Schema.Struct({
  items: Schema.Array(SetlistItem),
  activeId: Schema.NullOr(Schema.String),
  available: SetlistAvailable,
})
export type SetlistView = typeof SetlistView.Type

export const SetlistPanelState = UiSchema.TaggedEnum({
  Closed: {},
  Loading: {},
  Failed: { message: Schema.String },
  Ready: {
    view: SetlistView,
    busy: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    notice: Schema.NullOr(Schema.String),
    /** Picked snapshot name; empty = default (the current snapshot). */
    snapshotChoice: Schema.String,
    /** Picked ZS3 id; empty = default (the first ZS3 of the current snapshot). */
    zs3Choice: Schema.String,
  },
})
export type SetlistPanelState = typeof SetlistPanelState.Type
export type SetlistReadyState = Extract<SetlistPanelState, { readonly _tag: "Ready" }>

// ---------------------------------------------------------------------------
// Audio monitor / outputs

export const PcmStats = Schema.Struct({
  bufferMs: Schema.Number,
  targetMs: Schema.Number,
  underruns: Schema.Number,
  dropped: Schema.Number,
  peak: Schema.Number,
})
export type PcmStats = typeof PcmStats.Type
export const EMPTY_STATS: PcmStats = { bufferMs: 0, targetMs: 0, underruns: 0, dropped: 0, peak: 0 }

export const MonitorState = UiSchema.TaggedEnum({
  Off: {},
  Starting: {},
  On: { stats: PcmStats, baseLatencyMs: Schema.Number, deviceLatencyMs: Schema.Number },
})
export type MonitorState = typeof MonitorState.Type

export const AudioOutput = Schema.Struct({ deviceId: Schema.String, label: Schema.String })
export type AudioOutput = typeof AudioOutput.Type
export const AudioOutputsState = UiSchema.TaggedEnum({
  Hidden: {},
  Unsupported: {},
  Ready: { devices: Schema.Array(AudioOutput) },
})
export type AudioOutputsState = typeof AudioOutputsState.Type

// ---------------------------------------------------------------------------
// Routing, sheets, overlays, sound, navigation

export const Route = UiSchema.TaggedEnum({
  Play: {},
  SoundPresets: {},
  SoundParams: {},
  SoundFx: {},
  Seq: {},
  Mix: {},
  MoreRoot: {},
  MoreSetlist: {},
  MoreSnapshots: {},
  MoreScreen: {},
  MoreDevices: {},
  MoreDevice: { name: Schema.String },
  MoreAbout: {},
})
export type Route = typeof Route.Type

export const LocationState = Schema.Struct({
  hash: Schema.String,
  historySheet: Schema.NullOr(SheetKind),
  from: Schema.NullOr(Schema.String),
})
export type LocationState = typeof LocationState.Type

export const DeckEdit = UiSchema.TaggedEnum({
  None: {},
  Rename: { deckId: Schema.Int, value: Schema.String, error: Schema.NullOr(Schema.String) },
  ConfirmDelete: { deckId: Schema.Int },
})
export type DeckEdit = typeof DeckEdit.Type

export const SheetState = UiSchema.TaggedEnum({
  Closed: {},
  Decks: { edit: DeckEdit },
  Monitor: {},
  LpHelp: {},
})
export type SheetState = typeof SheetState.Type

export const BrowserOverlay = UiSchema.TaggedEnum({
  Closed: {},
  Engines: { deckId: Schema.NullOr(Schema.Int), query: Schema.String },
  Presets: {
    deckId: Schema.Int,
    banks: Schema.Array(BankInfo),
    bank: Schema.Int,
    presets: Schema.Array(PresetInfo),
    query: Schema.String,
    favOnly: Schema.Boolean,
    loading: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  },
  DeviceInfo: { name: Schema.String },
  DeviceRoute: { name: Schema.String },
  RenameDeck: { deckId: Schema.Int, value: Schema.String, error: Schema.NullOr(Schema.String) },
  DeleteDeck: { deckId: Schema.Int },
  LpHelp: {},
})
export type BrowserOverlay = typeof BrowserOverlay.Type

export const EngineCatalogState = UiSchema.TaggedEnum({
  Idle: {},
  Loading: {},
  Ready: { engines: Schema.Array(EngineInfo) },
  Failed: { message: Schema.String },
})
export type EngineCatalogState = typeof EngineCatalogState.Type

export const SoundPresetState = UiSchema.TaggedEnum({
  Idle: {},
  Loading: {
    deckId: Schema.Int,
    synthName: Schema.String,
    banks: Schema.Array(BankInfo),
    presets: Schema.Array(PresetInfo),
    bank: Schema.Int,
    query: Schema.String,
  },
  Ready: {
    deckId: Schema.Int,
    synthName: Schema.String,
    banks: Schema.Array(BankInfo),
    presets: Schema.Array(PresetInfo),
    bank: Schema.Int,
    query: Schema.String,
  },
  Failed: {
    deckId: Schema.Int,
    synthName: Schema.String,
    message: Schema.String,
    banks: Schema.Array(BankInfo),
    presets: Schema.Array(PresetInfo),
    bank: Schema.Int,
    query: Schema.String,
  },
})
export type SoundPresetState = typeof SoundPresetState.Type

export const FxAddState = UiSchema.TaggedEnum({
  Closed: {},
  Open: { query: Schema.String },
})
export type FxAddState = typeof FxAddState.Type

export const SoundFxState = Schema.Struct({
  add: FxAddState,
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  pendingRemove: Schema.NullOr(Schema.Int),
})
export type SoundFxState = typeof SoundFxState.Type

export const SoundState = Schema.Struct({
  tab: SoundTab,
  engineMode: SoundEngineMode,
  engineQuery: Schema.String,
  engineError: Schema.NullOr(Schema.String),
  presets: SoundPresetState,
  fx: SoundFxState,
  favFilter: FavoriteFilter,
})
export type SoundState = typeof SoundState.Type

export const RoutesState = UiSchema.TaggedEnum({
  Idle: {},
  Loading: {},
  Ready: { rules: Schema.Array(RouteRule) },
  Failed: { message: Schema.String },
})
export type RoutesState = typeof RoutesState.Type

export const PointerTarget = UiSchema.TaggedEnum({
  Key: { note: Schema.Int, velocity: Schema.Int },
  Pad: { index: Schema.Int },
})
export type PointerTarget = typeof PointerTarget.Type

export const CanvasPointer = Schema.Struct({ pointerId: Schema.Int, target: PointerTarget })
export type CanvasPointer = typeof CanvasPointer.Type

export const KeyboardModel = Schema.Struct({
  activeUi: Schema.Array(Schema.Int),
  activeHw: Schema.Array(Schema.Int),
  heldKeys: Schema.Array(Schema.String),
  pointers: Schema.Array(CanvasPointer),
})
export type KeyboardModel = typeof KeyboardModel.Type

export const KnobDrag = Schema.Struct({
  procId: Schema.Int,
  symbol: Schema.String,
  pointerId: Schema.Int,
  startY: Schema.Number,
  startValue: Schema.Number,
})
export type KnobDrag = typeof KnobDrag.Type

export const VncStatus = UiSchema.TaggedEnum({
  Closed: {},
  Connecting: {},
  Connected: {},
  Failed: { message: Schema.String },
})
export type VncStatus = typeof VncStatus.Type

export const CanvasSize = Schema.Struct({ width: Schema.Number, height: Schema.Number })
export type CanvasSize = typeof CanvasSize.Type

// ---------------------------------------------------------------------------
// Optimistic values held across polls until the server confirms them

/** A locally-applied controller value a debounced `SetParam` has not confirmed yet. */
export const ParamOverride = Schema.Struct({
  chainId: Schema.Int,
  procId: Schema.Int,
  symbol: Schema.String,
  value: Schema.Number,
  /** `z.ts` of the snapshot the mutation was based on. */
  baseTs: Schema.Number,
  /** Newer polls that still disagreed with the local value (failure fallback). */
  mismatchPolls: Schema.Int,
})
export type ParamOverride = typeof ParamOverride.Type

/** Locally-applied mixer fields a debounced `MixerSet` has not confirmed yet. */
export const MixerOverride = Schema.Struct({
  chainId: Schema.Int,
  level: Schema.NullOr(Schema.Number),
  balance: Schema.NullOr(Schema.Number),
  mute: Schema.NullOr(Schema.Boolean),
  solo: Schema.NullOr(Schema.Boolean),
  baseTs: Schema.Number,
  mismatchPolls: Schema.Int,
})
export type MixerOverride = typeof MixerOverride.Type

// ---------------------------------------------------------------------------
// Root model

export const AppModel = Schema.Struct({
  z: ZynthianState,
  bridgeDevices: Schema.Array(BridgeDevice),
  status: StatusState,
  focusDeckId: Schema.NullOr(Schema.Int),
  selectedProcId: Schema.NullOr(Schema.Int),
  pendingParam: Schema.NullOr(ParamOverride),
  pendingMixer: Schema.NullOr(MixerOverride),
  rackPage: RackPage,
  surface: Surface,
  seqView: SeqView,
  octave: Schema.Int,
  followFocus: Schema.Boolean,
  devFollow: Schema.Array(Schema.Int),
  keyboard: KeyboardModel,
  canvas: CanvasSize,
  knobDrag: Schema.NullOr(KnobDrag),
  location: LocationState,
  sheet: SheetState,
  browserOverlay: BrowserOverlay,
  mixerOpen: Schema.Boolean,
  desktopVncOpen: Schema.Boolean,
  vnc: VncStatus,
  viewport: Viewport,
  fullscreen: Schema.Boolean,
  engineCatalog: EngineCatalogState,
  sound: SoundState,
  snapshot: SnapshotPanelState,
  setlist: SetlistPanelState,
  setlistOpen: Schema.Boolean,
  health: HealthState,
  healthOpen: Schema.Boolean,
  backup: BackupState,
  routes: RoutesState,
  routeDrafts: Schema.Array(RouteDraft),
  routeDraftError: Schema.NullOr(Schema.String),
  favorites: FavoritesState,
  lp: LpState,
  mpk: MpkState,
  mpkError: Schema.NullOr(Schema.String),
  seq: SeqModel,
  seqScene: Schema.Int,
  seqSceneDialog: SeqSceneDialog,
  seqTimingOpen: Schema.Boolean,
  monitorState: MonitorState,
  monitorMode: MonitorMode,
  monitorSink: Schema.String,
  audioOutputs: AudioOutputsState,
  midiConnected: Schema.Boolean,
  seqClearArmed: Schema.Boolean,
  // Browser connectivity (`navigator.onLine` + the online/offline events).
  online: Schema.Boolean,
})
export type AppModel = typeof AppModel.Type

/** Reply of `POST /api/restore`: replaced files plus the restart scope. */
export const BackupRestoreResult = Schema.Struct({
  restored: Schema.Array(Schema.String),
  restartRequired: Schema.Array(Schema.String),
})
export type BackupRestoreResult = typeof BackupRestoreResult.Type

// ---------------------------------------------------------------------------
// Initial props (parsed from browser storage in the entry module; pure defaults
// for tests/stories)

export const InitialProps = Schema.Struct({
  viewport: Viewport,
  hash: Schema.String,
  historySheet: Schema.NullOr(SheetKind),
  historyFrom: Schema.NullOr(Schema.String),
  fullscreen: Schema.Boolean,
  focusDeckId: Schema.NullOr(Schema.Int),
  rackPage: RackPage,
  octave: Schema.Int,
  surface: Surface,
  seqView: SeqView,
  seqRollVelocity: Schema.Int,
  seqRollDuration: Schema.Number,
  seqRollZoom: Schema.Int,
  followFocus: Schema.Boolean,
  devFollow: Schema.Array(Schema.Int),
  monitorMode: MonitorMode,
  monitorSink: Schema.String,
  online: Schema.Boolean,
})
export type InitialProps = typeof InitialProps.Type

export const DEFAULT_PROPS: InitialProps = {
  viewport: { width: 1200, height: 800 },
  hash: "#/play",
  historySheet: null,
  historyFrom: null,
  fullscreen: false,
  focusDeckId: null,
  rackPage: "Main",
  octave: 48,
  surface: "keys",
  seqView: "steps",
  seqRollVelocity: 100,
  seqRollDuration: 1,
  seqRollZoom: 3,
  followFocus: false,
  devFollow: [],
  monitorMode: "auto",
  monitorSink: "",
  online: true,
}

export const EMPTY_MODEL = (props: InitialProps): AppModel => ({
  z: { chains: [], devices: [], ts: 0, activeChainId: null },
  bridgeDevices: [],
  status: { text: "connecting…", tone: "neutral" },
  focusDeckId: props.focusDeckId,
  selectedProcId: null,
  pendingParam: null,
  pendingMixer: null,
  rackPage: props.rackPage,
  surface: props.surface,
  seqView: props.seqView,
  octave: props.octave,
  followFocus: props.followFocus,
  devFollow: props.devFollow,
  keyboard: { activeUi: [], activeHw: [], heldKeys: [], pointers: [] },
  canvas: { width: 640, height: 240 },
  knobDrag: null,
  location: {
    hash: props.hash,
    historySheet: props.historySheet,
    from: props.historyFrom,
  },
  sheet: { _tag: "Closed" },
  browserOverlay: { _tag: "Closed" },
  mixerOpen: false,
  desktopVncOpen: false,
  vnc: { _tag: "Closed" },
  viewport: props.viewport,
  fullscreen: props.fullscreen,
  engineCatalog: { _tag: "Idle" },
  sound: {
    tab: "presets",
    engineMode: "presets",
    engineQuery: "",
    engineError: null,
    presets: { _tag: "Idle" },
    fx: { add: { _tag: "Closed" }, busy: false, error: null, pendingRemove: null },
    favFilter: "all",
  },
  snapshot: { _tag: "Closed" },
  setlist: { _tag: "Closed" },
  setlistOpen: false,
  health: { _tag: "Idle" },
  healthOpen: false,
  backup: EMPTY_BACKUP,
  routes: { _tag: "Idle" },
  routeDrafts: [],
  routeDraftError: null,
  favorites: { loaded: false, favorites: [], recents: [], error: null, pending: false },
  lp: EMPTY_LP,
  mpk: EMPTY_MPK,
  mpkError: null,
  seq: {
    ...EMPTY_SEQ,
    rollVelocity: props.seqRollVelocity,
    rollDuration: props.seqRollDuration,
    rollZoom: props.seqRollZoom,
  },
  seqScene: 0,
  seqSceneDialog: { _tag: "None" },
  seqTimingOpen: false,
  monitorState: { _tag: "Off" },
  monitorMode: props.monitorMode,
  monitorSink: props.monitorSink,
  audioOutputs: { _tag: "Hidden" },
  midiConnected: false,
  seqClearArmed: false,
  online: props.online,
})
