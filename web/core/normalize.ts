// Validation schemas for untrusted server JSON + pure normalization into the
// canonical domain model. Decoding is done with Effect Schema at the API edge;
// normalization is a pure function so tests can cover every fallback.

import { Schema } from "effect"
import {
  DEFAULT_SEQ_TIMING,
  EMPTY_LP,
  type ApiState,
  type BankInfo,
  type BridgeDevice,
  type Catalog,
  type Controller,
  type Deck,
  type EngineInfo,
  type FavoritePreset,
  type HealthCheck,
  type HealthLevel,
  type HealthReport,
  type LpState,
  type MixerData,
  type PadMode,
  type PresetInfo,
  type Processor,
  type RouteRule,
  type SeqArrangementItem,
  type SeqArrangementView,
  type SeqDeckState,
  type SeqNote,
  type SeqPlayhead,
  type SeqPlayheadDeck,
  type SeqRecordStatus,
  type SeqSceneSummary,
  type SeqState,
  type SeqTiming,
  type SetlistAvailable,
  type SetlistItem,
  type SetlistKind,
  type SetlistView,
  type SnapshotView,
  type Zs3,
  type ZynthianState,
  type MixFn,
} from "../domain/model.js"
import { clamp, clampNote, scaleNameOf } from "./pitch.js"
import {
  MAX_FAVORITES,
  MAX_FAVORITE_FIELD_CHARS,
  MAX_RECENTS,
  favoriteKey,
} from "./favorites.js"

const Opt = Schema.optional
const Null = Schema.NullOr

// ---------------------------------------------------------------------------
// Raw schemas (server field names, optional fields)

export const RawBackupRestoreReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  restored: Opt(Schema.Array(Schema.String)),
  restart_required: Opt(Schema.Array(Schema.String)),
  error: Opt(Null(Schema.String)),
})
export type RawBackupRestoreReply = typeof RawBackupRestoreReply.Type

export const RawMixer = Schema.Struct({
  level: Opt(Schema.Number),
  balance: Opt(Schema.Number),
  mute: Opt(Schema.Boolean),
  solo: Opt(Schema.Boolean),
})
export type RawMixer = typeof RawMixer.Type

export const RawController = Schema.Struct({
  symbol: Opt(Schema.String),
  name: Opt(Null(Schema.String)),
  value: Opt(Schema.Number),
  min: Opt(Schema.Number),
  max: Opt(Schema.Number),
  // Zynthian engines may report a toggle's default as a label string (e.g.
  // Calf Monosynth's "off"); normalizeController keeps only numeric defaults.
  default: Opt(Null(Schema.Union([Schema.Number, Schema.String]))),
  toggle: Opt(Schema.Boolean),
  labels: Opt(Null(Schema.Array(Schema.String))),
  group: Opt(Null(Schema.String)),
})
export type RawController = typeof RawController.Type

export const RawProcessor = Schema.Struct({
  id: Opt(Schema.Number),
  kind: Opt(Schema.String),
  name: Opt(Null(Schema.String)),
  slot: Opt(Null(Schema.Number)),
  eng_code: Opt(Null(Schema.String)),
  preset: Opt(Null(Schema.String)),
  bypassed: Opt(Schema.Boolean),
  controllers: Opt(Schema.Array(RawController)),
})
export type RawProcessor = typeof RawProcessor.Type

export const RawChain = Schema.Struct({
  id: Schema.Number,
  midi_chan: Opt(Null(Schema.Number)),
  title: Opt(Null(Schema.String)),
  processors: Opt(Schema.Array(RawProcessor)),
  mixer: Opt(Null(RawMixer)),
})
export type RawChain = typeof RawChain.Type

export const RawZynthDevice = Schema.Struct({
  zmip: Schema.Number,
  name: Opt(Null(Schema.String)),
  uid: Opt(Null(Schema.String)),
})
export type RawZynthDevice = typeof RawZynthDevice.Type

export const RawZynthianState = Schema.Struct({
  chains: Opt(Schema.Array(RawChain)),
  devices: Opt(Schema.Array(RawZynthDevice)),
})
export type RawZynthianState = typeof RawZynthianState.Type

export const RawBridgeDevice = Schema.Struct({
  index: Schema.Number,
  name: Opt(Null(Schema.String)),
  aliases: Opt(Schema.Array(Schema.String)),
})
export type RawBridgeDevice = typeof RawBridgeDevice.Type

export const RawApiState = Schema.Struct({
  midi_slot: Opt(Null(Schema.String)),
  audio_listeners: Opt(Schema.Number),
  devices: Opt(Schema.Array(RawBridgeDevice)),
  ports: Opt(Schema.Array(Schema.String)),
  zynthian: Opt(Null(RawZynthianState)),
})
export type RawApiState = typeof RawApiState.Type

export const RawEngine = Schema.Struct({
  code: Opt(Null(Schema.String)),
  name: Opt(Null(Schema.String)),
  cat: Opt(Null(Schema.String)),
  type: Opt(Null(Schema.String)),
})
export const RawBank = Schema.Struct({ index: Opt(Schema.Number), name: Opt(Null(Schema.String)) })
export const RawPreset = Schema.Struct({ index: Opt(Schema.Number), name: Opt(Null(Schema.String)) })
export const RawCatalog = Schema.Struct({
  engines: Opt(Schema.Array(RawEngine)),
  banks: Opt(Schema.Array(RawBank)),
  presets: Opt(Schema.Array(RawPreset)),
})
export type RawCatalog = typeof RawCatalog.Type

export const RawLpDevice = Schema.Struct({
  name: Opt(Null(Schema.String)),
  capture: Opt(Schema.Number),
  zmip: Opt(Null(Schema.Number)),
  kind: Opt(Null(Schema.String)),
})
export const RawLpDeck = Schema.Struct({
  id: Opt(Schema.Number),
  title: Opt(Null(Schema.String)),
  chan: Opt(Null(Schema.Number)),
  level: Opt(Schema.Number),
  balance: Opt(Schema.Number),
  mute: Opt(Schema.Boolean),
  solo: Opt(Schema.Boolean),
})
export const RawLpLeds = Schema.Struct({
  grid: Opt(Schema.Array(Schema.Number)),
  top: Opt(Schema.Array(Schema.Number)),
  right: Opt(Schema.Array(Schema.Number)),
})
export const RawLpSetlistItem = Schema.Struct({
  id: Opt(Null(Schema.String)),
  title: Opt(Null(Schema.String)),
})
export const RawLpState = Schema.Struct({
  ok: Opt(Schema.Boolean),
  padMode: Opt(Schema.String),
  mixFn: Opt(Schema.String),
  armedDeck: Opt(Null(Schema.Number)),
  armedChan: Opt(Schema.Number),
  armedTitle: Opt(Null(Schema.String)),
  padPage: Opt(Schema.Number),
  rollBase: Opt(Schema.Number),
  octave: Opt(Schema.Number),
  root: Opt(Schema.Number),
  scale: Opt(Schema.String),
  playing: Opt(Schema.Boolean),
  step: Opt(Schema.Number),
  devices: Opt(Schema.Array(RawLpDevice)),
  decks: Opt(Schema.Array(RawLpDeck)),
  leds: Opt(RawLpLeds),
  programmer: Opt(Schema.Boolean),
  setlistPage: Opt(Schema.Number),
  setlistActiveId: Opt(Null(Schema.String)),
  setlistItems: Opt(Schema.Array(RawLpSetlistItem)),
})
export type RawLpState = typeof RawLpState.Type

export const RawSeqNote = Schema.Struct({
  step: Opt(Schema.Number),
  note: Opt(Schema.Number),
  velocity: Opt(Schema.Number),
  duration: Opt(Schema.Number),
})
export type RawSeqNote = typeof RawSeqNote.Type
export const RawSeqDeck = Schema.Struct({
  chan: Schema.Number,
  scene: Opt(Schema.Number),
  phrase: Opt(Schema.Number),
  sequence: Opt(Schema.Number),
  track: Opt(Schema.Number),
  pattern: Opt(Null(Schema.Number)),
  beats: Opt(Schema.Number),
  steps: Opt(Schema.Number),
  steps_per_beat: Opt(Schema.Number),
  clocks_per_step: Opt(Schema.Number),
  play_state: Opt(Schema.Number),
  play_step: Opt(Schema.Number),
  notes: Opt(Schema.Array(RawSeqNote)),
})
export type RawSeqDeck = typeof RawSeqDeck.Type
export const RawSeqState = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  scene: Opt(Schema.Number),
  phrase: Opt(Schema.Number),
  tempo: Opt(Schema.Number),
  bpb: Opt(Schema.Number),
  beat: Opt(Schema.Number),
  playing: Opt(Schema.Boolean),
  playing_sequences: Opt(Schema.Number),
  step: Opt(Schema.Number),
  decks: Opt(Schema.Array(RawSeqDeck)),
})
export type RawSeqState = typeof RawSeqState.Type

export const RawSeqPlayheadDeck = Schema.Struct({
  chan: Schema.Number,
  play_state: Opt(Schema.Number),
  play_step: Opt(Schema.Number),
})
export const RawSeqPlayhead = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  beat: Opt(Schema.Number),
  playing: Opt(Schema.Boolean),
  playing_sequences: Opt(Schema.Number),
  step: Opt(Schema.Number),
  decks: Opt(Schema.Array(RawSeqPlayheadDeck)),
})
export type RawSeqPlayhead = typeof RawSeqPlayhead.Type

export const RawSeqSceneSummary = Schema.Struct({
  index: Opt(Schema.Number),
  name: Opt(Null(Schema.String)),
  playing: Opt(Schema.Boolean),
})
export type RawSeqSceneSummary = typeof RawSeqSceneSummary.Type

export const RawSeqScenesReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  scenes: Opt(Schema.Array(RawSeqSceneSummary)),
  active: Opt(Schema.Number),
})
export type RawSeqScenesReply = typeof RawSeqScenesReply.Type

export const RawSeqSceneMutationReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  scenes: Opt(Schema.Array(RawSeqSceneSummary)),
  scene: Opt(Null(Schema.Number)),
})
export type RawSeqSceneMutationReply = typeof RawSeqSceneMutationReply.Type

export const RawSeqSceneStopReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  view: Opt(Null(RawSeqState)),
})
export type RawSeqSceneStopReply = typeof RawSeqSceneStopReply.Type

export const RawSeqHistoryReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  changed: Opt(Schema.Boolean),
  view: Opt(Null(RawSeqState)),
})
export type RawSeqHistoryReply = typeof RawSeqHistoryReply.Type

export const RawSeqTiming = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  metronomeMode: Opt(Schema.Number),
  metronomeVolume: Opt(Schema.Number),
  swingAmount: Opt(Schema.Number),
  swingDiv: Opt(Schema.Number),
  quantize: Opt(Schema.Number),
})
export type RawSeqTiming = typeof RawSeqTiming.Type

export const RawSeqRecordReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  recording: Opt(Schema.Boolean),
  phrase: Opt(Schema.Number),
  chan: Opt(Null(Schema.Number)),
  countIn: Opt(Schema.Number),
  count_in: Opt(Schema.Number),
  quantize: Opt(Schema.Number),
  replace: Opt(Schema.Boolean),
  recorded: Opt(Schema.Number),
  elapsedSecs: Opt(Schema.Number),
  elapsed_secs: Opt(Schema.Number),
  channels: Opt(Schema.Array(Schema.Number)),
  view: Opt(Null(RawSeqState)),
})
export type RawSeqRecordReply = typeof RawSeqRecordReply.Type

export const RawSeqArrangementItem = Schema.Struct({
  phrase: Opt(Schema.Number),
  repeats: Opt(Schema.Number),
})
export type RawSeqArrangementItem = typeof RawSeqArrangementItem.Type

export const RawSeqArrangementReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  items: Opt(Schema.Array(RawSeqArrangementItem)),
  loop: Opt(Schema.Boolean),
  playing: Opt(Schema.Boolean),
  currentIndex: Opt(Null(Schema.Number)),
  currentRepeat: Opt(Schema.Number),
  current_index: Opt(Null(Schema.Number)),
  current_repeat: Opt(Schema.Number),
})
export type RawSeqArrangementReply = typeof RawSeqArrangementReply.Type

export const RawZs3 = Schema.Struct({
  id: Opt(Schema.String),
  title: Opt(Null(Schema.String)),
  index: Opt(Schema.Number),
})
export const RawSnapReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  snapshots: Opt(Schema.Array(Schema.String)),
  current: Opt(Null(Schema.String)),
  zs3: Opt(Schema.Array(RawZs3)),
  current_zs3: Opt(Null(Schema.String)),
  saved: Opt(Null(Schema.String)),
  loaded: Opt(Null(Schema.String)),
  saved_zs3: Opt(Null(Schema.String)),
  loaded_zs3: Opt(Null(Schema.String)),
  title: Opt(Null(Schema.String)),
  changed: Opt(Schema.Boolean),
  message: Opt(Null(Schema.String)),
})
export type RawSnapReply = typeof RawSnapReply.Type

export const RawSetlistItem = Schema.Struct({
  id: Opt(Schema.String),
  kind: Opt(Schema.String),
  snapshot: Opt(Schema.String),
  title: Opt(Schema.String),
  zs3Id: Opt(Null(Schema.String)),
})
export type RawSetlistItem = typeof RawSetlistItem.Type

export const RawSetlistAvailable = Schema.Struct({
  snapshots: Opt(Schema.Array(Schema.String)),
  current: Opt(Null(Schema.String)),
  zs3: Opt(Schema.Array(RawZs3)),
})
export type RawSetlistAvailable = typeof RawSetlistAvailable.Type

export const RawSetlistReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  items: Opt(Schema.Array(RawSetlistItem)),
  activeId: Opt(Null(Schema.String)),
  available: Opt(Null(RawSetlistAvailable)),
  item: Opt(Null(RawSetlistItem)),
  changed: Opt(Schema.Boolean),
})
export type RawSetlistReply = typeof RawSetlistReply.Type

export const RawRouteRule = Schema.Struct({
  dev: Schema.Number,
  lo: Opt(Schema.Number),
  hi: Opt(Schema.Number),
  chan: Schema.Number,
})
export type RawRouteRule = typeof RawRouteRule.Type
export const RawRoutes = Schema.Struct({ routes: Opt(Schema.Array(RawRouteRule)) })
export type RawRoutes = typeof RawRoutes.Type

export const RawFavorite = Schema.Struct({
  engine: Opt(Schema.String),
  bank: Opt(Schema.String),
  preset: Opt(Schema.String),
  name: Opt(Null(Schema.String)),
})
export type RawFavorite = typeof RawFavorite.Type

export const RawFavoritesReply = Schema.Struct({
  ok: Opt(Schema.Boolean),
  error: Opt(Null(Schema.String)),
  favorites: Opt(Schema.Array(RawFavorite)),
  recents: Opt(Schema.Array(RawFavorite)),
  favorite: Opt(Schema.Boolean),
})
export type RawFavoritesReply = typeof RawFavoritesReply.Type

export const RawCmdReply = Schema.Struct({
  sent: Opt(Schema.Boolean),
  id: Opt(Schema.Number),
  zynthian: Opt(Null(RawZynthianState)),
})
export type RawCmdReply = typeof RawCmdReply.Type

export const RawErrorReply = Schema.Struct({ ok: Opt(Schema.Boolean), error: Opt(Null(Schema.String)) })

export const RawHealthCheck = Schema.Struct({
  id: Opt(Schema.String),
  label: Opt(Null(Schema.String)),
  level: Opt(Schema.String),
  detail: Opt(Null(Schema.String)),
})
export type RawHealthCheck = typeof RawHealthCheck.Type

export const RawHealth = Schema.Struct({
  ok: Opt(Schema.Boolean),
  summary: Opt(Null(Schema.String)),
  ts: Opt(Schema.Number),
  checks: Opt(Schema.Array(RawHealthCheck)),
})
export type RawHealth = typeof RawHealth.Type

// ---------------------------------------------------------------------------
// Normalizers

const PAD_MODES: ReadonlyArray<PadMode> = ["stepper", "notes", "roll", "setlist"]
const MIX_FNS: ReadonlyArray<MixFn> = ["none", "volume", "pan", "sendA", "sendB", "stop", "mute", "solo", "arm"]

export const normalizePadMode = (raw: string | null | undefined): PadMode =>
  PAD_MODES.includes(raw as PadMode) ? (raw as PadMode) : "stepper"

export const normalizeMixFn = (raw: string | null | undefined): MixFn =>
  MIX_FNS.includes(raw as MixFn) ? (raw as MixFn) : "none"

export const normalizeMixer = (raw: RawMixer | null | undefined): MixerData => ({
  level: typeof raw?.level === "number" && Number.isFinite(raw.level) ? raw.level : 0.8,
  balance: typeof raw?.balance === "number" && Number.isFinite(raw.balance) ? raw.balance : 0,
  mute: raw?.mute === true,
  solo: raw?.solo === true,
})

export const normalizeController = (raw: RawController): Controller => {
  const symbol = raw.symbol ?? ""
  return {
    symbol,
    name: raw.name ?? symbol,
    value: typeof raw.value === "number" && Number.isFinite(raw.value) ? raw.value : 0,
    min: typeof raw.min === "number" && Number.isFinite(raw.min) ? raw.min : 0,
    max: typeof raw.max === "number" && Number.isFinite(raw.max) ? raw.max : 1,
    default: typeof raw.default === "number" && Number.isFinite(raw.default) ? raw.default : null,
    toggle: raw.toggle === true,
    labels: raw.labels ?? null,
    group: raw.group ?? null,
  }
}

export const normalizeProcessor = (raw: RawProcessor): Processor => {
  const id = Number.isFinite(raw.id) ? Math.round(raw.id ?? 0) : 0
  const kind = raw.kind === "fx" ? "fx" : "synth"
  const engCode = raw.eng_code ?? null
  return {
    id,
    kind,
    name: raw.name ?? engCode ?? (kind === "fx" ? "Effect" : "Instrument"),
    slot: typeof raw.slot === "number" && Number.isFinite(raw.slot) ? Math.round(raw.slot) : null,
    engCode,
    preset: raw.preset ?? null,
    bypassed: raw.bypassed === true,
    controllers: (raw.controllers ?? []).map(normalizeController),
  }
}

export const normalizeDeck = (raw: RawChain): Deck => ({
  id: Math.round(raw.id),
  midiChan:
    typeof raw.midi_chan === "number" && Number.isFinite(raw.midi_chan) ? Math.round(raw.midi_chan) : null,
  title: raw.title ?? null,
  processors: (raw.processors ?? []).map(normalizeProcessor),
  mixer: normalizeMixer(raw.mixer),
})

export const normalizeZynthian = (raw: RawZynthianState | null | undefined): ZynthianState => ({
  chains: (raw?.chains ?? []).map(normalizeDeck),
  devices: (raw?.devices ?? []).map((d) => ({
    zmip: Math.round(d.zmip),
    name: d.name ?? null,
    uid: d.uid ?? null,
  })),
})

export const normalizeBridgeDevice = (raw: RawBridgeDevice, i = 0): BridgeDevice => {
  const index = Number.isFinite(raw.index) ? Math.round(raw.index) : i + 1
  return {
    index,
    name: raw.name ?? `midi device ${index}`,
    aliases: [...(raw.aliases ?? [])],
  }
}

export const normalizeApiState = (raw: RawApiState): ApiState => ({
  midiSlot: raw.midi_slot ?? null,
  audioListeners: Math.max(0, Math.round(raw.audio_listeners ?? 0)),
  devices: (raw.devices ?? []).map(normalizeBridgeDevice),
  ports: raw.ports ?? [],
  zynthian: normalizeZynthian(raw.zynthian),
})

export const normalizeEngine = (raw: {
  readonly code?: string | null | undefined
  readonly name?: string | null | undefined
  readonly cat?: string | null | undefined
  readonly type?: string | null | undefined
}): EngineInfo => {
  const code = raw.code ?? ""
  return {
    code,
    name: raw.name || code,
    cat: raw.cat ?? "",
    type: raw.type ?? "",
  }
}

export const normalizeBank = (raw: { readonly index?: number | undefined; readonly name?: string | null | undefined }): BankInfo => ({
  index: Number.isFinite(raw.index) ? Math.round(raw.index ?? 0) : 0,
  name: raw.name || `Bank ${raw.index ?? 0}`,
})

export const normalizePreset = (raw: { readonly index?: number | undefined; readonly name?: string | null | undefined }): PresetInfo => ({
  index: Number.isFinite(raw.index) ? Math.round(raw.index ?? 0) : 0,
  name: raw.name || `Preset ${raw.index ?? 0}`,
})

export const normalizeCatalog = (raw: RawCatalog): Catalog => ({
  engines: (raw.engines ?? []).map(normalizeEngine),
  banks: (raw.banks ?? []).map(normalizeBank),
  presets: (raw.presets ?? []).map(normalizePreset),
})

export const normalizeLpState = (raw: RawLpState): LpState => ({
  ok: raw.ok !== false,
  padMode: normalizePadMode(raw.padMode),
  mixFn: normalizeMixFn(raw.mixFn),
  armedDeck:
    typeof raw.armedDeck === "number" && Number.isFinite(raw.armedDeck) ? Math.round(raw.armedDeck) : null,
  armedChan: Number.isFinite(raw.armedChan) ? clamp(Math.round(raw.armedChan ?? 0), 0, 15) : 0,
  armedTitle: raw.armedTitle ?? null,
  padPage: clamp(Math.round(raw.padPage ?? 0), 0, 7),
  rollBase: clamp(Math.round(raw.rollBase ?? 48), 0, 120),
  octave: clamp(Math.round(raw.octave ?? 48), 12, 96),
  root: ((Math.round(raw.root ?? 0) % 12) + 12) % 12,
  scale: scaleNameOf(raw.scale),
  playing: raw.playing === true,
  step: Math.max(0, Math.round(raw.step ?? 0)),
  devices: (raw.devices ?? []).map((d) => ({
    name: d.name ?? "Launchpad",
    capture: Number.isFinite(d.capture) ? Math.round(d.capture ?? 0) : 0,
    zmip: typeof d.zmip === "number" && Number.isFinite(d.zmip) ? Math.round(d.zmip) : null,
    kind: d.kind ?? "lpx",
  })),
  decks: (raw.decks ?? []).map((d, i) => ({
    id: Number.isFinite(d.id) ? Math.round(d.id ?? i) : i,
    title: d.title || `Deck ${d.id ?? i}`,
    chan: typeof d.chan === "number" && Number.isFinite(d.chan) ? Math.round(d.chan) : null,
    level: Number.isFinite(d.level) ? d.level ?? 0 : 0,
    balance: Number.isFinite(d.balance) ? d.balance ?? 0 : 0,
    mute: d.mute === true,
    solo: d.solo === true,
  })),
  leds: {
    grid: raw.leds?.grid ?? [],
    top: raw.leds?.top ?? [],
    right: raw.leds?.right ?? [],
  },
  programmer: raw.programmer === true,
  setlistPage: clamp(Math.round(raw.setlistPage ?? 0), 0, 1),
  setlistActiveId: raw.setlistActiveId ?? null,
  setlistItems: (raw.setlistItems ?? [])
    .filter((item) => typeof item.id === "string" && item.id !== "")
    .map((item) => ({ id: item.id ?? "", title: item.title ?? "" })),
})

const EMPTY_LP_FALLBACK = EMPTY_LP

export const lpStateOrDefault = (raw: RawLpState | null | undefined): LpState =>
  raw === null || raw === undefined ? EMPTY_LP_FALLBACK : normalizeLpState(raw)

export const normalizeSeqNote = (raw: RawSeqNote): SeqNote => ({
  step: Math.max(0, Math.round(raw.step ?? 0)),
  note: clampNote(raw.note ?? 0),
  velocity: clamp(Math.round(raw.velocity ?? 100), 0, 127),
  duration: typeof raw.duration === "number" && Number.isFinite(raw.duration) ? raw.duration : 1,
})

export const normalizeSeqDeck = (raw: RawSeqDeck): SeqDeckState => ({
  chan: clamp(Math.round(raw.chan), 0, 15),
  scene: Math.round(raw.scene ?? 0),
  phrase: Math.round(raw.phrase ?? 0),
  sequence: Math.round(raw.sequence ?? 0),
  track: Math.round(raw.track ?? 0),
  pattern:
    typeof raw.pattern === "number" && Number.isFinite(raw.pattern) ? Math.round(raw.pattern) : null,
  beats: Math.max(0, Math.round(raw.beats ?? 0)),
  steps: Math.max(0, Math.round(raw.steps ?? 0)),
  stepsPerBeat: Math.max(0, Math.round(raw.steps_per_beat ?? 0)),
  clocksPerStep: Math.max(0, Math.round(raw.clocks_per_step ?? 0)),
  playState: Math.max(0, Math.round(raw.play_state ?? 0)),
  playStep: Math.max(0, Math.round(raw.play_step ?? 0)),
  notes: (raw.notes ?? []).map(normalizeSeqNote),
})

export const normalizeSeqState = (raw: RawSeqState): SeqState => ({
  ok: raw.ok !== false,
  scene: Math.round(raw.scene ?? 0),
  phrase: Math.round(raw.phrase ?? 0),
  tempo: typeof raw.tempo === "number" && Number.isFinite(raw.tempo) ? raw.tempo : 120,
  bpb: Math.max(0, Math.round(raw.bpb ?? 4)),
  beat: Math.max(0, Math.round(raw.beat ?? 0)),
  playing: raw.playing === true,
  playingSequences: Math.max(0, Math.round(raw.playing_sequences ?? 0)),
  step: Math.max(0, Math.round(raw.step ?? 0)),
  decks: (raw.decks ?? []).map(normalizeSeqDeck),
})

export const normalizeSeqPlayhead = (raw: RawSeqPlayhead): SeqPlayhead => ({
  ok: raw.ok !== false,
  beat: Math.max(0, Math.round(raw.beat ?? 0)),
  playing: raw.playing === true,
  playingSequences: Math.max(0, Math.round(raw.playing_sequences ?? 0)),
  step: Math.max(0, Math.round(raw.step ?? 0)),
  decks: (raw.decks ?? []).map(
    (d): SeqPlayheadDeck => ({
      chan: clamp(Math.round(d.chan), 0, 15),
      playState: Math.max(0, Math.round(d.play_state ?? 0)),
      playStep: Math.max(0, Math.round(d.play_step ?? 0)),
    }),
  ),
})

const seqSceneName = (raw: string | null | undefined, index: number): string => {
  const trimmed = (raw ?? "").trim()
  if (trimmed === "") return `Scene ${index + 1}`
  return Array.from(trimmed).slice(0, 64).join("")
}

export const normalizeSeqSceneSummary = (
  raw: RawSeqSceneSummary,
  fallbackIndex = 0,
): SeqSceneSummary => {
  const index =
    typeof raw.index === "number" && Number.isFinite(raw.index)
      ? Math.max(0, Math.round(raw.index))
      : fallbackIndex
  return { index, name: seqSceneName(raw.name, index), playing: raw.playing === true }
}

export const normalizeSeqScenes = (
  raw: ReadonlyArray<RawSeqSceneSummary>,
): SeqSceneSummary[] => {
  const byIndex = new Map<number, SeqSceneSummary>()
  raw.forEach((entry, i) => {
    const scene = normalizeSeqSceneSummary(entry, i)
    if (!byIndex.has(scene.index)) byIndex.set(scene.index, scene)
  })
  return [...byIndex.values()].sort((a, b) => a.index - b.index)
}

export interface NormalizedSeqScenesReply {
  readonly ok: boolean
  readonly error: string | null
  readonly scenes: SeqSceneSummary[]
  readonly active: number
}

export const normalizeSeqScenesReply = (raw: RawSeqScenesReply): NormalizedSeqScenesReply => ({
  ok: raw.ok !== false,
  error: raw.error ?? null,
  scenes: normalizeSeqScenes(raw.scenes ?? []),
  active:
    typeof raw.active === "number" && Number.isFinite(raw.active)
      ? Math.max(0, Math.round(raw.active))
      : 0,
})

export interface NormalizedSeqSceneMutationReply {
  readonly ok: boolean
  readonly error: string | null
  readonly scenes: SeqSceneSummary[]
  readonly scene: number | null
}

export const normalizeSeqSceneMutationReply = (
  raw: RawSeqSceneMutationReply,
): NormalizedSeqSceneMutationReply => ({
  ok: raw.ok !== false,
  error: raw.error ?? null,
  scenes: normalizeSeqScenes(raw.scenes ?? []),
  scene:
    typeof raw.scene === "number" && Number.isFinite(raw.scene)
      ? Math.max(0, Math.round(raw.scene))
      : null,
})

export interface NormalizedSeqSceneStopReply {
  readonly ok: boolean
  readonly error: string | null
  readonly view: SeqState | null
}

export const normalizeSeqSceneStopReply = (raw: RawSeqSceneStopReply): NormalizedSeqSceneStopReply => ({
  ok: raw.ok !== false,
  error: raw.error ?? null,
  view: raw.view === null || raw.view === undefined ? null : normalizeSeqState(raw.view),
})

export interface NormalizedSeqHistoryReply {
  readonly ok: boolean
  readonly error: string | null
  readonly changed: boolean
  readonly view: SeqState | null
}

export const normalizeSeqHistoryReply = (raw: RawSeqHistoryReply): NormalizedSeqHistoryReply => ({
  ok: raw.ok !== false,
  error: raw.error ?? null,
  changed: raw.changed === true,
  view: raw.view === null || raw.view === undefined ? null : normalizeSeqState(raw.view),
})

const timingInt = (value: number | undefined, fallback: number, min: number, max: number): number =>
  typeof value === "number" && Number.isFinite(value) ? clamp(Math.round(value), min, max) : fallback

const timingNumber = (
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number =>
  typeof value === "number" && Number.isFinite(value) ? clamp(value, min, max) : fallback

export const normalizeSeqTiming = (raw: RawSeqTiming): SeqTiming => ({
  metronomeMode: timingInt(raw.metronomeMode, DEFAULT_SEQ_TIMING.metronomeMode, 0, 5),
  metronomeVolume: timingNumber(
    raw.metronomeVolume,
    DEFAULT_SEQ_TIMING.metronomeVolume,
    0,
    1,
  ),
  swingAmount: timingNumber(raw.swingAmount, DEFAULT_SEQ_TIMING.swingAmount, 0, 1),
  swingDiv: timingInt(raw.swingDiv, DEFAULT_SEQ_TIMING.swingDiv, 1, 1024),
  quantize: timingInt(raw.quantize, DEFAULT_SEQ_TIMING.quantize, 0, 16),
})

export interface NormalizedSeqTimingReply {
  readonly ok: boolean
  readonly error: string | null
  readonly timing: SeqTiming
}

export const normalizeSeqTimingReply = (raw: RawSeqTiming): NormalizedSeqTimingReply => ({
  ok: raw.ok !== false,
  error: raw.error ?? null,
  timing: normalizeSeqTiming(raw),
})

const RECORD_QUANTIZE_CHOICES: ReadonlyArray<number> = [1, 2, 3, 4, 6, 8, 16]

export const normalizeSeqRecordStatus = (raw: RawSeqRecordReply): SeqRecordStatus => {
  const quantizeRaw = raw.quantize
  const quantize =
    typeof quantizeRaw === "number" &&
    Number.isFinite(quantizeRaw) &&
    RECORD_QUANTIZE_CHOICES.includes(Math.round(quantizeRaw))
      ? Math.round(quantizeRaw)
      : 1
  const elapsedRaw = raw.elapsedSecs ?? raw.elapsed_secs
  const recordedRaw = raw.recorded
  const chanRaw = raw.chan
  return {
    recording: raw.recording === true,
    phrase: timingInt(raw.phrase, 0, 0, 255),
    chan:
      typeof chanRaw === "number" && Number.isFinite(chanRaw)
        ? clamp(Math.round(chanRaw), 0, 15)
        : null,
    countIn: timingInt(raw.countIn ?? raw.count_in, 0, 0, 4),
    quantize,
    replace: raw.replace === true,
    recorded:
      typeof recordedRaw === "number" && Number.isFinite(recordedRaw)
        ? Math.max(0, Math.round(recordedRaw))
        : 0,
    elapsedSecs:
      typeof elapsedRaw === "number" && Number.isFinite(elapsedRaw)
        ? Math.max(0, elapsedRaw)
        : 0,
  }
}

export interface NormalizedSeqRecordReply {
  readonly ok: boolean
  readonly error: string | null
  readonly status: SeqRecordStatus
  readonly recorded: number
  readonly channels: number[]
  readonly view: SeqState | null
}

export const normalizeSeqRecordReply = (
  raw: RawSeqRecordReply,
): NormalizedSeqRecordReply => {
  const status = normalizeSeqRecordStatus(raw)
  const recorded =
    typeof raw.recorded === "number" && Number.isFinite(raw.recorded)
      ? Math.max(0, Math.round(raw.recorded))
      : status.recorded
  const channelSet = new Set<number>()
  for (const value of raw.channels ?? []) {
    if (typeof value === "number" && Number.isFinite(value)) {
      channelSet.add(clamp(Math.round(value), 0, 15))
    }
  }
  const channels = [...channelSet].sort((a, b) => a - b)
  return {
    ok: raw.ok !== false,
    error: raw.error ?? null,
    status: { ...status, recorded },
    recorded,
    channels,
    view: raw.view === null || raw.view === undefined ? null : normalizeSeqState(raw.view),
  }
}

const MAX_ARRANGEMENT_ITEMS = 32

export const normalizeSeqArrangementItems = (
  raw: ReadonlyArray<RawSeqArrangementItem>,
): SeqArrangementItem[] => {
  const items: SeqArrangementItem[] = []
  for (const entry of raw) {
    if (items.length >= MAX_ARRANGEMENT_ITEMS) break
    const phraseRaw = entry.phrase
    if (typeof phraseRaw !== "number" || !Number.isFinite(phraseRaw)) continue
    const phrase = clamp(Math.round(phraseRaw), 0, 255)
    const repeatsRaw = entry.repeats
    const repeats =
      typeof repeatsRaw === "number" && Number.isFinite(repeatsRaw)
        ? clamp(Math.round(repeatsRaw), 1, 32)
        : 1
    items.push({ phrase, repeats })
  }
  return items
}

export const normalizeSeqArrangementView = (
  raw: RawSeqArrangementReply,
): SeqArrangementView => {
  const currentIndexRaw =
    raw.currentIndex !== undefined ? raw.currentIndex : raw.current_index
  const currentRepeatRaw =
    raw.currentRepeat !== undefined ? raw.currentRepeat : raw.current_repeat
  return {
    items: normalizeSeqArrangementItems(raw.items ?? []),
    loop: raw.loop === true,
    playing: raw.playing === true,
    currentIndex:
      typeof currentIndexRaw === "number" && Number.isFinite(currentIndexRaw)
        ? clamp(Math.round(currentIndexRaw), 0, 255)
        : null,
    currentRepeat:
      typeof currentRepeatRaw === "number" && Number.isFinite(currentRepeatRaw)
        ? Math.max(0, Math.round(currentRepeatRaw))
        : 0,
  }
}

export interface NormalizedSeqArrangementReply {
  readonly ok: boolean
  readonly error: string | null
  readonly view: SeqArrangementView | null
}

export const normalizeSeqArrangementReply = (
  raw: RawSeqArrangementReply,
): NormalizedSeqArrangementReply => ({
  ok: raw.ok !== false,
  error: raw.error ?? null,
  view: raw.ok === false ? null : normalizeSeqArrangementView(raw),
})

export interface NormalizedSnapReply {
  readonly ok: boolean
  readonly error: string | null
  readonly view: SnapshotView | null
  readonly saved: string | null
  readonly loaded: string | null
  readonly savedZs3: string | null
  readonly loadedZs3: string | null
  readonly title: string | null
  readonly changed: boolean | null
  readonly message: string | null
}

export const normalizeSnapReply = (raw: RawSnapReply): NormalizedSnapReply => {
  const zs3: Zs3[] = (raw.zs3 ?? []).map((z, i) => ({
    id: z.id ?? `zs3:${i}`,
    title: z.title ?? "",
    index: Number.isFinite(z.index) ? Math.round(z.index ?? i) : i,
  }))
  const hasView = raw.snapshots !== undefined
  const view: SnapshotView | null = hasView
    ? {
        snapshots: raw.snapshots ?? [],
        current: raw.current ?? null,
        zs3,
        currentZs3: raw.current_zs3 ?? null,
      }
    : null
  return {
    ok: raw.ok !== false,
    error: raw.error ?? null,
    view,
    saved: raw.saved ?? null,
    loaded: raw.loaded ?? null,
    savedZs3: raw.saved_zs3 ?? null,
    loadedZs3: raw.loaded_zs3 ?? null,
    title: raw.title ?? null,
    changed: raw.changed ?? null,
    message: raw.message ?? null,
  }
}

export const normalizeRouteRule = (raw: RawRouteRule): RouteRule => ({
  dev: Math.round(raw.dev),
  lo: clamp(Math.round(raw.lo ?? 0), 0, 127),
  hi: clamp(Math.round(raw.hi ?? 127), 0, 127),
  chan: clamp(Math.round(raw.chan), 0, 15),
})

export const normalizeRoutes = (raw: RawRoutes): RouteRule[] =>
  (raw.routes ?? [])
    // Pass-through rules (legacy chan -1) are not deck zones: native/unrouted
    // mode is represented by having no zones for the capture.
    .filter((r) => Number.isFinite(r.chan) && r.chan >= 0 && r.chan <= 15)
    .map(normalizeRouteRule)

const charLen = (value: string): number => Array.from(value).length

const trimToChars = (value: string, max: number): string => {
  const chars = Array.from(value)
  return chars.length <= max ? value : chars.slice(0, max).join("")
}

const normalizeFavoriteEntries = (
  raw: ReadonlyArray<RawFavorite> | undefined,
  cap: number,
): FavoritePreset[] => {
  const out: FavoritePreset[] = []
  for (const item of raw ?? []) {
    if (out.length >= cap) break
    const engine = (item.engine ?? "").trim()
    const bank = (item.bank ?? "").trim()
    const preset = (item.preset ?? "").trim()
    if (engine === "" || bank === "" || preset === "") continue
    if (
      charLen(engine) > MAX_FAVORITE_FIELD_CHARS ||
      charLen(bank) > MAX_FAVORITE_FIELD_CHARS ||
      charLen(preset) > MAX_FAVORITE_FIELD_CHARS
    ) {
      continue
    }
    const rawName = (item.name ?? "").trim()
    const name =
      rawName === ""
        ? `${bank}/${preset}`
        : trimToChars(rawName, MAX_FAVORITE_FIELD_CHARS)
    const entry: FavoritePreset = { engine, bank, preset, name }
    if (out.some((existing) => favoriteKey(existing) === favoriteKey(entry))) continue
    out.push(entry)
  }
  return out
}

export interface NormalizedFavoritesReply {
  readonly ok: boolean
  readonly error: string | null
  readonly favorites: ReadonlyArray<FavoritePreset>
  readonly recents: ReadonlyArray<FavoritePreset>
  readonly favorite: boolean | null
}

export const normalizeFavoritesReply = (
  raw: RawFavoritesReply,
): NormalizedFavoritesReply => ({
  ok: raw.ok !== false,
  error: raw.error ?? null,
  favorites: normalizeFavoriteEntries(raw.favorites, MAX_FAVORITES),
  recents: normalizeFavoriteEntries(raw.recents, MAX_RECENTS),
  favorite: typeof raw.favorite === "boolean" ? raw.favorite : null,
})

// ---------------------------------------------------------------------------
// Setlist

/** `dir/name.zss` -> `name`: the label a snapshot item falls back to. */
const snapshotLabel = (snapshot: string): string => {
  const base = (snapshot.split("/").pop() ?? snapshot).trim()
  const stem = base.toLowerCase().endsWith(".zss") ? base.slice(0, -4).trim() : base
  return stem === "" ? base : stem
}

export const normalizeSetlistItem = (raw: RawSetlistItem): SetlistItem | null => {
  const id = (raw.id ?? "").trim()
  const snapshot = (raw.snapshot ?? "").trim()
  if (id === "" || snapshot === "") return null
  const kind: SetlistKind = raw.kind === "zs3" ? "zs3" : "snapshot"
  const zs3Id = kind === "zs3" ? (raw.zs3Id ?? "").trim() : ""
  // A ZS3 item without its ZS3 id cannot be loaded; drop it like the server does.
  if (kind === "zs3" && zs3Id === "") return null
  const rawTitle = (raw.title ?? "").trim()
  const title =
    rawTitle !== ""
      ? rawTitle
      : kind === "zs3"
        ? zs3Id
        : snapshotLabel(snapshot)
  return {
    id,
    kind,
    snapshot,
    title,
    zs3Id: kind === "zs3" ? zs3Id : null,
  }
}

export const normalizeSetlistAvailable = (
  raw: RawSetlistAvailable | null | undefined,
): SetlistAvailable => ({
  snapshots: [...(raw?.snapshots ?? [])],
  current: raw?.current ?? null,
  zs3: (raw?.zs3 ?? []).map((z, i) => ({
    id: z.id ?? `zs3:${i}`,
    title: z.title ?? "",
    index: Number.isFinite(z.index) ? Math.round(z.index ?? i) : i,
  })),
})

export interface NormalizedSetlistReply {
  readonly ok: boolean
  readonly error: string | null
  readonly view: SetlistView
  readonly item: SetlistItem | null
  readonly changed: boolean | null
}

export const normalizeSetlistReply = (raw: RawSetlistReply): NormalizedSetlistReply => {
  const items: SetlistItem[] = []
  for (const rawItem of raw.items ?? []) {
    const item = normalizeSetlistItem(rawItem)
    if (item !== null && !items.some((existing) => existing.id === item.id)) items.push(item)
  }
  const activeId =
    typeof raw.activeId === "string" && items.some((item) => item.id === raw.activeId)
      ? raw.activeId
      : null
  return {
    ok: raw.ok !== false,
    error: raw.error ?? null,
    view: { items, activeId, available: normalizeSetlistAvailable(raw.available) },
    item: raw.item === null || raw.item === undefined ? null : normalizeSetlistItem(raw.item),
    changed: raw.changed ?? null,
  }
}

/** Unknown or missing check levels are surfaced as `warn`, never silently `ok`. */
export const normalizeHealthLevel = (raw: string | null | undefined): HealthLevel =>
  raw === "ok" || raw === "warn" || raw === "fail" ? raw : "warn"

export interface NormalizedBackupRestoreReply {
  readonly ok: boolean
  readonly restored: ReadonlyArray<string>
  readonly restartRequired: ReadonlyArray<string>
  readonly error: string | null
}

/** `POST /api/restore` reply: restored file names plus the restart scope. */
export const normalizeBackupRestoreReply = (
  raw: RawBackupRestoreReply,
): NormalizedBackupRestoreReply => ({
  ok: raw.ok === true,
  restored: [...(raw.restored ?? [])],
  restartRequired: [...(raw.restart_required ?? [])],
  error: raw.error ?? null,
})

export const normalizeHealth = (raw: RawHealth): HealthReport => {
  const checks: HealthCheck[] = (raw.checks ?? []).map((c, i) => {
    const rawId = (c.id ?? "").trim()
    const id = rawId !== "" ? rawId : `check-${i}`
    const rawLabel = (c.label ?? "").trim()
    return {
      id,
      label: rawLabel !== "" ? rawLabel : id,
      level: normalizeHealthLevel(c.level),
      detail: c.detail ?? "",
    }
  })
  const failed = checks.filter((c) => c.level === "fail").length
  const warned = checks.filter((c) => c.level === "warn").length
  const ok = raw.ok === false ? false : failed === 0
  const rawSummary = (raw.summary ?? "").trim()
  const summary =
    rawSummary !== ""
      ? rawSummary
      : failed > 0
        ? `${failed} check${failed === 1 ? "" : "s"} failed`
        : warned > 0
          ? `ok with ${warned} warning${warned === 1 ? "" : "s"}`
          : "all systems ok"
  const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) ? Math.round(raw.ts) : 0
  return { ok, summary, ts, checks }
}

export const EMPTY_LP_STATE = EMPTY_LP
