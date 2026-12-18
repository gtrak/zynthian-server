import {
  DEFAULT_PROPS,
  EMPTY_MODEL,
  MPK_DEFAULT_KNOB_ACTIONS,
  type AppModel,
  type Controller,
  type Deck,
  type MpkState,
  type Processor,
} from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"

export const ctrls = (): Controller[] => [
  { symbol: "volume", name: "volume", value: 96, min: 0, max: 127, default: 96, toggle: false, labels: null, group: "Params" },
  { symbol: "panning", name: "panning", value: 64, min: 0, max: 127, default: 64, toggle: false, labels: null, group: "Params" },
  { symbol: "filter cutoff", name: "filter cutoff", value: 80, min: 0, max: 127, default: 64, toggle: false, labels: null, group: "Params" },
  { symbol: "attack", name: "attack", value: 10, min: 0, max: 127, default: 0, toggle: false, labels: null, group: "Env" },
  { symbol: "release", name: "release", value: 30, min: 0, max: 127, default: 0, toggle: false, labels: null, group: "Env" },
  { symbol: "bypass", name: "bypass", value: 0, min: 0, max: 1, default: 0, toggle: true, labels: ["off", "on"], group: "Misc" },
]

export const proc = (id: number, kind: "synth" | "fx", name: string, preset: string | null = "Init", controllers?: Controller[]): Processor => ({
  id,
  kind,
  name,
  slot: kind === "synth" ? 1 : 2,
  engCode: name,
  preset,
  bypassed: false,
  controllers: controllers ?? ctrls(),
})

export const deck = (id: number, title: string | null, chan: number | null, synth: string | null, preset: string | null = "Init", fx: string[] = []): Deck => {
  const processors: Processor[] = []
  if (synth !== null) processors.push(proc(100 + id, "synth", synth, preset))
  fx.forEach((f, i) => processors.push(proc(200 + id + i, "fx", f, "Default")))
  return {
    id,
    midiChan: chan,
    title,
    processors,
    mixer: { level: 0.8, balance: 0, mute: false, solo: false },
  }
}

export const baseModel = (): AppModel => {
  const model = EMPTY_MODEL(DEFAULT_PROPS)
  return {
    ...model,
    z: {
      chains: [
        deck(0, "Main", null, null, null),
        deck(2, "ZynAddSubFX", 0, "ZynAddSubFX", "Brass", ["Reverb"]),
        deck(3, "RipplerX", 1, "RipplerX", "Bells"),
        deck(4, "Surge XT", 2, "Surge XT", "Init"),
      ],
      devices: [
        { zmip: 0, name: "LPK25 MIDI 1", uid: "USB:1.1.4/LPK25 IN 1" },
        { zmip: 1, name: "Launchpad X LPX DAW", uid: "LPX DAW" },
      ],
      // Legacy snapshot: no server timestamp and no active chain reported.
      ts: 0,
      activeChainId: null,
    },
    bridgeDevices: [
      { index: 1, name: "LPK25 MIDI 1", aliases: ["USB:1.1.4/LPK25 IN 1", "LPK25"] },
      { index: 3, name: "Launchpad X LPX DAW", aliases: [] },
    ],
    focusDeckId: 2,
    lp: {
      ...model.lp,
      ok: true,
      armedDeck: 2,
      armedChan: 0,
      armedTitle: "ZynAddSubFX",
      decks: [
        { id: 2, title: "ZynAddSubFX", chan: 0, level: 0.8, balance: 0, mute: false, solo: false },
        { id: 3, title: "RipplerX", chan: 1, level: 0.8, balance: 0, mute: false, solo: false },
        { id: 4, title: "Surge XT", chan: 2, level: 0.8, balance: 0, mute: false, solo: false },
      ],
      devices: [
        { name: "Launchpad X LPX DAW", capture: 3, zmip: 1, kind: "lpx" },
      ],
      leds: { grid: new Array(64).fill(0), top: new Array(8).fill(0), right: new Array(8).fill(0) },
      programmer: true,
    },
  }
}

export const seqStateFixture = (
  overrides: Partial<{ tempo: number; playing: boolean; step: number; phrase: number }> = {},
) => ({
  ok: true,
  scene: 0,
  phrase: overrides.phrase ?? 0,
  tempo: overrides.tempo ?? 120,
  bpb: 4,
  beat: 0,
  playing: overrides.playing ?? false,
  playingSequences: 0,
  step: overrides.step ?? 0,
  decks: [
    {
      chan: 0,
      scene: 0,
      phrase: overrides.phrase ?? 0,
      sequence: 0,
      track: 0,
      pattern: 1,
      beats: 4,
      steps: 16,
      stepsPerBeat: 4,
      clocksPerStep: 6,
      playState: 0,
      playStep: 0,
      notes: [
        { step: 0, note: 60, velocity: 100, duration: 1 },
        { step: 2, note: 67, velocity: 90, duration: 1 },
      ],
    },
    {
      chan: 1,
      scene: 0,
      phrase: overrides.phrase ?? 0,
      sequence: 1,
      track: 0,
      pattern: 2,
      beats: 4,
      steps: 16,
      stepsPerBeat: 4,
      clocksPerStep: 6,
      playState: 0,
      playStep: 0,
      notes: [],
    },
  ],
})

export const healthReportFixture = (overrides: Partial<{
  ok: boolean
  summary: string
  ts: number
  checks: Array<{ id: string; label: string; level: "ok" | "warn" | "fail"; detail: string }>
}> = {}) => ({
  ok: overrides.ok ?? true,
  summary: overrides.summary ?? "all systems ok",
  ts: overrides.ts ?? 1700000000,
  checks: overrides.checks ?? [
    { id: "jack", label: "JACK", level: "ok" as const, detail: "1 device(s), 10 port(s), webui client present" },
    { id: "bridge", label: "Bridge", level: "ok" as const, detail: "zynthian-bridge ping ok" },
    { id: "ctrldev", label: "Controller", level: "ok" as const, detail: "age 1s, 1 device(s), zmip 3" },
    { id: "decks", label: "Decks", level: "ok" as const, detail: "2 deck(s): ZynAddSubFX ch0, RipplerX ch1" },
    { id: "routes", label: "Routes", level: "ok" as const, detail: "1 route(s) resolved" },
    { id: "audio", label: "Audio", level: "ok" as const, detail: "0 listener(s)" },
    { id: "power", label: "Power", level: "ok" as const, detail: "throttled=0x0" },
  ],
})

export const seqScenesFixture = () => [
  { index: 0, name: "Scene 1", playing: false },
  { index: 1, name: "Verse", playing: false },
]

export const seqTimingFixture = () => ({
  metronomeMode: 0,
  metronomeVolume: 1,
  swingAmount: 0,
  swingDiv: 4,
  quantize: 0,
})

export const seqRecordStatusFixture = (
  overrides: {
    readonly recording?: boolean
    readonly phrase?: number
    readonly chan?: number | null
    readonly countIn?: number
    readonly quantize?: number
    readonly replace?: boolean
    readonly recorded?: number
    readonly elapsedSecs?: number
    readonly notes?: ReadonlyArray<{
      readonly chan: number
      readonly step: number
      readonly note: number
      readonly velocity: number
      readonly duration: number
    }>
  } = {},
) => ({
  recording: overrides.recording ?? false,
  phrase: overrides.phrase ?? 0,
  chan: overrides.chan ?? null,
  countIn: overrides.countIn ?? 0,
  quantize: overrides.quantize ?? 1,
  replace: overrides.replace ?? false,
  recorded: overrides.recorded ?? 0,
  elapsedSecs: overrides.elapsedSecs ?? 0,
  notes: [...(overrides.notes ?? [])],
})

export const seqArrangementViewFixture = (
  overrides: {
    readonly items?: ReadonlyArray<{ readonly phrase: number; readonly repeats: number }>
    readonly loop?: boolean
    readonly playing?: boolean
    readonly currentIndex?: number | null
    readonly currentRepeat?: number
  } = {},
) => ({
  items: [...(overrides.items ?? [{ phrase: 0, repeats: 1 }])].map((item) => ({
    phrase: item.phrase,
    repeats: item.repeats,
  })),
  loop: overrides.loop ?? false,
  playing: overrides.playing ?? false,
  currentIndex: overrides.currentIndex ?? null,
  currentRepeat: overrides.currentRepeat ?? 0,
})

export const mpkStateFixture = (overrides: Partial<MpkState> = {}): MpkState => ({
  ok: true,
  rev: 0,
  devices: [
    {
      name: "MPK mini play",
      capture: 3,
      zmip: 2,
      kind: "gen1",
      ccs: [48, 49, 50, 51, 52, 53, 54, 55],
    },
  ],
  owned: true,
  keysChan: null,
  padsChan: null,
  keysTarget: 0,
  padsTarget: 0,
  keysTitle: "ZynAddSubFX",
  padsTitle: "ZynAddSubFX",
  focusedDeck: 2,
  focusedTitle: "ZynAddSubFX",
  focusedChan: 0,
  focusedEngine: "ZynAddSubFX",
  focusedBank: null,
  focusedPreset: "Brass",
  knobActions: [...MPK_DEFAULT_KNOB_ACTIONS],
  knobCcs: [48, 49, 50, 51, 52, 53, 54, 55],
  knobValues: [null, null, null, null, null, null, null, null],
  lastAction: null,
  decks: [
    {
      id: 2,
      title: "ZynAddSubFX",
      chan: 0,
      engine: "ZynAddSubFX",
      bank: null,
      preset: "Brass",
      focused: true,
    },
    {
      id: 3,
      title: "RipplerX",
      chan: 1,
      engine: "RipplerX",
      bank: null,
      preset: "Bells",
      focused: false,
    },
    {
      id: 4,
      title: "Drums",
      chan: 9,
      engine: "FluidSynth",
      bank: null,
      preset: "Kit",
      focused: false,
    },
  ],
  ...overrides,
})

export const bootstrappedMsg = (model: AppModel = baseModel()): AppMessage =>
  AppMessage.Bootstrapped({
    state: {
      midiSlot: "ZynMidiRouter:dev3_in",
      audioListeners: 0,
      devices: model.bridgeDevices,
      ports: ["system:midi_capture_1", "system:midi_capture_3"],
      zynthian: model.z,
    },
    stateError: null,
    lp: model.lp,
    lpError: null,
    seq: seqStateFixture(),
    seqError: null,
    seqScenes: { scenes: seqScenesFixture(), active: 0 },
    seqScenesError: null,
    seqTiming: seqTimingFixture(),
    seqTimingError: null,
    health: healthReportFixture(),
    healthError: null,
    audioOutputs: { _tag: "Ready", devices: [{ deviceId: "speaker", label: "Built-in" }] },
  })
