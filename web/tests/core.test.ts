import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import {
  SCALE_ORDER,
  type AppModel,
  type SeqState,
} from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import {
  clamp,
  defaultSeqNote,
  isWhite,
  keyboardEnd,
  noteLabel,
  padNote,
  parseNoteBound,
  pitchName,
  scaleNameOf,
  DEFAULT_SEQ_NOTES,
} from "../core/pitch.js"
import {
  borderAt,
  effectiveCanvasSize,
  hitSurface,
  keyAt,
  keyGeometry,
  keyboardSpanForWidth,
  knobValueDuringDrag,
  padAt,
  padGeom,
  padCenter,
  rightCenter,
  topCenter,
  velocityAt,
} from "../core/canvas.js"
import {
  isCompactViewport,
  moreTitle,
  navTabRoute,
  parentRoute,
  routeHash,
  routeOfHash,
  routeTab,
  soundTabOfRoute,
} from "../core/navigation.js"
import {
  decodeHistoryState,
  encodeDevFollow,
  parseDevFollow,
  readInitialProps,
} from "../core/prefs.js"
import {
  RawApiState,
  RawController,
  RawLpState,
  normalizeApiState,
  normalizeController,
  normalizeLpState,
  normalizeMixer,
  normalizeSnapReply,
  normalizeSeqState,
  normalizeSeqPlayhead,
  normalizeRoutes,
} from "../core/normalize.js"
import {
  monitorButtonText,
  monitorLatencyText,
  monitorPillText,
  monitorTargetFrames,
  monitorFloorFrames,
  monitorToggleIntent,
  monitorActive,
  monitorPlaybackLatencyMs,
} from "../core/monitor.js"
import {
  initialSnapshotOpenState,
  snapshotExists,
  snapshotLoadedNotice,
  validateSnapshotName,
  zs3Notice,
  zs3SavedNotice,
  zs3Title,
} from "../core/snapshots.js"
import {
  jitterHealthyTick,
  jitterMaxFrames,
  jitterSlackFrames,
  jitterTrimFrames,
  jitterUnderrunTarget,
} from "../core/jitter.js"
import { KEY_SEMITONES, keyDownMessage, keyUpMessage } from "../core/shortcuts.js"
import { formatControllerValue, physicalDevices } from "../core/decks.js"
import { baseModel } from "./fixtures.js"

describe("pitch and scales", () => {
  test("padNote ascends through the scale and clamps to MIDI", () => {
    expect(padNote(0, "minor pentatonic", 0, 48)).toBe(60)
    expect(padNote(1, "minor pentatonic", 0, 48)).toBe(63)
    expect(padNote(4, "minor pentatonic", 0, 48)).toBe(70)
    expect(padNote(5, "minor pentatonic", 0, 48)).toBe(72)
    expect(padNote(64, "chromatic", 0, 48)).toBe(124)
    expect(padNote(64, "chromatic", 11, 96)).toBe(127)
  })
  test("scaleNameOf falls back to minor pentatonic", () => {
    expect(scaleNameOf("dorian")).toBe("dorian")
    expect(scaleNameOf("weird")).toBe("minor pentatonic")
    expect(SCALE_ORDER).toContain("chromatic")
  })
  test("defaultSeqNote follows column order and note prefs", () => {
    const decks = [...Array(3)].map((_, i) => ({ id: i + 1, midiChan: i, processors: [], mixer: { level: 0.8, balance: 0, mute: false, solo: false }, title: null }))
    expect(defaultSeqNote(decks, [], 0)).toBe(DEFAULT_SEQ_NOTES[0])
    expect(defaultSeqNote(decks, [], 1)).toBe(DEFAULT_SEQ_NOTES[1])
    expect(defaultSeqNote(decks, [{ chan: 0, note: 42 }], 0)).toBe(42)
  })
  test("parseNoteBound accepts 0 and clamps", () => {
    expect(parseNoteBound("0", 127)).toBe(0)
    expect(parseNoteBound("", 127)).toBe(127)
    expect(parseNoteBound("nope", 12)).toBe(12)
    expect(parseNoteBound("200", 0)).toBe(127)
    expect(parseNoteBound("-5", 0)).toBe(0)
  })
  test("labels and ranges", () => {
    expect(isWhite(60)).toBe(true)
    expect(isWhite(61)).toBe(false)
    expect(keyboardEnd(48)).toBe(78)
    expect(noteLabel(60)).toBe("C4")
    expect(pitchName(61)).toBe("C#")
    expect(clamp(15, 0, 10)).toBe(10)
  })
  test("controller readouts hide float noise and keep labels", () => {
    expect(formatControllerValue({ value: 0, min: 0, max: 1, labels: ["off", "on"] })).toBe("off")
    expect(formatControllerValue({ value: -2.2351699158207342e-8, min: -1, max: 1, labels: null })).toBe("0")
    expect(formatControllerValue({ value: 0.4000000059604645, min: -1, max: 1, labels: null })).toBe("0.4")
    expect(formatControllerValue({ value: 96, min: 0, max: 127, labels: null })).toBe("96")
    expect(formatControllerValue({ value: 1.545, min: 0, max: 2, labels: null })).toBe("1.545")
    expect(formatControllerValue({ value: 123.456, min: 0, max: 200, labels: null })).toBe("123")
    expect(formatControllerValue({ value: Number.NaN, min: 0, max: 1, labels: null })).toBe("0")
  })
})

describe("canvas geometry and hit testing", () => {
  const size = effectiveCanvasSize(1000, 400)
  test("effective size enforces minimums", () => {
    expect(effectiveCanvasSize(10, 10)).toEqual({ width: 240, height: 120 })
    expect(effectiveCanvasSize(1000.4, 399.6)).toEqual({ width: 1000, height: 400 })
  })
  test("key geometry covers whites and blacks", () => {
    const geom = keyGeometry(48, 1000)
    const whites = geom.filter((k) => !k.black)
    const blacks = geom.filter((k) => k.black)
    expect(whites[0]?.note).toBe(48)
    expect(whites.length).toBeGreaterThan(10)
    expect(blacks.length).toBeGreaterThan(5)
    expect(keyAt(48, size, 5, 300)).toBe(48)
    const black = blacks[0]!
    expect(keyAt(48, size, black.x + black.w / 2, 20)).toBe(black.note)
    expect(keyAt(48, size, 5000, 20)).toBeNull()
    expect(velocityAt(0, 400)).toBe(38)
    expect(velocityAt(400, 400)).toBe(127)
  })
  test("narrow keyboards shrink the octave range so white keys stay touch-sized", () => {
    // 390px phone: one octave (8 white keys) instead of 2.5 octaves.
    expect(keyboardSpanForWidth(48, 390)).toBe(12)
    const phone = keyGeometry(48, 390)
    const phoneWhites = phone.filter((k) => !k.black)
    expect(phoneWhites.length).toBe(8)
    for (const key of phoneWhites) expect(key.w).toBeGreaterThanOrEqual(43.9)
    expect(keyAt(48, effectiveCanvasSize(390, 500), 389, 400)).toBe(60)
    // Landscape/desktop keep the full 2.5-octave surface (ending on a white key).
    expect(keyboardSpanForWidth(48, 844)).toBe(29)
    expect(keyGeometry(48, 844).filter((k) => !k.black).length).toBe(18)
    expect(keyboardSpanForWidth(48, 1000)).toBe(29)
  })
  test("pad geometry, centers, hit testing and borders", () => {
    const geom = padGeom(1000, 400)
    expect(padCenter(geom, 0).s).toBe(geom.p)
    expect(topCenter(geom, 0).cx).toBeLessThan(topCenter(geom, 1).cx)
    expect(padCenter(geom, 0).y).toBeGreaterThan(padCenter(geom, 8).y)
    const c = padCenter(geom, 9)
    expect(hitSurface("pads", 48, size, c.x + c.s / 2, c.y + c.s / 2)).toEqual({ _tag: "Pad", index: 9 })
    const top = topCenter(geom, 4)
    expect(hitSurface("pads", 48, size, top.cx, top.cy)).toEqual({ _tag: "Top", t: 4 })
    const right = rightCenter(geom, 7)
    expect(hitSurface("pads", 48, size, right.cx, right.cy)).toEqual({ _tag: "Right", q: 7 })
    expect(padAt(geom, 0, 0)).toBeNull()
    expect(borderAt(geom, -100, -100)).toBeNull()
  })
  test("hitSurface keys use velocity", () => {
    const hit = hitSurface("keys", 48, size, 5, 350)
    expect(hit._tag).toBe("Key")
    if (hit._tag === "Key") {
      expect(hit.note).toBe(48)
      expect(hit.velocity).toBeGreaterThan(100)
    }
  })
  test("knob vertical drag respects shift span and toggle", () => {
    expect(knobValueDuringDrag(50, 0, 100, false, 200, 200 - 110, false)).toBe(100)
    expect(knobValueDuringDrag(50, 0, 100, false, 200, 200 - 150, true)).toBe(75)
    expect(knobValueDuringDrag(0, 0, 1, true, 200, 100, false)).toBe(0)
    expect(knobValueDuringDrag(1, 0, 1, true, 200, 300, false)).toBe(0)
  })
})

describe("routing", () => {
  test("round trips every route and tabs", () => {
    const routes = [
      { _tag: "Play" as const },
      { _tag: "SoundPresets" as const },
      { _tag: "SoundParams" as const },
      { _tag: "SoundFx" as const },
      { _tag: "Seq" as const },
      { _tag: "Mix" as const },
      { _tag: "MoreRoot" as const },
      { _tag: "MoreSetlist" as const },
      { _tag: "MoreSnapshots" as const },
      { _tag: "MoreScreen" as const },
      { _tag: "MoreDevices" as const },
      { _tag: "MoreDevice" as const, name: "LPK25 MIDI 1" },
      { _tag: "MoreAbout" as const },
    ]
    for (const r of routes) expect(routeOfHash(routeHash(r))).toEqual(r)
    expect(routeOfHash("")).toEqual({ _tag: "Play" })
    expect(routeOfHash("#/bogus")).toEqual({ _tag: "Play" })
    expect(routeTab({ _tag: "SoundFx" })).toBe("sound")
    expect(soundTabOfRoute({ _tag: "SoundParams" })).toBe("params")
    expect(navTabRoute("seq", "presets")).toEqual({ _tag: "Seq" })
    expect(parentRoute({ _tag: "MoreDevice", name: "x" })).toEqual({ _tag: "MoreDevices" })
    expect(parentRoute({ _tag: "MoreScreen" })).toEqual({ _tag: "MoreRoot" })
    expect(parentRoute({ _tag: "MoreSetlist" })).toEqual({ _tag: "MoreRoot" })
    expect(routeTab({ _tag: "MoreSetlist" })).toBe("more")
    expect(moreTitle({ _tag: "MoreSetlist" })).toBe("Setlist")
    expect(moreTitle({ _tag: "MoreAbout" })).toBe("About & status")
    // The device page is titled with the device it configures.
    expect(moreTitle({ _tag: "MoreDevice", name: "LPK25 MIDI 1" })).toBe("LPK25 MIDI 1")
  })
  test("compact breakpoint matches the CSS media query", () => {
    expect(isCompactViewport({ width: 390, height: 844 })).toBe(true)
    expect(isCompactViewport({ width: 899, height: 900 })).toBe(true)
    expect(isCompactViewport({ width: 900, height: 900 })).toBe(false)
    expect(isCompactViewport({ width: 1099, height: 520 })).toBe(true)
    expect(isCompactViewport({ width: 1099, height: 521 })).toBe(false)
    expect(isCompactViewport({ width: 1100, height: 400 })).toBe(false)
  })
})

describe("preferences", () => {
  test("devFollow encodes old object shape and parses safely", () => {
    expect(encodeDevFollow([1, 3])).toBe('{"1":true,"3":true}')
    expect(parseDevFollow('{"1":true,"2":false,"3":true,"x":true}')).toEqual([1, 3])
    expect(parseDevFollow("not json")).toEqual([])
    expect(parseDevFollow("[1]")).toEqual([])
    expect(parseDevFollow(null)).toEqual([])
  })
  test("history state and initial props parse with defaults", () => {
    expect(decodeHistoryState({ msheet: "decks", from: "#/play" })).toEqual({ historySheet: "decks", from: "#/play" })
    expect(decodeHistoryState({ msheet: "nope" })).toEqual({ historySheet: null, from: null })
    const store = new Map<string, string>([
      ["focusDeck", "3"],
      ["octave", "999"],
      ["surface", "pads"],
      ["seqView", "roll"],
      ["seqRollVelocity", "110"],
      ["seqRollDuration", "4"],
      ["seqRollZoom", "5"],
      ["rackPage", "Env"],
      ["followFocus", "1"],
      ["monitorMode", "balanced"],
      ["monitorSink", "abc"],
      ["devFollow", '{"4":true}'],
    ])
    const props = readInitialProps(
      { getItem: (k) => store.get(k) ?? null },
      {
        viewport: { width: 390, height: 844 },
        hash: "",
        historyState: null,
        fullscreen: true,
        online: true,
      },
    )
    expect(props).toEqual({
      viewport: { width: 390, height: 844 },
      hash: "#/play",
      historySheet: null,
      historyFrom: null,
      fullscreen: true,
      focusDeckId: 3,
      rackPage: "Env",
      octave: 96,
      surface: "pads",
      seqView: "roll",
      seqRollVelocity: 110,
      seqRollDuration: 4,
      seqRollZoom: 5,
      followFocus: true,
      devFollow: [4],
      monitorMode: "balanced",
      monitorSink: "abc",
      online: true,
    })
    const offline = readInitialProps(
      { getItem: () => null },
      { viewport: { width: 1200, height: 800 }, hash: "#/play", historyState: null, fullscreen: false, online: false },
    )
    expect(offline.online).toBe(false)
    const defaults = readInitialProps(
      { getItem: () => null },
      { viewport: { width: 1200, height: 800 }, hash: "#/seq", historyState: null, fullscreen: false, online: true },
    )
    expect(defaults.focusDeckId).toBeNull()
    expect(defaults.octave).toBe(48)
    expect(defaults.surface).toBe("keys")
    expect(defaults.hash).toBe("#/seq")
    expect(defaults.seqRollVelocity).toBe(100)
    expect(defaults.seqRollDuration).toBe(1)
    expect(defaults.seqRollZoom).toBe(3)
  })
  test("stored roll zoom preferences sanitize out-of-range and invalid values", () => {
    const zoom = (raw: string | null) =>
      readInitialProps(
        { getItem: (k) => (k === "seqRollZoom" ? raw : null) },
        {
          viewport: { width: 1200, height: 800 },
          hash: "#/seq",
          historyState: null,
          fullscreen: false,
          online: true,
        },
      ).seqRollZoom
    expect(zoom(null)).toBe(3)
    expect(zoom("")).toBe(3)
    expect(zoom("abc")).toBe(3)
    expect(zoom("2.5")).toBe(3)
    expect(zoom("0")).toBe(0)
    expect(zoom("6")).toBe(6)
    expect(zoom("99")).toBe(6)
    expect(zoom("-4")).toBe(0)
  })
  test("stored roll velocity/duration preferences sanitize out-of-range and invalid values", () => {
    const props = (velocity: string | null, duration: string | null) =>
      readInitialProps(
        {
          getItem: (k) =>
            k === "seqRollVelocity" ? velocity : k === "seqRollDuration" ? duration : null,
        },
        {
          viewport: { width: 1200, height: 800 },
          hash: "#/play",
          historyState: null,
          fullscreen: false,
          online: true,
        },
      )
    expect(props("999", "16")).toMatchObject({ seqRollVelocity: 127, seqRollDuration: 16 })
    expect(props("0", "2")).toMatchObject({ seqRollVelocity: 1, seqRollDuration: 2 })
    expect(props("abc", "3")).toMatchObject({ seqRollVelocity: 100, seqRollDuration: 1 })
    expect(props("", "")).toMatchObject({ seqRollVelocity: 100, seqRollDuration: 1 })
    expect(props(null, "8")).toMatchObject({ seqRollVelocity: 100, seqRollDuration: 8 })
  })
})

describe("server normalization", () => {
  test("raw api state decodes and normalizes snake case", () => {
    const raw = Schema.decodeUnknownSync(RawApiState)({
      midi_slot: "ZynMidiRouter:dev3_in",
      devices: [{ index: 1, name: "LPK25", aliases: ["USB:1.1.4/LPK25 IN 1", "LPK25"] }],
      zynthian: {
        chains: [
          {
            id: 0,
            title: "Main",
            midi_chan: null,
            processors: [],
            mixer: {},
          },
          {
            id: 2,
            title: "Lead",
            midi_chan: 0,
            mixer: { level: 0.5, mute: true },
            processors: [
              {
                id: 5,
                kind: "synth",
                name: "ZynAddSubFX",
                preset: "Brass",
                controllers: [{ symbol: "volume", value: 96 }, { symbol: "bypass", toggle: true, labels: ["off", "on"] }],
              },
            ],
          },
        ],
        devices: [{ zmip: 1, name: "Launchpad X" }],
        ts: 1700000000.25,
        active_chain_id: 2,
      },
    })
    const state = normalizeApiState(raw)
    expect(state.midiSlot).toBe("ZynMidiRouter:dev3_in")
    expect(state.audioListeners).toBe(0)
    expect(state.devices).toEqual([{ index: 1, name: "LPK25", aliases: ["USB:1.1.4/LPK25 IN 1", "LPK25"] }])
    expect(state.zynthian.ts).toBe(1700000000.25)
    expect(state.zynthian.activeChainId).toBe(2)
    expect(state.zynthian.chains[1]?.mixer).toEqual({ level: 0.5, balance: 0, mute: true, solo: false })
    expect(state.zynthian.chains[1]?.processors[0]?.controllers[0]).toMatchObject({ symbol: "volume", value: 96, min: 0, max: 1 })
    expect(state.zynthian.chains[1]?.processors[0]?.controllers[1]).toMatchObject({ toggle: true, labels: ["off", "on"] })
    expect(() => Schema.decodeUnknownSync(RawApiState)({ zynthian: { chains: "nope" } })).toThrow()
  })
  test("snapshot ts and active chain default safely for older payloads", () => {
    const bare = normalizeApiState(Schema.decodeUnknownSync(RawApiState)({}))
    expect(bare.zynthian.ts).toBe(0)
    expect(bare.zynthian.activeChainId).toBeNull()
    const nullish = normalizeApiState(
      Schema.decodeUnknownSync(RawApiState)({ zynthian: { ts: null, active_chain_id: null } }),
    )
    expect(nullish.zynthian.ts).toBe(0)
    expect(nullish.zynthian.activeChainId).toBeNull()
    const rounded = normalizeApiState(
      Schema.decodeUnknownSync(RawApiState)({ zynthian: { active_chain_id: 3.6 } }),
    )
    expect(rounded.zynthian.activeChainId).toBe(4)
  })
  test("physical devices pair a capture by exact JACK alias before name fallback", () => {
    // Real shape from the box where amidi -l order had swapped names:
    // capture 2 is f_midi and capture 3 is the LPK25.
    const m = baseModel()
    const model = {
      ...m,
      z: {
        ...m.z,
        devices: [{ zmip: 0, name: "LPK25", uid: "USB:1.1.4/LPK25 IN 1" }],
      },
      bridgeDevices: [
        { index: 2, name: "USB HOST", aliases: ["USB:f_midi OUT 1 IN 1", "USB HOST"] },
        { index: 3, name: "LPK25", aliases: ["USB:1.1.4/LPK25 IN 1", "LPK25"] },
      ],
    }
    const devices = physicalDevices(model)
    expect(devices).toHaveLength(1)
    expect(devices[0]?.zmips).toEqual([0])
    expect(devices[0]?.caps).toEqual([3])
  })

  test("mixer and controller defaults bridge malformed/partial data", () => {
    expect(normalizeMixer({})).toEqual({ level: 0.8, balance: 0, mute: false, solo: false })
    const c = normalizeController({ symbol: "x" })
    expect(c).toEqual({ symbol: "x", name: "x", value: 0, min: 0, max: 1, default: null, toggle: false, labels: null, group: null })
    // Engines such as Calf Monosynth report a toggle default as a label string;
    // decoding must not drop the whole state (the default becomes null).
    const decoded = Schema.decodeUnknownSync(RawController)({ symbol: "env2amp", default: "off", toggle: true, labels: ["off", "on"] })
    expect(normalizeController(decoded)).toMatchObject({ symbol: "env2amp", default: null, toggle: true, labels: ["off", "on"] })
  })
  test("route normalization keeps only deck-channel zones and clamps bounds", () => {
    expect(
      normalizeRoutes({
        routes: [
          { dev: 1, lo: 0, hi: 127, chan: -1 },
          { dev: 1, lo: 10, hi: 200, chan: 2 },
          { dev: 1, lo: 64, hi: 63, chan: 20 },
          { dev: 2, lo: 0, hi: 63, chan: 0 },
        ],
      }),
    ).toEqual([
      { dev: 1, lo: 10, hi: 127, chan: 2 },
      { dev: 2, lo: 0, hi: 63, chan: 0 },
    ])
  })

  test("lp normalize sanitizes ranges and fallbacks", () => {
    const raw = Schema.decodeUnknownSync(RawLpState)({
      ok: true,
      padMode: "bogus",
      mixFn: "sendA",
      armedChan: 25,
      padPage: 99,
      rollBase: 999,
      octave: 1,
      root: 13,
      scale: "nope",
      leds: { grid: [1, 2] },
      devices: [{ name: "LP", capture: 4.6 }],
    })
    const lp = normalizeLpState(raw)
    expect(lp.padMode).toBe("stepper")
    expect(lp.mixFn).toBe("sendA")
    expect(lp.armedChan).toBe(15)
    expect(lp.padPage).toBe(7)
    expect(lp.rollBase).toBe(120)
    expect(lp.octave).toBe(12)
    expect(lp.root).toBe(1)
    expect(lp.scale).toBe("minor pentatonic")
    expect(lp.leds.top).toEqual([])
    expect(lp.devices[0]?.capture).toBe(5)
  })
  test("seq state and playhead normalize defaults", () => {
    const raw = Schema.decodeUnknownSync(
      Schema.Struct({
        ok: Schema.optional(Schema.Boolean),
        tempo: Schema.optional(Schema.Number),
        decks: Schema.optional(Schema.Array(Schema.Unknown)),
      }),
    )({ ok: true, decks: [] })
    expect(normalizeSeqState(raw as never).tempo).toBe(120)
    const seq = normalizeSeqState({
      ok: true,
      tempo: 99,
      bpb: 3,
      decks: [
        {
          chan: 2,
          steps: 16,
          steps_per_beat: 4,
          clocks_per_step: 6,
          play_state: 1,
          play_step: 3,
          notes: [{ step: 1, note: 200, velocity: 300, duration: -1 }],
        },
      ],
    })
    expect(seq.decks[0]).toMatchObject({ chan: 2, stepsPerBeat: 4, clocksPerStep: 6, playState: 1, playStep: 3 })
    expect(seq.decks[0]?.notes[0]).toEqual({ step: 1, note: 127, velocity: 127, duration: -1 })
    const ph = normalizeSeqPlayhead({ ok: true, playing: true, step: 5, decks: [{ chan: 3, play_state: 1, play_step: 5 }] })
    expect(ph).toEqual({
      ok: true,
      rev: 0,
      beat: 0,
      playing: true,
      playingSequences: 0,
      step: 5,
      position: 5,
      tempo: 120,
      bpb: 4,
      stepsPerBeat: 4,
      decks: [{ chan: 3, playState: 1, playStep: 5, position: 5 }],
    })
  })
  test("snapshot reply normalization exposes view and notices", () => {
    const reply = normalizeSnapReply({
      ok: true,
      snapshots: ["a.zss"],
      current: "a.zss",
      zs3: [{ id: "zs3-1", title: "Verse", index: 1 }],
      current_zs3: "zs3-1",
      loaded: "a.zss",
    })
    expect(reply.view).toEqual({ snapshots: ["a.zss"], current: "a.zss", zs3: [{ id: "zs3-1", title: "Verse", index: 1 }], currentZs3: "zs3-1" })
    expect(reply.loaded).toBe("a.zss")
    const bad = normalizeSnapReply({ ok: false, error: "nope" })
    expect(bad.ok).toBe(false)
    expect(bad.error).toBe("nope")
    expect(bad.view).toBeNull()
  })
})

describe("monitor policy", () => {
  const stats = { bufferMs: 20, targetMs: 20, underruns: 0, dropped: 0, peak: 0 }
  const on = { _tag: "On" as const, stats, baseLatencyMs: 10, deviceLatencyMs: 32 }
  test("mode frames and labels", () => {
    expect(monitorTargetFrames("auto")).toBe(1680)
    expect(monitorTargetFrames("safe")).toBe(3840)
    expect(monitorFloorFrames("low")).toBe(720)
    expect(monitorActive(on)).toBe(true)
    expect(monitorButtonText(on)).toBe("🔊 monitor")
    expect(monitorButtonText({ _tag: "Off" })).toBe("🔇 monitor")
    expect(monitorPillText(on)).toBe("62ms")
    expect(monitorPillText({ _tag: "Starting" })).toBe("starting…")
    expect(monitorLatencyText(on)).toBe("62ms (20 buf + 10 base + 32 device)")
    expect(monitorLatencyText({ _tag: "On", stats: { ...stats, underruns: 1 }, baseLatencyMs: 0, deviceLatencyMs: 0 })).toBe(
      "20ms (20 buf + 0 base + 0 device) · 1 underrun",
    )
    expect(monitorLatencyText({ _tag: "Off" })).toBe("monitor is off")
    expect(monitorToggleIntent({ _tag: "Off" })).toBe("start")
    expect(monitorToggleIntent(on)).toBe("stop")
    expect(monitorToggleIntent({ _tag: "Starting" })).toBe("stop")
    // Stable playback compensation uses the jitter target, not instantaneous fill.
    expect(monitorPlaybackLatencyMs(on)).toBe(62)
    expect(
      monitorPlaybackLatencyMs({
        _tag: "On",
        stats: { bufferMs: 99, targetMs: 35, underruns: 0, dropped: 0, peak: 0 },
        baseLatencyMs: 5,
        deviceLatencyMs: 10,
      }),
    ).toBe(50)
    expect(
      monitorPlaybackLatencyMs({
        _tag: "On",
        stats: { bufferMs: 0, targetMs: 0, underruns: 0, dropped: 0, peak: 0 },
        baseLatencyMs: 4,
        deviceLatencyMs: 6,
      }),
    ).toBe(10)
    expect(monitorPlaybackLatencyMs({ _tag: "Off" })).toBe(0)
    expect(monitorPlaybackLatencyMs({ _tag: "Starting" })).toBe(0)
  })
})

describe("snapshots validation", () => {
  const view = { snapshots: ["song.zss"], current: "song.zss", zs3: [{ id: "zs3-1", title: "Chorus", index: 0 }], currentZs3: "zs3-1" }
  test("names are strict basenames with .zss extension appended", () => {
    expect(validateSnapshotName("song")).toEqual({ ok: true, name: "song.zss" })
    expect(validateSnapshotName("  My Set 2  ")).toEqual({ ok: true, name: "My Set 2.zss" })
    expect(validateSnapshotName("")).toEqual({ ok: false, error: "enter a snapshot name" })
    expect(validateSnapshotName("../evil")).toMatchObject({ ok: false })
    expect(validateSnapshotName("a/b")).toMatchObject({ ok: false })
    expect(validateSnapshotName("bad$name")).toMatchObject({ ok: false })
    expect(validateSnapshotName("a".repeat(70)).ok).toBe(false)
  })
  test("labels and notices", () => {
    expect(snapshotExists(view, "song.zss")).toBe(true)
    expect(snapshotExists(view, "x.zss")).toBe(false)
    expect(zs3Title(view, "zs3-1")).toBe("Chorus")
    expect(zs3Title(view, "zs3-x")).toBe("zs3-x")
    expect(snapshotLoadedNotice(null, "song.zss")).toBe("loaded song.zss")
    expect(zs3SavedNotice("zs3-2", "Bridge")).toBe("saved ZS3 zs3-2 (Bridge)")
    expect(zs3SavedNotice("zs3-2", null)).toBe("saved ZS3 zs3-2")
    expect(zs3Notice(view, false, null, null, true)).toBe("no next ZS3")
    expect(zs3Notice(view, false, null, "end", false)).toBe("end")
    expect(zs3Notice(view, true, null, null, true)).toBe("loaded ZS3 Chorus")
    const open = initialSnapshotOpenState(view)
    expect(open.pending._tag).toBe("None")
    expect(open.busy).toBe("idle")
  })
})

describe("jitter policy", () => {
  test("trim/underrun/healthy tick", () => {
    expect(jitterMaxFrames(48000)).toBe(4800)
    expect(jitterSlackFrames(48000)).toBe(576)
    expect(jitterTrimFrames(2000, 960, 48000)).toBe(1040)
    expect(jitterTrimFrames(1500, 960, 48000)).toBe(0)
    expect(jitterUnderrunTarget(960, 48000)).toBe(1248)
    expect(jitterUnderrunTarget(1900, 48000)).toBe(2188)
    let state = { auto: true, downPause: 0, stableTicks: 63, target: 960, targetMin: 504, sampleRate: 48000 }
    let next = jitterHealthyTick(state)
    expect(next.target).toBe(912)
    expect(next.stableTicks).toBe(0)
    next = jitterHealthyTick({ ...state, target: 510 })
    expect(next.target).toBe(510)
    next = jitterHealthyTick({ ...state, downPause: 3, target: 960 })
    expect(next).toEqual({ downPause: 2, stableTicks: 63, target: 960 })
    next = jitterHealthyTick({ ...state, auto: false })
    expect(next.target).toBe(960)
    expect(next.stableTicks).toBe(63)
  })
})

describe("global shortcuts", () => {
  const model = (overrides: Partial<AppModel> = {}): AppModel => ({
    ...({} as AppModel),
    sheet: { _tag: "Closed" },
    browserOverlay: { _tag: "Closed" },
    mixerOpen: false,
    snapshot: { _tag: "Closed" },
    healthOpen: false,
    setlistOpen: false,
    seqSceneDialog: { _tag: "None" },
    seqView: "steps",
    seq: { record: { recording: false } },
    location: { hash: "#/play", historySheet: null, from: null },
    surface: "keys",
    octave: 48,
    keyboard: { activeUi: [], activeHw: [], heldKeys: [], pointers: [] },
    ...overrides,
  })
  const escape = { key: "Escape", code: "Escape", editable: false, repeat: false }
  test("editable targets are untouched", () => {
    expect(keyDownMessage(model(), { key: "a", code: "KeyA", editable: true, repeat: false })).toBeUndefined()
    expect(keyUpMessage(model(), { key: "a", editable: true })).toBeUndefined()
  })
  test("shortcuts map to factual messages", () => {
    expect(keyDownMessage(model({ sheet: { _tag: "Monitor" } }), { key: "Escape", code: "Escape", editable: false, repeat: false })?._tag).toBe("ShortcutCloseSheet")
    expect(keyDownMessage(model(), { key: " ", code: "Space", editable: false, repeat: false })?._tag).toBe("ShortcutToggleSeqPlay")
    expect(keyDownMessage(model(), { key: " ", code: "Space", editable: false, repeat: true })).toBeUndefined()
    const recording = model({
      seq: { record: { recording: true } },
    })
    expect(keyDownMessage(recording, { key: " ", code: "Space", editable: false, repeat: false })).toEqual(
      AppMessage.ClickedSeqRecord(),
    )
    expect(
      keyDownMessage(model(), { key: "h", code: "KeyH", editable: false, repeat: false, ctrl: true })?._tag,
    ).toBe("ShortcutPanic")
    expect(keyDownMessage(model(), { key: "h", code: "KeyH", editable: false, repeat: false })).toEqual(
      AppMessage.ShortcutKeyDown({ key: "h", semitone: 9 }),
    )
    expect(keyDownMessage(model({ surface: "pads" }), { key: "m", code: "KeyM", editable: false, repeat: false })?._tag).toBe("ShortcutTogglePadMode")
    expect(keyDownMessage(model(), { key: "m", code: "KeyM", editable: false, repeat: false })).toBeUndefined()
    expect(keyDownMessage(model(), { key: "z", code: "KeyZ", editable: false, repeat: false })).toEqual(AppMessage.ShortcutOctaveShift({ delta: -12 }))
    expect(keyDownMessage(model(), { key: "x", code: "KeyX", editable: false, repeat: false })).toEqual(AppMessage.ShortcutOctaveShift({ delta: 12 }))
    expect(keyDownMessage(model(), { key: "a", code: "KeyA", editable: false, repeat: false })).toEqual(AppMessage.ShortcutKeyDown({ key: "a", semitone: 0 }))
    expect(keyDownMessage(model(), { key: "a", code: "KeyA", editable: false, repeat: true })).toBeUndefined()
    expect(keyDownMessage(model({ keyboard: { activeUi: [], activeHw: [], heldKeys: ["a"], pointers: [] } }), { key: "a", code: "KeyA", editable: false, repeat: false })).toBeUndefined()
    expect(keyDownMessage(model(), { key: "q", code: "KeyQ", editable: false, repeat: false })).toBeUndefined()
    expect(KEY_SEMITONES["p"]).toBe(15)
  })
  test("piano roll shortcuts: select/copy/cut/paste/duplicate/delete/nudge + escape clears selection", () => {
    const roll = model({
      seqView: "roll",
      location: { hash: "#/seq", historySheet: null, from: null },
      seq: {
        ...({} as AppModel["seq"]),
        rollSelection: [{ step: 0, note: 60 }],
        rollTimeRange: null,
      },
    })
    const key = (k: string, extra: Partial<{ ctrl: boolean; shift: boolean; code: string }> = {}) =>
      keyDownMessage(roll, {
        key: k,
        code: extra.code ?? `Key${k.toUpperCase()}`,
        editable: false,
        repeat: false,
        ctrl: extra.ctrl ?? false,
        shift: extra.shift ?? false,
      })?._tag
    expect(key("a", { ctrl: true })).toBe("ClickedSeqRollSelectAll")
    expect(key("d", { ctrl: true })).toBe("ClickedSeqRollClearSelection")
    expect(key("c", { ctrl: true })).toBe("ClickedSeqRollCopy")
    expect(key("x", { ctrl: true })).toBe("ClickedSeqRollCut")
    expect(key("v", { ctrl: true })).toBe("ClickedSeqRollPaste")
    expect(key("b", { ctrl: true })).toBe("ClickedSeqRollDuplicate")
    expect(key("i", { code: "KeyI", shift: true })).toBe("ClickedSeqRollInvertSelection")
    expect(key("r")).toBe("ClickedSeqRecord")
    expect(key("r", { ctrl: true })).toBeUndefined()
    expect(key("z", { ctrl: true })).toBe("ClickedSeqUndo")
    expect(key("z", { ctrl: true, shift: true })).toBe("ClickedSeqRedo")
    expect(key("y", { ctrl: true })).toBe("ClickedSeqRedo")
    expect(key("Delete", { code: "Delete" })).toBe("ClickedSeqRollDelete")
    expect(key("Escape", { code: "Escape" })).toBe("ClickedSeqRollClearSelection")
    expect(key("PageUp", { code: "PageUp" })).toBe("ClickedSeqRollZoom")
    expect(key("PageDown", { code: "PageDown" })).toBe("ClickedSeqRollZoom")
    expect(keyDownMessage(roll, { key: "PageUp", code: "PageUp", editable: false, repeat: false })).toEqual(
      AppMessage.ClickedSeqRollZoom({ delta: 1 }),
    )
    expect(
      keyDownMessage(roll, { key: "PageDown", code: "PageDown", editable: false, repeat: false }),
    ).toEqual(AppMessage.ClickedSeqRollZoom({ delta: -1 }))
    expect(keyDownMessage(roll, { key: "ArrowRight", code: "ArrowRight", editable: false, repeat: false })).toEqual(
      AppMessage.SeqRollNudge({ dStep: 1, dNote: 0 }),
    )
    expect(
      keyDownMessage(roll, { key: "ArrowUp", code: "ArrowUp", editable: false, repeat: false, ctrl: true }),
    ).toEqual(AppMessage.SeqRollNudge({ dStep: 0, dNote: 12 }))
    // Same key outside the roll route stays untouched.
    expect(
      keyDownMessage(
        { ...roll, location: { hash: "#/play", historySheet: null, from: null } },
        { key: "c", code: "KeyC", editable: false, repeat: false, ctrl: true },
      ),
    ).toBeUndefined()
    expect(
      keyDownMessage(
        { ...roll, location: { hash: "#/play", historySheet: null, from: null } },
        { key: "z", code: "KeyZ", editable: false, repeat: false, ctrl: true },
      ),
    ).toBeUndefined()
  })
  test("escape closes every open overlay and is a no-op otherwise", () => {
    expect(keyDownMessage(model(), escape)).toBeUndefined()
    expect(keyDownMessage(model({ sheet: { _tag: "Decks", edit: { _tag: "None" } } }), escape)).toEqual(
      AppMessage.ShortcutCloseSheet(),
    )
    expect(keyDownMessage(model({ browserOverlay: { _tag: "LpHelp" } }), escape)).toEqual(
      AppMessage.ClickedCloseBrowserOverlay(),
    )
    expect(keyDownMessage(model({ browserOverlay: { _tag: "RenameDeck", deckId: 2, value: "x", error: null } }), escape)).toEqual(
      AppMessage.ClickedCloseBrowserOverlay(),
    )
    expect(keyDownMessage(model({ mixerOpen: true }), escape)).toEqual(AppMessage.ClickedCloseMixer())
    expect(keyDownMessage(model({ snapshot: { _tag: "Loading" } }), escape)).toEqual(
      AppMessage.ClickedCloseSnapshots(),
    )
    expect(keyDownMessage(model({ healthOpen: true }), escape)).toEqual(AppMessage.ClickedCloseHealth())
    expect(keyDownMessage(model({ setlistOpen: true }), escape)).toEqual(AppMessage.ClickedCloseSetlist())
    expect(
      keyDownMessage(
        model({ seqSceneDialog: { _tag: "Rename", index: 1, value: "Verse", error: null } }),
        escape,
      ),
    ).toEqual(AppMessage.ClickedSeqSceneRenameCancel())
    expect(
      keyDownMessage(model({ seqSceneDialog: { _tag: "ConfirmRemove", index: 1 } }), escape),
    ).toEqual(AppMessage.ClickedSeqSceneRemoveCancel())
    // Escape still leaves an open overlay while a select/input inside it has focus.
    expect(
      keyDownMessage(model({ setlistOpen: true }), { ...escape, editable: true }),
    ).toEqual(AppMessage.ClickedCloseSetlist())
    expect(
      keyDownMessage(model({ sheet: { _tag: "Decks", edit: { _tag: "None" } } }), {
        ...escape,
        editable: true,
      }),
    ).toEqual(AppMessage.ShortcutCloseSheet())
    // The inline FX picker is part of the same Escape-to-close model.
    const baseWithFxPicker = baseModel()
    const fxPicker = {
      ...baseWithFxPicker,
      sound: {
        ...baseWithFxPicker.sound,
        fx: { ...baseWithFxPicker.sound.fx, add: { _tag: "Open" as const, query: "" } },
      },
    }
    expect(keyDownMessage(fxPicker, escape)).toEqual(AppMessage.ClickedFxAddCancel())
    expect(keyDownMessage(fxPicker, { ...escape, editable: true })).toEqual(
      AppMessage.ClickedFxAddCancel(),
    )
    // Inputs outside overlays keep their native Escape behavior.
    expect(keyDownMessage(model(), { ...escape, editable: true })).toBeUndefined()
  })
  test("key up only releases held keys", () => {
    expect(keyUpMessage(model({ keyboard: { activeUi: [], activeHw: [], heldKeys: ["a"], pointers: [] } }), { key: "a", editable: false })).toEqual(AppMessage.ShortcutKeyUp({ key: "a" }))
    expect(keyUpMessage(model(), { key: "a", editable: false })).toBeUndefined()
  })
})
