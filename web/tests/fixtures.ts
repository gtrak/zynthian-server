import {
  DEFAULT_PROPS,
  EMPTY_MODEL,
  type AppModel,
  type Controller,
  type Deck,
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

export const seqStateFixture = (overrides: Partial<{ tempo: number; playing: boolean; step: number }> = {}) => ({
  ok: true,
  scene: 0,
  phrase: 0,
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
      phrase: 0,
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
      phrase: 0,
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
    audioOutputs: { _tag: "Ready", devices: [{ deviceId: "speaker", label: "Built-in" }] },
  })
