// Effect intents emitted by the pure reducer.
//
// `update(model, msg)` returns `[nextModel, CoreCmd[]]`. The Effect UI runtime
// executes each CoreCmd through a Command.Service in `web/services/commands.ts`
// and feeds its result back as an AppMessage. Tests of the reducer inspect
// these values directly without running any effects.

import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import {
  DeviceRouteMode,
  MonitorMode,
  PadMode,
  MixFn,
  PrefKey,
  RouteZone,
  SeqRecordNote,
  SeqArrangementItem,
  SheetKind,
  type MixFn as MixFnType,
  type MonitorMode as MonitorModeType,
  type PadMode as PadModeType,
  type PrefKey as PrefKeyType,
  type SheetKind as SheetKindType,
  type DeviceRouteMode as DeviceRouteModeType,
} from "./model.js"

export const LpActionPayload = UiSchema.TaggedEnum({
  Top: { t: Schema.Int },
  Right: { q: Schema.Int },
  Pad: { i: Schema.Int, on: Schema.Boolean, vel: Schema.Int },
  Set: {
    padMode: Schema.NullOr(PadMode),
    mixFn: Schema.NullOr(MixFn),
    armedChan: Schema.NullOr(Schema.Int),
    armedDeck: Schema.NullOr(Schema.Int),
    root: Schema.NullOr(Schema.Int),
    scale: Schema.NullOr(Schema.String),
    octave: Schema.NullOr(Schema.Int),
    padPage: Schema.NullOr(Schema.Int),
    rollBase: Schema.NullOr(Schema.Int),
    setlistPage: Schema.NullOr(Schema.Int),
  },
})
export type LpActionPayload = typeof LpActionPayload.Type

export const MpkActionPayload = UiSchema.TaggedEnum({
  Set: {
    keysChan: Schema.optional(Schema.NullOr(Schema.Int)),
    padsChan: Schema.optional(Schema.NullOr(Schema.Int)),
    knobActions: Schema.optional(Schema.Array(Schema.String)),
  },
  Preset: { step: Schema.Int },
  Focus: { step: Schema.Int },
  Cc: { cc: Schema.Int, value: Schema.Int },
})
export type MpkActionPayload = typeof MpkActionPayload.Type

/** One note mutation in an atomic `/api/seq/notes` batch. */
export const SeqNoteEdit = Schema.Struct({
  step: Schema.Int,
  note: Schema.Int,
  velocity: Schema.optional(Schema.Int),
  duration: Schema.optional(Schema.Number),
  offset: Schema.optional(Schema.Number),
  remove: Schema.optional(Schema.Boolean),
})
export type SeqNoteEdit = typeof SeqNoteEdit.Type

export const SeqRequest = UiSchema.TaggedEnum({
  Notes: { phrase: Schema.Int, chan: Schema.Int, notes: Schema.Array(SeqNoteEdit) },
  NoteAdd: {
    phrase: Schema.Int,
    chan: Schema.Int,
    step: Schema.Int,
    note: Schema.Int,
    velocity: Schema.Int,
    duration: Schema.Number,
  },
  NoteRemove: { phrase: Schema.Int, chan: Schema.Int, step: Schema.Int, note: Schema.Int },
  Clear: { phrase: Schema.Int, chan: Schema.NullOr(Schema.Int) },
  Tempo: { bpm: Schema.Number },
  Length: { phrase: Schema.Int, chan: Schema.Int, steps: Schema.Int },
  Transport: { action: Schema.Literals(["start", "stop"]) },
})
export type SeqRequest = typeof SeqRequest.Type

export const SeqTimingPatch = Schema.Struct({
  metronomeMode: Schema.NullOr(Schema.Int),
  metronomeVolume: Schema.NullOr(Schema.Number),
  swingAmount: Schema.NullOr(Schema.Number),
  swingDiv: Schema.NullOr(Schema.Int),
  quantize: Schema.NullOr(Schema.Int),
})
export type SeqTimingPatch = typeof SeqTimingPatch.Type

export const MixerField = UiSchema.TaggedEnum({
  Level: { value: Schema.Number },
  Balance: { value: Schema.Number },
  Mute: { value: Schema.Boolean },
  Solo: { value: Schema.Boolean },
})
export type MixerField = typeof MixerField.Type

/** What to append to the setlist: a snapshot name or the current ZS3. */
export const SetlistAddTarget = UiSchema.TaggedEnum({
  Snapshot: { snapshot: Schema.String },
  Zs3: { zs3Id: Schema.String },
})
export type SetlistAddTarget = typeof SetlistAddTarget.Type

export const ConfigureContext = Schema.Literals(["overlay", "page"])
export type ConfigureContext = typeof ConfigureContext.Type

export const CoreCmd = UiSchema.TaggedEnum({
  // Silent platform/intent commands.
  SavePref: { key: PrefKey, value: Schema.String },
  HistoryPush: {
    hash: Schema.String,
    sameUrl: Schema.Boolean,
    historySheet: Schema.NullOr(SheetKind),
    from: Schema.NullOr(Schema.String),
  },
  HistoryReplace: {
    hash: Schema.String,
    sameUrl: Schema.Boolean,
    historySheet: Schema.NullOr(SheetKind),
    from: Schema.NullOr(Schema.String),
  },
  HistoryBack: {},
  ControlFocus: { deckId: Schema.Int },
  ControlFollow: { on: Schema.Boolean, zmip: Schema.NullOr(Schema.Int) },
  ControlUnroute: { zmip: Schema.Int, route: Schema.Boolean },
  MidiSynth: { bytes: Schema.Array(Schema.Int) },
  MidiPanic: {},
  SetParam: {
    chainId: Schema.Int,
    procId: Schema.Int,
    symbol: Schema.String,
    value: Schema.Number,
  },
  MixerSet: { chainId: Schema.Int, field: MixerField },
  MonitorStart: { mode: MonitorMode, sinkId: Schema.String },
  MonitorStop: {},
  MonitorSetMode: { mode: MonitorMode },
  MonitorSetSink: { sinkId: Schema.String },

  // Message-returning commands.
  Bootstrap: {},
  RefreshAll: { reason: Schema.Literals(["lp", "restore", "mpk"]) },
  LpAction: { action: LpActionPayload },
  MpkAction: { action: MpkActionPayload },
  FetchLp: {},
  FetchHealth: {},
  InspectBackupFile: {},
  RestoreBackup: {},
  FetchRoutes: {},
  FetchFavorites: {},
  ConfigureDevice: {
    deviceName: Schema.String,
    capture: Schema.Int,
    zmip: Schema.Int,
    mode: DeviceRouteMode,
    context: ConfigureContext,
  },
  ConfigureDeviceZones: {
    deviceName: Schema.String,
    capture: Schema.Int,
    zmip: Schema.Int,
    zones: Schema.Array(RouteZone),
    context: ConfigureContext,
  },
  ToggleFavorite: {
    engine: Schema.String,
    bank: Schema.String,
    preset: Schema.String,
    name: Schema.String,
  },
  RecordRecent: {
    engine: Schema.String,
    bank: Schema.String,
    preset: Schema.String,
    name: Schema.String,
  },
  ChooseFavoritePreset: {
    deckId: Schema.Int,
    engine: Schema.String,
    bank: Schema.String,
    preset: Schema.String,
    context: Schema.Literals(["compact", "overlay"]),
  },
  LoadEngineCatalog: {},
  RenameDeck: { deckId: Schema.Int, title: Schema.String },
  DeleteDeck: { deckId: Schema.Int },
  AddDeck: { engineCode: Schema.String },
  SetDeckEngine: { deckId: Schema.Int, engineCode: Schema.String },
  LoadSoundPresets: { deckId: Schema.Int, synthName: Schema.String },
  LoadSoundBank: { deckId: Schema.Int, synthName: Schema.String, bank: Schema.Int },
  PresetStep: { deckId: Schema.Int, synthName: Schema.String, step: Schema.Int },
  ChooseSoundPreset: {
    deckId: Schema.Int,
    synthName: Schema.String,
    bank: Schema.Int,
    index: Schema.Int,
  },
  ChooseSoundEngine: { deckId: Schema.Int, engineCode: Schema.String },
  LoadOverlayPresetBanks: { deckId: Schema.Int },
  LoadOverlayPresetBank: { deckId: Schema.Int, bank: Schema.Int },
  ChooseOverlayPreset: { deckId: Schema.Int, bank: Schema.Int, index: Schema.Int },
  AddFx: {
    deckId: Schema.Int,
    engineCode: Schema.String,
    engineName: Schema.String,
    before: Schema.Int,
  },
  RemoveFx: { deckId: Schema.Int, procId: Schema.Int, before: Schema.Int },
  SeqEdit: { request: SeqRequest },
  FetchSeqScenes: {},
  FetchSeqTiming: {},
  SeqSceneLoad: { index: Schema.Int },
  SeqSceneAdd: { name: Schema.NullOr(Schema.String) },
  SeqSceneDuplicate: { index: Schema.Int, name: Schema.NullOr(Schema.String) },
  SeqSceneRemove: { index: Schema.Int },
  SeqSceneRename: { index: Schema.Int, name: Schema.String },
  SeqScenePlay: { index: Schema.Int },
  SeqSceneStop: {},
  SeqUndo: { phrase: Schema.Int, chan: Schema.Int },
  SeqRedo: { phrase: Schema.Int, chan: Schema.Int },
  SeqTimingSet: { patch: SeqTimingPatch },
  FetchSeqRecord: {},
  SeqRecordStart: {
    phrase: Schema.Int,
    chan: Schema.NullOr(Schema.Int),
    countIn: Schema.Int,
    quantize: Schema.Number,
    replace: Schema.Boolean,
    clientCapture: Schema.optional(Schema.Boolean),
  },
  SeqRecordStop: { notes: Schema.optional(Schema.Array(SeqRecordNote)) },
  SeqRecordCancel: {},
  FetchSeqArrangement: {},
  SeqArrangementSave: { items: Schema.Array(SeqArrangementItem), loop: Schema.Boolean },
  SeqArrangementPlay: {},
  SeqArrangementStop: {},
  FetchSnapshots: {},
  SaveSnapshot: { name: Schema.String, overwrite: Schema.Boolean },
  LoadSnapshot: { name: Schema.String },
  SaveZs3: { title: Schema.NullOr(Schema.String) },
  LoadZs3: { id: Schema.String },
  StepZs3: { forward: Schema.Boolean },
  FetchSetlist: {},
  SetlistAdd: { target: SetlistAddTarget },
  SetlistRemove: { id: Schema.String },
  SetlistMove: { id: Schema.String, delta: Schema.Int },
  SetlistLoad: { id: Schema.String },
  SetlistStep: { forward: Schema.Boolean },
  ToggleFullscreen: {},
  LoadAudioOutputs: {},
})
export type CoreCmd = typeof CoreCmd.Type

export type CoreCmdMode = "message" | "silent" | "queue" | "switch"

const SILENT_TAGS = new Set<CoreCmd["_tag"]>([
  "SavePref",
  "HistoryPush",
  "HistoryReplace",
  "HistoryBack",
  "ControlFocus",
  "ControlFollow",
  "ControlUnroute",
  "MidiSynth",
  "MidiPanic",
  "MonitorStart",
  "MonitorStop",
  "MonitorSetMode",
  "MonitorSetSink",
])

/** Pure scheduler classification for a core command. */
export const coreCmdMode = (cmd: CoreCmd): CoreCmdMode => {
  if (SILENT_TAGS.has(cmd._tag)) return "silent"
  if (cmd._tag === "SetParam" || cmd._tag === "MixerSet") return "switch"
  if (
    cmd._tag === "SeqEdit" ||
    cmd._tag === "SeqScenePlay" ||
    cmd._tag === "SeqSceneStop" ||
    cmd._tag === "SeqUndo" ||
    cmd._tag === "SeqRedo" ||
    cmd._tag === "SeqRecordStart" ||
    cmd._tag === "SeqRecordStop" ||
    cmd._tag === "SeqRecordCancel" ||
    cmd._tag === "SeqArrangementSave" ||
    cmd._tag === "SeqArrangementPlay" ||
    cmd._tag === "SeqArrangementStop"
  ) {
    return "queue"
  }
  return "message"
}

/** Group key for switch-mode commands (newest value wins, previous interrupted). */
export const switchGroupOf = (cmd: CoreCmd): string | null => {
  switch (cmd._tag) {
    case "SetParam":
      return `param:${cmd.chainId}:${cmd.procId}:${cmd.symbol}`
    case "MixerSet":
      return `mixer:${cmd.chainId}:${cmd.field._tag}`
    default:
      return null
  }
}

export const makeLpSet = (patch: {
  readonly padMode?: PadModeType
  readonly mixFn?: MixFnType
  readonly armedChan?: number
  readonly armedDeck?: number
  readonly root?: number
  readonly scale?: string
  readonly octave?: number
  readonly padPage?: number
  readonly rollBase?: number
  readonly setlistPage?: number
}): LpActionPayload => ({
  _tag: "Set",
  padMode: patch.padMode ?? null,
  mixFn: patch.mixFn ?? null,
  armedChan: patch.armedChan ?? null,
  armedDeck: patch.armedDeck ?? null,
  root: patch.root ?? null,
  scale: patch.scale ?? null,
  octave: patch.octave ?? null,
  padPage: patch.padPage ?? null,
  rollBase: patch.rollBase ?? null,
  setlistPage: patch.setlistPage ?? null,
})

export const makePref = (key: PrefKeyType, value: string): CoreCmd => ({
  _tag: "SavePref",
  key,
  value,
})

export const historyPushCmd = (
  hash: string,
  historySheet: SheetKindType | null,
  from: string | null,
  sameUrl = false,
): CoreCmd => ({ _tag: "HistoryPush", hash, sameUrl, historySheet, from })

export const historyReplaceCmd = (
  hash: string,
  historySheet: SheetKindType | null,
  from: string | null,
  sameUrl = false,
): CoreCmd => ({ _tag: "HistoryReplace", hash, sameUrl, historySheet, from })

export const isSilentMode = (cmd: CoreCmd): boolean => coreCmdMode(cmd) === "silent"

export type { MonitorModeType, DeviceRouteModeType }
