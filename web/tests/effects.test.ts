import { describe, expect, test } from "bun:test"
import { Context, Effect, Fiber, Layer, Stream } from "effect"
import { Schema } from "effect"
import {
  EMPTY_LP,
  type AudioOutputsState,
  type LpState,
  type MonitorState,
  type ZynthianState,
} from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd, LpActionPayload, MpkActionPayload, SeqRequest } from "../domain/commands.js"
import { Api, ApiError, type FavoriteInput, type SetRouteBody } from "../services/api.js"
import { Platform, PlatformError } from "../services/platform.js"
import { Midi, type MidiEvent } from "../services/midi.js"
import {
  MonitorEnvironment,
  MonitorService,
  type AudioContextLike,
  type MonitorEnvironmentService,
  type ScriptProcessorLike,
  type WebSocketLike,
  type WorkletNodeLike,
} from "../services/monitor.js"
import {
  executeCoreCmd,
  executeCoreCmdSilent,
  executeCoreCmdSwitch,
  type CoreServices,
} from "../services/execute.js"
import { normalizeSetlistReply, normalizeSnapReply, type NormalizedSnapReply } from "../core/normalize.js"
import {
  baseModel,
  bootstrappedMsg,
  healthReportFixture,
  mpkStateFixture,
  seqArrangementViewFixture,
  seqRecordStatusFixture,
  seqScenesFixture,
  seqStateFixture,
  seqTimingFixture,
} from "./fixtures.js"

// ---------------------------------------------------------------------------
// Fakes

interface FakeApiState {
  readonly state: () => ReturnType<Api["Service"]["state"]>
  readonly cmd: (body: Readonly<Record<string, unknown>>) => ReturnType<Api["Service"]["cmd"]>
  readonly catalog: (kind: "engines" | "banks" | "presets") => ReturnType<Api["Service"]["catalog"]>
  readonly lpState: () => ReturnType<Api["Service"]["lpState"]>
  readonly lpAction: (action: LpActionPayload) => ReturnType<Api["Service"]["lpAction"]>
  readonly mpkState: () => ReturnType<Api["Service"]["mpkState"]>
  readonly mpkAction: (action: MpkActionPayload) => ReturnType<Api["Service"]["mpkAction"]>
  readonly seqState: () => ReturnType<Api["Service"]["seqState"]>
  readonly seqPlayhead: () => ReturnType<Api["Service"]["seqPlayhead"]>
  readonly seqPost: (path: string, body: unknown) => ReturnType<Api["Service"]["seqPost"]>
  readonly seqSceneState: (index: number) => ReturnType<Api["Service"]["seqSceneState"]>
  readonly seqPlayheadAt: (phrase: number) => ReturnType<Api["Service"]["seqPlayheadAt"]>
  readonly seqScenes: () => ReturnType<Api["Service"]["seqScenes"]>
  readonly seqScenePost: (path: string, body: unknown) => ReturnType<Api["Service"]["seqScenePost"]>
  readonly seqScenePlay: (index: number) => ReturnType<Api["Service"]["seqScenePlay"]>
  readonly seqSceneStop: () => ReturnType<Api["Service"]["seqSceneStop"]>
  readonly seqHistory: (
    kind: "undo" | "redo",
    body: { readonly phrase: number; readonly chan: number },
  ) => ReturnType<Api["Service"]["seqHistory"]>
  readonly seqTiming: () => ReturnType<Api["Service"]["seqTiming"]>
  readonly seqSetTiming: (body: Readonly<Record<string, number>>) => ReturnType<Api["Service"]["seqSetTiming"]>
  readonly seqRecord: () => ReturnType<Api["Service"]["seqRecord"]>
  readonly seqRecordPost: (body: Readonly<Record<string, unknown>>) => ReturnType<Api["Service"]["seqRecordPost"]>
  readonly seqArrangement: () => ReturnType<Api["Service"]["seqArrangement"]>
  readonly seqArrangementPost: (
    path: string,
    body: unknown,
  ) => ReturnType<Api["Service"]["seqArrangementPost"]>
  readonly routes: () => ReturnType<Api["Service"]["routes"]>
  readonly setRoutes: (body: SetRouteBody) => ReturnType<Api["Service"]["setRoutes"]>
  readonly favorites: () => ReturnType<Api["Service"]["favorites"]>
  readonly toggleFavorite: (input: FavoriteInput) => ReturnType<Api["Service"]["toggleFavorite"]>
  readonly recordRecent: (input: FavoriteInput) => ReturnType<Api["Service"]["recordRecent"]>
  readonly health: () => ReturnType<Api["Service"]["health"]>
  readonly panic: () => ReturnType<Api["Service"]["panic"]>
  readonly snapList: () => ReturnType<Api["Service"]["snapList"]>
  readonly snapPost: (path: string, body: unknown) => ReturnType<Api["Service"]["snapPost"]>
  readonly setlist: () => ReturnType<Api["Service"]["setlist"]>
  readonly setlistPost: (path: string, body: unknown) => ReturnType<Api["Service"]["setlistPost"]>
}

const makeApi = (overrides: Partial<FakeApiState> = {}): Api["Service"] => {
  const model = baseModel()
  const seq = seqStateFixture()
  const state = {
    midiSlot: "ZynMidiRouter:dev3_in",
    audioListeners: 0,
    devices: model.bridgeDevices,
    ports: [],
    zynthian: model.z,
  }
  const snap = normalizeSnapReply({ ok: true, snapshots: ["a.zss"], current: "a.zss", zs3: [], current_zs3: null })
  const setlistView = {
    items: [{ id: "sl-1", kind: "snapshot" as const, snapshot: "a.zss", title: "a", zs3Id: null }],
    activeId: null,
    available: { snapshots: ["a.zss"], current: "a.zss", zs3: [] },
  }
  const setlistReply = normalizeSetlistReply({ ok: true, items: [], activeId: null, changed: false })
  const impl = {
    state: Effect.succeed(state),
    cmd: () => Effect.succeed(model.z),
    catalog: () =>
      Effect.succeed({
        engines: [{ code: "ZY", name: "ZynAddSubFX", cat: "Synth", type: "Synth" }],
        banks: [{ index: 0, name: "Bank A" }],
        presets: [{ index: 0, name: "Brass" }],
      }),
    lpState: Effect.succeed(model.lp),
    lpAction: () => Effect.succeed(model.lp),
    mpkState: Effect.succeed(model.mpk),
    mpkAction: () => Effect.succeed(model.mpk),
    seqState: Effect.succeed(seq),
    seqPlayhead: Effect.succeed({
      ok: true,
      beat: 0,
      playing: false,
      playingSequences: 0,
      step: 0,
      decks: [],
    }),
    seqPost: () => Effect.succeed(seq),
    seqSceneState: () => Effect.succeed(seq),
    seqPlayheadAt: () =>
      Effect.succeed({
        ok: true,
        beat: 0,
        playing: false,
        playingSequences: 0,
        step: 0,
        decks: [],
      }),
    seqScenes: Effect.succeed({ scenes: seqScenesFixture(), active: 0 }),
    seqScenePost: () =>
      Effect.succeed({
        ok: true,
        error: null,
        scenes: seqScenesFixture(),
        scene: 1,
      }),
    seqScenePlay: () => Effect.succeed(seq),
    seqSceneStop: Effect.succeed(seq),
    seqHistory: () => Effect.succeed({ changed: true, view: seq }),
    seqTiming: Effect.succeed(seqTimingFixture()),
    seqSetTiming: () => Effect.succeed(seqTimingFixture()),
    seqRecord: Effect.succeed(seqRecordStatusFixture()),
    seqRecordPost: (body) =>
      Effect.succeed({
        ok: true,
        error: null,
        status:
          body.action === "start"
            ? seqRecordStatusFixture({
                recording: true,
                phrase: Number(body.phrase ?? 0),
                countIn: Number(body.countIn ?? 0),
                quantize: Number(body.quantize ?? 1),
                replace: body.replace === true,
              })
            : seqRecordStatusFixture(),
        recorded: body.action === "stop" ? 2 : 0,
        channels: body.action === "stop" ? [0] : [],
        view: body.action === "stop" ? seqStateFixture() : null,
      }),
    seqArrangement: Effect.succeed(seqArrangementViewFixture()),
    seqArrangementPost: (path) =>
      Effect.succeed(
        seqArrangementViewFixture(
          path === "/seq/arrangement/play"
            ? { playing: true, currentIndex: 0, currentRepeat: 1 }
            : {},
        ),
      ),
    routes: Effect.succeed([]),
    setRoutes: () => Effect.succeed([]),
    favorites: Effect.succeed({ favorites: [], recents: [] }),
    toggleFavorite: () => Effect.succeed({ favorites: [], recents: [], favorite: true }),
    recordRecent: () => Effect.succeed({ favorites: [], recents: [] }),
    health: Effect.succeed(healthReportFixture()),
    panic: Effect.void,
    snapList: Effect.succeed({
      snapshots: ["a.zss"],
      current: "a.zss",
      zs3: [],
      currentZs3: null,
    }),
    snapPost: () => Effect.succeed(snap),
    setlist: Effect.succeed(setlistView),
    setlistPost: () => Effect.succeed(setlistReply),
    ...overrides,
  }
  return Api.of(impl as never)
}

const makePlatform = (): {
  service: Platform["Service"]
  log: Array<readonly [string, unknown]>
} => {
  const log: Array<readonly [string, unknown]> = []
  const record = <A>(name: string, value: A): Effect.Effect<void> =>
    Effect.sync(() => {
      log.push([name, value])
    })
  return {
    log,
    service: Platform.of({
      historyEvents: Stream.empty,
      onlineEvents: Stream.empty,
      fullscreenEvents: Stream.empty,
      mediaDeviceEvents: Stream.empty,
      pushHistory: (w) => record("push", w),
      replaceHistory: (w) => record("replace", w),
      back: record("back", undefined),
      toggleFullscreen: Effect.succeed(true),
      listAudioOutputs: Effect.succeed({ _tag: "Ready", devices: [{ deviceId: "", label: "default" }] }),
      persist: (key, value) => record("persist", [key, value]),
      readFileInput: (elementId) => record("readFileInput", elementId).pipe(Effect.as(null)),
    }),
  }
}

const makeMidi = (): { service: Midi["Service"]; log: Array<readonly [string, unknown]> } => {
  const log: Array<readonly [string, unknown]> = []
  return {
    log,
    service: Midi.of({
      events: Stream.empty as Stream.Stream<MidiEvent>,
      connected: Effect.succeed(true),
      synth: (bytes) =>
        Effect.sync(() => {
          log.push(["synth", [...bytes]])
        }),
      dev: (bytes) =>
        Effect.sync(() => {
          log.push(["dev", [...bytes]])
        }),
      panic: Effect.sync(() => {
        log.push(["panic", undefined])
      }),
    }),
  }
}

const makeMonitor = (): { service: MonitorService["Service"]; log: Array<readonly [string, unknown]> } => {
  const log: Array<readonly [string, unknown]> = []
  const start: MonitorState = { _tag: "Off" }
  return {
    log,
    service: MonitorService.of({
      current: Effect.succeed(start),
      changes: Stream.empty as Stream.Stream<MonitorState>,
      start: (opts) =>
        Effect.sync(() => {
          log.push(["start", opts])
        }),
      stop: Effect.sync(() => {
        log.push(["stop", undefined])
      }),
      setMode: (mode) =>
        Effect.sync(() => {
          log.push(["mode", mode])
        }),
      setSink: (sinkId) =>
        Effect.sync(() => {
          log.push(["sink", sinkId])
        }),
    }),
  }
}

const provideAll = (
  api: Api["Service"],
  platform: Platform["Service"],
  midi: Midi["Service"],
  monitor: MonitorService["Service"],
) =>
  Layer.mergeAll(
    Layer.succeed(Api, api),
    Layer.succeed(Platform, platform),
    Layer.succeed(Midi, midi),
    Layer.succeed(MonitorService, monitor),
  )

const runCore = <A>(
  effect: Effect.Effect<A, never, CoreServices>,
  fakes?: {
    api?: Api["Service"]
    platform?: Platform["Service"]
    midi?: Midi["Service"]
    monitor?: MonitorService["Service"]
  },
): Promise<A> => {
  const api = fakes?.api ?? makeApi()
  const platform = fakes?.platform ?? makePlatform().service
  const midi = fakes?.midi ?? makeMidi().service
  const monitor = fakes?.monitor ?? makeMonitor().service
  return Effect.runPromise(effect.pipe(Effect.provide(provideAll(api, platform, midi, monitor))))
}

// ---------------------------------------------------------------------------

describe("core command interpreter", () => {
  test("Bootstrap combines partial failures and audio outputs", async () => {
    const model = baseModel()
    const calls: string[] = []
    const api = makeApi({
      state: Effect.succeed({
        midiSlot: "ZynMidiRouter:dev3_in",
        audioListeners: 0,
        devices: model.bridgeDevices,
        ports: [],
        zynthian: model.z,
      }),
      lpState: Effect.fail(new ApiError({ message: "lp down", status: 503 })),
      seqState: Effect.succeed(seqStateFixture()),
      cmd: (body) => {
        calls.push(String(body.cmd))
        return Effect.succeed(model.z)
      },
    })
    const platform = makePlatform()
    const msg = await runCore(executeCoreCmd({ _tag: "Bootstrap" }), {
      api,
      platform: platform.service,
    })
    expect(msg._tag).toBe("Bootstrapped")
    if (msg._tag !== "Bootstrapped") throw new Error()
    expect(msg.state?.zynthian.chains.length).toBe(4)
    expect(msg.lp).toBeNull()
    expect(msg.lpError).toBe("lp down")
    expect(msg.seq?.tempo).toBe(120)
    expect(msg.stateError).toBeNull()
    expect(msg.audioOutputs._tag).toBe("Ready")
    expect(calls).toEqual([])
  })

  test("deck commands map api calls and failures to typed messages", async () => {
    const model = baseModel()
    const bodies: Array<Record<string, unknown>> = []
    const okApi = makeApi({
      cmd: (body) => {
        bodies.push({ ...body })
        return Effect.succeed(model.z)
      },
    })
    const renamed = await runCore(executeCoreCmd({ _tag: "RenameDeck", deckId: 2, title: "Lead" }), { api: okApi })
    expect(renamed).toEqual(AppMessage.DeckRenamed({ deckId: 2, title: "Lead", state: model.z }))
    expect(bodies[0]).toEqual({ cmd: "rename", chain_id: 2, title: "Lead" })
    const deleted = await runCore(executeCoreCmd({ _tag: "DeleteDeck", deckId: 4 }), { api: okApi })
    expect(deleted._tag).toBe("DeckDeleted")
    expect(bodies[1]).toEqual({ cmd: "remove_chain", chain_id: 4 })
    const added = await runCore(executeCoreCmd({ _tag: "AddDeck", engineCode: "ZY" }), { api: okApi })
    expect(added._tag).toBe("DeckAdded")
    expect(bodies[2]).toEqual({ cmd: "add_chain", engine: "ZY" })
    const setEng = await runCore(executeCoreCmd({ _tag: "SetDeckEngine", deckId: 2, engineCode: "ZV" }), { api: okApi })
    expect(setEng._tag).toBe("DeckEngineSet")
    expect(bodies[3]).toEqual({ cmd: "set_engine", chain_id: 2, engine: "ZV" })
    const failApi = makeApi({
      cmd: () => Effect.fail(new ApiError({ message: "no box", status: null })),
    })
    const failed = await runCore(executeCoreCmd({ _tag: "DeleteDeck", deckId: 4 }), { api: failApi })
    expect(failed).toEqual(
      AppMessage.DeckActionFailed({ operation: "delete", deckId: 4, message: "no box" }),
    )
    // stateAfterCmd falls back to GET /state when /cmd has no zynthian snapshot
    const nullApi = makeApi({ cmd: () => Effect.succeed(null) })
    const fallback = await runCore(executeCoreCmd({ _tag: "AddDeck", engineCode: "ZY" }), { api: nullApi })
    expect(fallback._tag).toBe("DeckAdded")
  })

  test("sound preset loading probes up to five banks and returns chosen bank/list", async () => {
    const calls: Array<Record<string, unknown>> = []
    const api = makeApi({
      cmd: (body) => {
        calls.push({ ...body })
        return Effect.succeed(null)
      },
      catalog: (kind) => {
        if (kind === "banks") {
          return Effect.succeed({
            engines: [],
            banks: [0, 1, 2, 3, 4, 5].map((i) => ({ index: i + 10, name: `B${i}` })),
            presets: [],
          })
        }
        const last = calls[calls.length - 1]
        return Effect.succeed({
          engines: [],
          banks: [],
          presets: last && last.bank === 12 ? [{ index: 2, name: "Found" }] : [],
        })
      },
    })
    const msg = await runCore(executeCoreCmd({ _tag: "LoadSoundPresets", deckId: 2, synthName: "ZynAddSubFX" }), { api })
    expect(msg).toEqual(
      AppMessage.SoundPresetsLoaded({
        deckId: 2,
        synthName: "ZynAddSubFX",
        banks: [10, 11, 12, 13, 14, 15].map((i, idx) => ({ index: i, name: `B${idx}` })),
        presets: [{ index: 2, name: "Found" }],
        bank: 12,
      }),
    )
    expect(calls.slice(0, 4)).toEqual([
      { cmd: "banks", chain_id: 2 },
      { cmd: "presets", chain_id: 2, bank: 10 },
      { cmd: "presets", chain_id: 2, bank: 11 },
      { cmd: "presets", chain_id: 2, bank: 12 },
    ])
    const failApi = makeApi({ cmd: () => Effect.fail(new ApiError({ message: "down", status: null })) })
    const failed = await runCore(executeCoreCmd({ _tag: "LoadSoundPresets", deckId: 2, synthName: "Z" }), { api: failApi })
    expect(failed).toEqual(AppMessage.SoundPresetsFailed({ deckId: 2, synthName: "Z", message: "down" }))
  })

  test("preset/engine/fx commands map to server writes", async () => {
    const calls: Array<Record<string, unknown>> = []
    const model = baseModel()
    const api = makeApi({
      cmd: (body) => {
        calls.push({ ...body })
        return Effect.succeed(model.z)
      },
      state: Effect.succeed({
        midiSlot: "ZynMidiRouter:dev3_in",
        audioListeners: 0,
        devices: model.bridgeDevices,
        ports: [],
        zynthian: {
          ...model.z,
          chains: model.z.chains.map((c) => c.id === 2 ? { ...c, processors: [...c.processors, { ...c.processors[0]!, id: 777, kind: "fx" as const, name: "Delay" }] } : c),
        },
      }),
    })
    const chosen = await runCore(executeCoreCmd({ _tag: "ChooseSoundPreset", deckId: 2, synthName: "Zyn", bank: 1, index: 5 }), { api })
    expect(chosen._tag).toBe("SoundPresetChosen")
    expect(calls[0]).toEqual({ cmd: "set_preset", chain_id: 2, bank: 1, index: 5 })
    const stepped = await runCore(executeCoreCmd({ _tag: "PresetStep", deckId: 2, synthName: "Zyn", step: -1 }), { api })
    expect(stepped._tag).toBe("PresetStepped")
    expect(calls[1]).toEqual({ cmd: "preset_step", chain_id: 2, step: -1 })
    const engine = await runCore(executeCoreCmd({ _tag: "ChooseSoundEngine", deckId: 2, engineCode: "ZY" }), { api })
    expect(engine._tag).toBe("SoundEngineChosen")
    expect(calls[2]).toEqual({ cmd: "set_engine", chain_id: 2, engine: "ZY" })
    const fxAdd = await runCore(executeCoreCmd({ _tag: "AddFx", deckId: 2, engineCode: "Delay", engineName: "Delay", before: 1 }), { api })
    expect(fxAdd._tag).toBe("FxAdded")
    if (fxAdd._tag === "FxAdded") {
      expect(fxAdd.before).toBe(1)
      expect(fxAdd.state.chains.find((c) => c.id === 2)?.processors.length).toBe(3)
    }
    expect(calls[3]).toEqual({ cmd: "add_fx", chain_id: 2, engine: "Delay" })
    const fxRm = await runCore(executeCoreCmd({ _tag: "RemoveFx", deckId: 2, procId: 201, before: 1 }), { api })
    expect(fxRm._tag).toBe("FxRemoved")
    expect(calls[4]).toEqual({ cmd: "remove_fx", chain_id: 2, proc_id: 201 })
    const failedFx = await runCore(executeCoreCmd({ _tag: "RemoveFx", deckId: 2, procId: 1, before: 1 }), {
      api: makeApi({ cmd: () => Effect.fail(new ApiError({ message: "denied", status: null })) }),
    })
    expect(failedFx).toEqual(AppMessage.FxActionFailed({ operation: "remove", deckId: 2, message: "denied" }))
  })

  test("device configure writes zones and follow/unroute controls", async () => {
    const routeBodies: unknown[] = []
    const cmdBodies: Array<Record<string, unknown>> = []
    const model = baseModel()
    const api = makeApi({
      setRoutes: (body) => {
        routeBodies.push(body)
        return Effect.succeed([{ dev: 1, lo: 10, hi: 20, chan: 2 }])
      },
      cmd: (body) => {
        cmdBodies.push({ ...body })
        return Effect.succeed(model.z)
      },
      state: Effect.succeed({
        midiSlot: "ZynMidiRouter:dev3_in",
        audioListeners: 0,
        devices: model.bridgeDevices,
        ports: [],
        zynthian: model.z,
      }),
    })
    const configured = await runCore(
      executeCoreCmd({
        _tag: "ConfigureDeviceZones",
        deviceName: "LPK25 MIDI 1",
        capture: 1,
        zmip: 0,
        zones: [{ lo: 10, hi: 20, chan: 2 }],
        context: "overlay",
      }),
      { api },
    )
    expect(configured._tag).toBe("DeviceConfigured")
    if (configured._tag === "DeviceConfigured") {
      expect(configured.mode).toEqual({ _tag: "Zones" })
      expect(configured.rules).toEqual([{ dev: 1, lo: 10, hi: 20, chan: 2 }])
      expect(configured.state?.zynthian.chains.length).toBe(4)
    }
    expect(routeBodies).toEqual([{ dev: 1, zones: [{ lo: 10, hi: 20, chan: 2 }] }])
    expect(cmdBodies).toEqual([
      { cmd: "unroute", zmip: 0, route: false },
      { cmd: "follow", on: false, zmip: 0 },
    ])
    cmdBodies.length = 0
    await runCore(
      executeCoreCmd({
        _tag: "ConfigureDevice",
        deviceName: "LPK25 MIDI 1",
        capture: 1,
        zmip: 0,
        mode: { _tag: "Follow" },
        context: "page",
      }),
      { api },
    )
    expect(routeBodies[1]).toEqual({ dev: 1, clear: true })
    expect(cmdBodies).toEqual([
      { cmd: "unroute", zmip: 0, route: true },
      { cmd: "follow", on: true, zmip: 0 },
    ])
    cmdBodies.length = 0
    await runCore(
      executeCoreCmd({
        _tag: "ConfigureDevice",
        deviceName: "LPK25 MIDI 1",
        capture: 1,
        zmip: 0,
        mode: { _tag: "Native" },
        context: "overlay",
      }),
      { api },
    )
    expect(cmdBodies).toEqual([
      { cmd: "unroute", zmip: 0, route: true },
      { cmd: "follow", on: false, zmip: 0 },
    ])
    const failed = await runCore(
      executeCoreCmd({
        _tag: "ConfigureDevice",
        deviceName: "X",
        capture: 1,
        zmip: 0,
        mode: { _tag: "Native" },
        context: "overlay",
      }),
      { api: makeApi({ setRoutes: () => Effect.fail(new ApiError({ message: "bad route", status: 400 })) }) },
    )
    expect(failed).toEqual(AppMessage.DeviceConfigureFailed({ deviceName: "X", message: "bad route" }))
  })

  test("favorites commands fetch, toggle, record recent and choose presets", async () => {
    const model = baseModel()
    const favorites = [{ engine: "ZynAddSubFX", bank: "Bank A", preset: "Brass", name: "Bank A/Brass" }]
    const recents = [{ engine: "ZynAddSubFX", bank: "Bank A", preset: "Lead", name: "Bank A/Lead" }]
    const favoriteCalls: FavoriteInput[] = []
    const recentCalls: FavoriteInput[] = []
    const cmdBodies: Array<Record<string, unknown>> = []
    const api = makeApi({
      favorites: Effect.succeed({ favorites, recents: [] }),
      toggleFavorite: (input) => {
        favoriteCalls.push(input)
        return Effect.succeed({ favorites, recents, favorite: true })
      },
      recordRecent: (input) => {
        recentCalls.push(input)
        return Effect.succeed({ favorites, recents })
      },
      catalog: (kind) =>
        kind === "banks"
          ? Effect.succeed({ engines: [], banks: [{ index: 4, name: "Bank A" }], presets: [] })
          : Effect.succeed({ engines: [], banks: [], presets: [{ index: 7, name: "Lead" }] }),
      cmd: (body) => {
        cmdBodies.push({ ...body })
        return Effect.succeed(model.z)
      },
    })
    expect(await runCore(executeCoreCmd({ _tag: "FetchFavorites" }), { api })).toEqual(
      AppMessage.FavoritesLoaded({ favorites, recents: [] }),
    )
    expect(
      await runCore(
        executeCoreCmd({
          _tag: "ToggleFavorite",
          engine: "ZynAddSubFX",
          bank: "Bank A",
          preset: "Brass",
          name: "Bank A/Brass",
        }),
        { api },
      ),
    ).toEqual(AppMessage.FavoriteToggled({ favorite: true, favorites, recents }))
    expect(favoriteCalls).toEqual([
      { engine: "ZynAddSubFX", bank: "Bank A", preset: "Brass", name: "Bank A/Brass" },
    ])
    expect(
      await runCore(
        executeCoreCmd({
          _tag: "RecordRecent",
          engine: "ZynAddSubFX",
          bank: "Bank A",
          preset: "Lead",
          name: "Bank A/Lead",
        }),
        { api },
      ),
    ).toEqual(AppMessage.RecentRecorded({ favorites, recents }))
    expect(recentCalls).toEqual([
      { engine: "ZynAddSubFX", bank: "Bank A", preset: "Lead", name: "Bank A/Lead" },
    ])
    const chosen = await runCore(
      executeCoreCmd({
        _tag: "ChooseFavoritePreset",
        deckId: 2,
        engine: "ZynAddSubFX",
        bank: "Bank A",
        preset: "Lead",
        context: "compact",
      }),
      { api },
    )
    expect(chosen).toMatchObject({ _tag: "FavoritePresetChosen", context: "compact" })
    expect(cmdBodies).toEqual([
      { cmd: "banks", chain_id: 2 },
      { cmd: "presets", chain_id: 2, bank: 4 },
      { cmd: "set_preset", chain_id: 2, bank: 4, index: 7 },
    ])
    // A bank recorded as an index string still resolves; a missing preset fails cleanly.
    cmdBodies.length = 0
    const byIndex = await runCore(
      executeCoreCmd({
        _tag: "ChooseFavoritePreset",
        deckId: 2,
        engine: "ZynAddSubFX",
        bank: "4",
        preset: "Lead",
        context: "overlay",
      }),
      { api },
    )
    expect(byIndex).toMatchObject({ _tag: "FavoritePresetChosen", context: "overlay" })
    const missing = await runCore(
      executeCoreCmd({
        _tag: "ChooseFavoritePreset",
        deckId: 2,
        engine: "ZynAddSubFX",
        bank: "Bank A",
        preset: "Nope",
        context: "compact",
      }),
      { api },
    )
    expect(missing._tag).toBe("FavoritePresetFailed")
    if (missing._tag === "FavoritePresetFailed") expect(missing.message).toContain("Nope")
    const failedApi = makeApi({
      favorites: Effect.fail(new ApiError({ message: "down", status: null })),
      toggleFavorite: () => Effect.fail(new ApiError({ message: "no toggle", status: null })),
      recordRecent: () => Effect.fail(new ApiError({ message: "no recent", status: null })),
    })
    expect(await runCore(executeCoreCmd({ _tag: "FetchFavorites" }), { api: failedApi })).toEqual(
      AppMessage.FavoritesLoadFailed({ message: "down" }),
    )
    expect(
      await runCore(
        executeCoreCmd({ _tag: "ToggleFavorite", engine: "E", bank: "B", preset: "P", name: "B/P" }),
        { api: failedApi },
      ),
    ).toEqual(AppMessage.FavoriteToggleFailed({ message: "no toggle" }))
    expect(
      await runCore(
        executeCoreCmd({ _tag: "RecordRecent", engine: "E", bank: "B", preset: "P", name: "B/P" }),
        { api: failedApi },
      ),
    ).toEqual(AppMessage.RecentRecordFailed({ message: "no recent" }))
  })

  test("sequencer edits map to endpoints and return messages", async () => {
    const posts: Array<{ path: string; body: unknown }> = []
    const seq = seqStateFixture()
    const api = makeApi({
      seqPost: (path, body) => {
        posts.push({ path: String(path), body })
        return Effect.succeed(seq)
      },
    })
    const cases: ReadonlyArray<readonly [SeqRequest, string, unknown]> = [
      [{ _tag: "NoteAdd", phrase: 0, chan: 1, step: 2, note: 60, velocity: 90, duration: 1 }, "/seq/note", { phrase: 0, chan: 1, step: 2, note: 60, velocity: 90, duration: 1 }],
      [{ _tag: "NoteRemove", phrase: 0, chan: 1, step: 2, note: 60 }, "/seq/note", { phrase: 0, chan: 1, step: 2, note: 60, remove: true }],
      [{ _tag: "Clear", phrase: 0, chan: null }, "/seq/clear", { phrase: 0 }],
      [{ _tag: "Clear", phrase: 0, chan: 2 }, "/seq/clear", { phrase: 0, chan: 2 }],
      [{ _tag: "Tempo", bpm: 140 }, "/seq/tempo", { bpm: 140 }],
      [{ _tag: "Length", phrase: 2, chan: 0, steps: 32 }, "/seq/length", { phrase: 2, chan: 0, steps: 32 }],
      [{ _tag: "Transport", action: "start" }, "/seq/transport", { action: "start" }],
    ]
    for (const [request] of cases) {
      const msg = await runCore(executeCoreCmd({ _tag: "SeqEdit", request }), { api })
      expect(msg._tag).toBe("SeqEditCompleted")
    }
    expect(posts).toEqual(cases.map(([, path, body]) => ({ path, body })))
    const failed = await runCore(
      executeCoreCmd({ _tag: "SeqEdit", request: { _tag: "Tempo", bpm: 99 } }),
      { api: makeApi({ seqPost: () => Effect.fail(new ApiError({ message: "busy", status: null })) }) },
    )
    expect(failed).toEqual(AppMessage.SeqEditFailed({ message: "busy" }))
  })

  test("scene, history and timing commands map to endpoints and messages", async () => {
    const seq = seqStateFixture({ phrase: 1 })
    const scenes = seqScenesFixture()
    const posts: Array<{ path: string; body: unknown }> = []
    const stateCalls: number[] = []
    const historyCalls: Array<{ kind: string; body: unknown }> = []
    const playCalls: number[] = []
    const timingBodies: Array<Readonly<Record<string, number>>> = []
    const api = makeApi({
      seqSceneState: (index) => {
        stateCalls.push(index)
        return Effect.succeed(seq)
      },
      seqScenes: Effect.succeed({ scenes, active: 1 }),
      seqScenePost: (path, body) => {
        posts.push({ path: String(path), body })
        return Effect.succeed({ ok: true, error: null, scenes, scene: 1 })
      },
      seqScenePlay: (index) => {
        playCalls.push(index)
        return Effect.succeed(seq)
      },
      seqSceneStop: Effect.succeed(seqStateFixture()),
      seqHistory: (kind, body) => {
        historyCalls.push({ kind, body })
        return Effect.succeed({ changed: true, view: seq })
      },
      seqTiming: Effect.succeed(seqTimingFixture()),
      seqSetTiming: (body) => {
        timingBodies.push(body)
        return Effect.succeed({ ...seqTimingFixture(), swingAmount: 0.25 })
      },
    })
    expect(await runCore(executeCoreCmd({ _tag: "FetchSeqScenes" }), { api })).toEqual(
      AppMessage.SeqScenesFetched({ scenes }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "FetchSeqTiming" }), { api })).toEqual(
      AppMessage.SeqTimingLoaded({ timing: seqTimingFixture() }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqSceneLoad", index: 3 }), { api })).toEqual(
      AppMessage.SeqSceneLoaded({ state: seq }),
    )
    expect(stateCalls).toEqual([3])
    expect(await runCore(executeCoreCmd({ _tag: "SeqSceneAdd", name: null }), { api })).toEqual(
      AppMessage.SeqSceneAdded({ scenes, index: 1 }),
    )
    expect(
      await runCore(executeCoreCmd({ _tag: "SeqSceneDuplicate", index: 1, name: null }), { api }),
    ).toEqual(AppMessage.SeqSceneDuplicated({ scenes, index: 1 }))
    expect(await runCore(executeCoreCmd({ _tag: "SeqSceneRemove", index: 1 }), { api })).toEqual(
      AppMessage.SeqSceneRemoved({ scenes, index: 1 }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqSceneRename", index: 1, name: "Verse" }), { api })).toEqual(
      AppMessage.SeqSceneRenamed({ scenes, index: 1, name: "Verse" }),
    )
    expect(posts).toEqual([
      { path: "/seq/scene/add", body: {} },
      { path: "/seq/scene/duplicate", body: { index: 1 } },
      { path: "/seq/scene/remove", body: { index: 1 } },
      { path: "/seq/scene/rename", body: { index: 1, name: "Verse" } },
    ])
    expect(await runCore(executeCoreCmd({ _tag: "SeqScenePlay", index: 1 }), { api })).toEqual(
      AppMessage.SeqScenePlayed({ state: seq }),
    )
    expect(playCalls).toEqual([1])
    expect(await runCore(executeCoreCmd({ _tag: "SeqSceneStop" }), { api })).toEqual(
      AppMessage.SeqSceneStopped({ state: seqStateFixture() }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqUndo", phrase: 1, chan: 2 }), { api })).toEqual(
      AppMessage.SeqHistoryCompleted({ kind: "undo", changed: true, state: seq }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqRedo", phrase: 1, chan: 2 }), { api })).toEqual(
      AppMessage.SeqHistoryCompleted({ kind: "redo", changed: true, state: seq }),
    )
    expect(historyCalls).toEqual([
      { kind: "undo", body: { phrase: 1, chan: 2 } },
      { kind: "redo", body: { phrase: 1, chan: 2 } },
    ])
    expect(
      await runCore(
        executeCoreCmd({
          _tag: "SeqTimingSet",
          patch: {
            metronomeMode: null,
            metronomeVolume: null,
            swingAmount: 0.25,
            swingDiv: null,
            quantize: null,
          },
        }),
        { api },
      ),
    ).toEqual(AppMessage.SeqTimingLoaded({ timing: { ...seqTimingFixture(), swingAmount: 0.25 } }))
    expect(timingBodies).toEqual([{ swingAmount: 0.25 }])

    const failing = makeApi({
      seqScenes: Effect.fail(new ApiError({ message: "scenes down", status: 503 })),
      seqSceneState: () => Effect.fail(new ApiError({ message: "missing", status: 400 })),
      seqScenePost: () => Effect.fail(new ApiError({ message: "limit reached", status: 400 })),
      seqHistory: () => Effect.fail(new ApiError({ message: "bad chan", status: 400 })),
      seqSetTiming: () => Effect.fail(new ApiError({ message: "bad timing", status: 400 })),
    })
    expect(await runCore(executeCoreCmd({ _tag: "FetchSeqScenes" }), { api: failing })).toEqual(
      AppMessage.SeqScenesFailed({ message: "scenes down" }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqSceneLoad", index: 4 }), { api: failing })).toEqual(
      AppMessage.SeqSceneLoadFailed({ index: 4, message: "missing" }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqSceneAdd", name: null }), { api: failing })).toEqual(
      AppMessage.SeqSceneActionFailed({ operation: "add", message: "limit reached" }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqUndo", phrase: 1, chan: 9 }), { api: failing })).toEqual(
      AppMessage.SeqHistoryFailed({ message: "bad chan" }),
    )
    expect(
      await runCore(
        executeCoreCmd({
          _tag: "SeqTimingSet",
          patch: {
            metronomeMode: 9,
            metronomeVolume: null,
            swingAmount: null,
            swingDiv: null,
            quantize: null,
          },
        }),
        { api: failing },
      ),
    ).toEqual(AppMessage.SeqTimingSetFailed({ message: "bad timing" }))
  })

  test("record and arrangement commands map requests, replies and failures", async () => {
    const recordPosts: Array<Readonly<Record<string, unknown>>> = []
    const arrangementPosts: Array<{ readonly path: string; readonly body: unknown }> = []
    const startedStatus = seqRecordStatusFixture({
      recording: true,
      phrase: 1,
      countIn: 2,
      quantize: 8,
      replace: true,
    })
    const stopView = seqStateFixture({ phrase: 1 })
    const arrangementView = seqArrangementViewFixture({
      items: [{ phrase: 0, repeats: 2 }],
      loop: true,
      playing: true,
      currentIndex: 0,
      currentRepeat: 1,
    })
    const api = makeApi({
      seqRecord: Effect.succeed(seqRecordStatusFixture({ phrase: 1 })),
      seqRecordPost: (body) => {
        recordPosts.push(body)
        const action = body.action
        return Effect.succeed({
          ok: true,
          error: null,
          status:
            action === "start"
              ? startedStatus
              : seqRecordStatusFixture({ recorded: action === "stop" ? 2 : 0 }),
          recorded: action === "stop" ? 2 : 0,
          channels: action === "stop" ? [0] : [],
          view: action === "stop" ? stopView : null,
        })
      },
      seqArrangement: Effect.succeed(seqArrangementViewFixture({ items: [] })),
      seqArrangementPost: (path, body) => {
        arrangementPosts.push({ path, body })
        return Effect.succeed(
          path === "/seq/arrangement"
            ? seqArrangementViewFixture({ items: [{ phrase: 0, repeats: 2 }], loop: true })
            : arrangementView,
        )
      },
    })

    expect(await runCore(executeCoreCmd({ _tag: "FetchSeqRecord" }), { api })).toEqual(
      AppMessage.SeqRecordFetched({ status: seqRecordStatusFixture({ phrase: 1 }) }),
    )
    const startedMsg = await runCore(
      executeCoreCmd({
        _tag: "SeqRecordStart",
        phrase: 1,
        chan: null,
        countIn: 2,
        quantize: 8,
        replace: true,
      }),
      { api },
    )
    expect(startedMsg).toMatchObject({ _tag: "SeqRecordStarted", status: startedStatus })
    expect(startedMsg._tag === "SeqRecordStarted" && typeof startedMsg.atMs).toBe("number")
    expect(
      await runCore(executeCoreCmd({ _tag: "SeqRecordStop" }), { api }),
    ).toEqual(
      AppMessage.SeqRecordStopped({
        status: seqRecordStatusFixture({ recorded: 2 }),
        recorded: 2,
        channels: [0],
        view: stopView,
      }),
    )
    expect(
      await runCore(executeCoreCmd({ _tag: "SeqRecordCancel" }), { api }),
    ).toEqual(
      AppMessage.SeqRecordCancelled({ status: seqRecordStatusFixture({ recorded: 0 }) }),
    )
    expect(recordPosts).toEqual([
      {
        action: "start",
        phrase: 1,
        chan: null,
        countIn: 2,
        quantize: 8,
        replace: true,
        clientCapture: false,
      },
      { action: "stop" },
      { action: "cancel" },
    ])

    expect(await runCore(executeCoreCmd({ _tag: "FetchSeqArrangement" }), { api })).toEqual(
      AppMessage.SeqArrangementFetched({ view: seqArrangementViewFixture({ items: [] }) }),
    )
    expect(
      await runCore(
        executeCoreCmd({
          _tag: "SeqArrangementSave",
          items: [{ phrase: 0, repeats: 2 }],
          loop: true,
        }),
        { api },
      ),
    ).toEqual(
      AppMessage.SeqArrangementSaved({
        view: seqArrangementViewFixture({ items: [{ phrase: 0, repeats: 2 }], loop: true }),
      }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqArrangementPlay" }), { api })).toEqual(
      AppMessage.SeqArrangementPlayed({ view: arrangementView }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqArrangementStop" }), { api })).toEqual(
      AppMessage.SeqArrangementStopped({ view: arrangementView }),
    )
    expect(arrangementPosts).toEqual([
      { path: "/seq/arrangement", body: { items: [{ phrase: 0, repeats: 2 }], loop: true } },
      { path: "/seq/arrangement/play", body: {} },
      { path: "/seq/arrangement/stop", body: {} },
    ])

    const failing = makeApi({
      seqRecord: Effect.fail(new ApiError({ message: "record down", status: 503 })),
      seqRecordPost: () => Effect.fail(new ApiError({ message: "no live decks", status: 400 })),
      seqArrangement: Effect.fail(new ApiError({ message: "arr down", status: 503 })),
      seqArrangementPost: (_path, body) =>
        Effect.fail(
          new ApiError({
            message: body === undefined ? "arrangement failed" : "arrangement rejected",
            status: 400,
          }),
        ),
    })
    expect(await runCore(executeCoreCmd({ _tag: "FetchSeqRecord" }), { api: failing })).toEqual(
      AppMessage.SeqRecordFailed({ message: "record down" }),
    )
    expect(
      await runCore(
        executeCoreCmd({
          _tag: "SeqRecordStart",
          phrase: 0,
          chan: null,
          countIn: 0,
          quantize: 1,
          replace: false,
        }),
        { api: failing },
      ),
    ).toEqual(AppMessage.SeqRecordActionFailed({ message: "no live decks" }))
    expect(await runCore(executeCoreCmd({ _tag: "SeqRecordStop" }), { api: failing })).toEqual(
      AppMessage.SeqRecordActionFailed({ message: "no live decks" }),
    )
    expect(await runCore(executeCoreCmd({ _tag: "SeqRecordCancel" }), { api: failing })).toEqual(
      AppMessage.SeqRecordActionFailed({ message: "no live decks" }),
    )
    expect(
      await runCore(executeCoreCmd({ _tag: "FetchSeqArrangement" }), { api: failing }),
    ).toEqual(AppMessage.SeqArrangementActionFailed({ operation: "fetch", message: "arr down" }))
    expect(
      await runCore(
        executeCoreCmd({ _tag: "SeqArrangementSave", items: [], loop: false }),
        { api: failing },
      ),
    ).toEqual(
      AppMessage.SeqArrangementActionFailed({ operation: "save", message: "arrangement rejected" }),
    )
    expect(
      await runCore(executeCoreCmd({ _tag: "SeqArrangementPlay" }), { api: failing }),
    ).toEqual(
      AppMessage.SeqArrangementActionFailed({ operation: "play", message: "arrangement rejected" }),
    )
    expect(
      await runCore(executeCoreCmd({ _tag: "SeqArrangementStop" }), { api: failing }),
    ).toEqual(
      AppMessage.SeqArrangementActionFailed({ operation: "stop", message: "arrangement rejected" }),
    )
  })

  test("snapshot operations map replies, fallback view and errors", async () => {
    const posts: Array<[string, unknown]> = []
    const view = { snapshots: ["a.zss"], current: "a.zss", zs3: [], currentZs3: null }
    const api = makeApi({
      snapPost: (path, body) => {
        posts.push([String(path), body])
        return Effect.succeed(normalizeSnapReply({ ok: true, loaded: "a.zss", selected: true } as never))
      },
      snapList: Effect.succeed(view),
    })
    const loaded = await runCore(executeCoreCmd({ _tag: "LoadSnapshot", name: "a.zss" }), { api })
    expect(loaded).toEqual(AppMessage.SnapshotLoaded({ view, loaded: "a.zss" }))
    expect(posts[0]).toEqual(["/snapshots/load", { name: "a.zss" }])
    const saveApi = makeApi({
      snapPost: (_path, body) => Effect.succeed(normalizeSnapReply({ ok: true, saved: String((body as { name?: string }).name) })),
    })
    const saved = await runCore(executeCoreCmd({ _tag: "SaveSnapshot", name: "new.zss", overwrite: false }), { api: saveApi })
    expect(saved).toEqual(AppMessage.SnapshotSaved({ view, saved: "new.zss" }))
    const zs3Save = await runCore(executeCoreCmd({ _tag: "SaveZs3", title: "Verse" }), {
      api: makeApi({
        snapPost: () => Effect.succeed(normalizeSnapReply({ ok: true, saved_zs3: "zs3-2", title: "Verse" })),
      }),
    })
    expect(zs3Save).toEqual(AppMessage.Zs3Saved({ view, savedZs3: "zs3-2", title: "Verse" }))
    const zs3Load = await runCore(executeCoreCmd({ _tag: "LoadZs3", id: "zs3-1" }), { api: saveApi })
    expect(zs3Load).toEqual(AppMessage.Zs3Loaded({ view, loadedZs3: null, requestedId: "zs3-1" }))
    const stepped = await runCore(executeCoreCmd({ _tag: "StepZs3", forward: false }), {
      api: makeApi({
        snapPost: () => Effect.succeed(normalizeSnapReply({ ok: true, changed: false, message: "no previous ZS3" })),
      }),
    })
    expect(stepped).toEqual(
      AppMessage.Zs3Stepped({ view, changed: false, loadedZs3: null, message: "no previous ZS3", forward: false }),
    )
    const failed = await runCore(executeCoreCmd({ _tag: "FetchSnapshots" }), {
      api: makeApi({ snapList: Effect.fail(new ApiError({ message: "offline", status: 503 })) }),
    })
    expect(failed).toEqual(AppMessage.SnapshotsFetchFailed({ message: "offline" }))
  })

  test("setlist operations map bodies, replies and errors", async () => {
    const view = {
      items: [
        { id: "sl-1", kind: "snapshot" as const, snapshot: "a.zss", title: "a", zs3Id: null },
        { id: "sl-2", kind: "zs3" as const, snapshot: "a.zss", title: "Verse", zs3Id: "zs3-1" },
      ],
      activeId: "sl-2" as string | null,
      available: {
        snapshots: ["a.zss", "b.zss"],
        current: "a.zss",
        zs3: [{ id: "zs3-1", title: "Verse", index: 0 }],
      },
    }
    const posts: Array<[string, unknown]> = []
    const api = makeApi({
      setlist: Effect.succeed(view),
      setlistPost: (path, body) => {
        posts.push([String(path), body])
        return Effect.succeed(
          normalizeSetlistReply({
            ok: true,
            items: view.items,
            activeId: view.activeId,
            available: view.available,
            item: view.items[1],
            changed: true,
          }),
        )
      },
    })

    const fetched = await runCore(executeCoreCmd({ _tag: "FetchSetlist" }), { api })
    expect(fetched).toEqual(AppMessage.SetlistFetched({ view }))

    const added = await runCore(
      executeCoreCmd({ _tag: "SetlistAdd", target: { _tag: "Snapshot", snapshot: "b.zss" } }),
      { api },
    )
    expect(added).toEqual(AppMessage.SetlistAdded({ view, item: view.items[1] }))
    const addedZs3 = await runCore(
      executeCoreCmd({ _tag: "SetlistAdd", target: { _tag: "Zs3", zs3Id: "zs3-1" } }),
      { api },
    )
    expect(addedZs3._tag).toBe("SetlistAdded")
    const moved = await runCore(executeCoreCmd({ _tag: "SetlistMove", id: "sl-2", delta: -1 }), { api })
    expect(moved).toEqual(AppMessage.SetlistMoved({ view, item: view.items[1] }))
    const removed = await runCore(executeCoreCmd({ _tag: "SetlistRemove", id: "sl-2" }), { api })
    expect(removed).toEqual(AppMessage.SetlistRemoved({ view, item: view.items[1] }))
    const loaded = await runCore(executeCoreCmd({ _tag: "SetlistLoad", id: "sl-2" }), { api })
    expect(loaded).toEqual(AppMessage.SetlistLoaded({ view, item: view.items[1], changed: true }))
    const stepped = await runCore(executeCoreCmd({ _tag: "SetlistStep", forward: false }), { api })
    expect(stepped).toEqual(
      AppMessage.SetlistStepped({ view, item: view.items[1], changed: true, forward: false }),
    )
    expect(posts).toEqual([
      ["/setlist/add", { kind: "snapshot", snapshot: "b.zss" }],
      ["/setlist/add", { kind: "zs3", zs3Id: "zs3-1" }],
      ["/setlist/move", { id: "sl-2", delta: -1 }],
      ["/setlist/remove", { id: "sl-2" }],
      ["/setlist/load", { id: "sl-2" }],
      ["/setlist/prev", {}],
    ])

    // At the ends the server answers changed:false without loading anything.
    const endApi = makeApi({
      setlistPost: () =>
        Effect.succeed(
          normalizeSetlistReply({
            ok: true,
            items: view.items,
            activeId: "sl-2",
            available: view.available,
            item: view.items[1],
            changed: false,
          }),
        ),
    })
    const atEnd = await runCore(executeCoreCmd({ _tag: "SetlistStep", forward: true }), { api: endApi })
    expect(atEnd).toEqual(
      AppMessage.SetlistStepped({ view, item: view.items[1], changed: false, forward: true }),
    )

    // An add reply without the new item is a typed failure, not a silent success.
    const noItemApi = makeApi({
      setlistPost: () => Effect.succeed(normalizeSetlistReply({ ok: true, items: [], activeId: null })),
    })
    const noItem = await runCore(
      executeCoreCmd({ _tag: "SetlistAdd", target: { _tag: "Snapshot", snapshot: "a.zss" } }),
      { api: noItemApi },
    )
    expect(noItem._tag).toBe("SetlistActionFailed")

    const failed = await runCore(executeCoreCmd({ _tag: "FetchSetlist" }), {
      api: makeApi({ setlist: Effect.fail(new ApiError({ message: "setlist down", status: 503 })) }),
    })
    expect(failed).toEqual(AppMessage.SetlistFetchFailed({ message: "setlist down" }))
    const actionFailed = await runCore(executeCoreCmd({ _tag: "SetlistLoad", id: "sl-9" }), {
      api: makeApi({
        setlistPost: () => Effect.fail(new ApiError({ message: "unknown setlist item 'sl-9'", status: 404 })),
      }),
    })
    expect(actionFailed).toEqual(
      AppMessage.SetlistActionFailed({ message: "unknown setlist item 'sl-9'" }),
    )
  })

  test("fullscreen/audio outputs/fetch routes", async () => {
    const full = await runCore(executeCoreCmd({ _tag: "ToggleFullscreen" }))
    expect(full).toEqual(AppMessage.FullscreenChanged({ active: true }))
    const failed = await runCore(executeCoreCmd({ _tag: "ToggleFullscreen" }), {
      platform: Platform.of({
        ...makePlatform().service,
        toggleFullscreen: Effect.fail(new PlatformError({ message: "blocked" })),
      } as never),
    })
    expect(failed).toEqual(AppMessage.FullscreenFailed({ message: "blocked" }))
    const outputs = await runCore(executeCoreCmd({ _tag: "LoadAudioOutputs" }))
    expect(outputs).toEqual(
      AppMessage.AudioOutputsLoaded({ outputs: { _tag: "Ready", devices: [{ deviceId: "", label: "default" }] } }),
    )
    const routes = await runCore(executeCoreCmd({ _tag: "FetchRoutes" }), {
      api: makeApi({ routes: Effect.succeed([{ dev: 1, lo: 0, hi: 127, chan: 1 }]) }),
    })
    expect(routes).toEqual(AppMessage.RoutesLoaded({ rules: [{ dev: 1, lo: 0, hi: 127, chan: 1 }] }))
    const { state } = bootstrappedMsg()
    if (state === null) throw new Error()
    const refreshed = await runCore(executeCoreCmd({ _tag: "RefreshAll", reason: "restore" }), {
      api: makeApi({ state: Effect.succeed(state) }),
    })
    expect(refreshed._tag).toBe("BackendRefreshed")
  })

  test("MPK actions call the API and map completed/failed replies", async () => {
    const mpk = mpkStateFixture({ lastAction: "preset +1 -> Bells" })
    const actions: MpkActionPayload[] = []
    const api = makeApi({
      mpkAction: (action) => {
        actions.push(action)
        return Effect.succeed(mpk)
      },
    })
    const completed = await runCore(
      executeCoreCmd({ _tag: "MpkAction", action: { _tag: "Preset", step: 1 } }),
      { api },
    )
    expect(completed).toEqual(AppMessage.MpkActionCompleted({ mpk }))
    expect(actions).toEqual([{ _tag: "Preset", step: 1 }])

    const setAction: MpkActionPayload = {
      _tag: "Set",
      keysChan: null,
      padsChan: 4,
      knobActions: ["none", "presets", "focusDeck", "rack1", "rack2", "rack3", "level", "balance"],
    }
    const setDone = await runCore(
      executeCoreCmd({ _tag: "MpkAction", action: setAction }),
      { api },
    )
    expect(setDone).toEqual(AppMessage.MpkActionCompleted({ mpk }))
    expect(actions[1]).toEqual(setAction)

    const failed = await runCore(
      executeCoreCmd({ _tag: "MpkAction", action: { _tag: "Focus", step: 1 } }),
      {
        api: makeApi({
          mpkAction: () => Effect.fail(new ApiError({ message: "no decks", status: 400 })),
        }),
      },
    )
    expect(failed).toEqual(AppMessage.MpkActionFailed({ message: "no decks" }))

    const refreshed = await runCore(executeCoreCmd({ _tag: "RefreshAll", reason: "mpk" }), { api })
    expect(refreshed._tag).toBe("BackendRefreshed")
  })

  test("silent commands call platform, midi, monitor and swallow api errors", async () => {
    const platform = makePlatform()
    const midi = makeMidi()
    const monitor = makeMonitor()
    await runCore(executeCoreCmdSilent({ _tag: "SavePref", key: "surface", value: "pads" }), { platform: platform.service })
    await runCore(executeCoreCmdSilent({ _tag: "HistoryPush", hash: "#/play", sameUrl: true, historySheet: "decks", from: null }), { platform: platform.service })
    await runCore(executeCoreCmdSilent({ _tag: "HistoryReplace", hash: "#/seq", sameUrl: false, historySheet: null, from: "#/play" }), { platform: platform.service })
    await runCore(executeCoreCmdSilent({ _tag: "HistoryBack" }), { platform: platform.service })
    await runCore(executeCoreCmdSilent({ _tag: "MidiSynth", bytes: [0x90, 60, 100] }), { midi: midi.service })
    await runCore(executeCoreCmdSilent({ _tag: "MidiPanic" }), { midi: midi.service })
    await runCore(executeCoreCmdSilent({ _tag: "MonitorStart", mode: "safe", sinkId: "speaker" }), { monitor: monitor.service })
    await runCore(executeCoreCmdSilent({ _tag: "MonitorStop" }), { monitor: monitor.service })
    await runCore(executeCoreCmdSilent({ _tag: "MonitorSetMode", mode: "low" }), { monitor: monitor.service })
    await runCore(executeCoreCmdSilent({ _tag: "MonitorSetSink", sinkId: "speaker" }), { monitor: monitor.service })
    expect(platform.log).toEqual([
      ["persist", ["surface", "pads"]],
      ["push", { hash: "#/play", sameUrl: true, historySheet: "decks", from: null }],
      ["replace", { hash: "#/seq", sameUrl: false, historySheet: null, from: "#/play" }],
      ["back", undefined],
    ])
    expect(midi.log).toEqual([
      ["synth", [0x90, 60, 100]],
      ["panic", undefined],
    ])
    expect(monitor.log).toEqual([
      ["start", { mode: "safe", sinkId: "speaker" }],
      ["stop", undefined],
      ["mode", "low"],
      ["sink", "speaker"],
    ])
    const bodies: Array<Record<string, unknown>> = []
    const failing = makeApi({
      cmd: (body) => {
        bodies.push({ ...body })
        return Effect.fail(new ApiError({ message: "down", status: null }))
      },
    })
    await runCore(executeCoreCmdSilent({ _tag: "ControlFocus", deckId: 2 }), { api: failing })
    await runCore(executeCoreCmdSilent({ _tag: "ControlFollow", on: true, zmip: null }), { api: failing })
    await runCore(executeCoreCmdSilent({ _tag: "ControlFollow", on: true, zmip: 4 }), { api: failing })
    await runCore(executeCoreCmdSilent({ _tag: "ControlUnroute", zmip: 4, route: true }), { api: failing })
    expect(bodies).toEqual([
      { cmd: "focus", chain_id: 2 },
      { cmd: "follow", on: true },
      { cmd: "follow", on: true, zmip: 4 },
      { cmd: "unroute", zmip: 4, route: true },
    ])
  })

  test("switch commands serialize/debounce through the API body", async () => {
    const bodies: Array<Record<string, unknown>> = []
    const api = makeApi({
      cmd: (body) => {
        bodies.push({ ...body })
        return Effect.succeed(null)
      },
    })
    await runCore(executeCoreCmdSwitch({ _tag: "SetParam", chainId: 2, procId: 102, symbol: "volume", value: 88 }), { api })
    await runCore(executeCoreCmdSwitch({ _tag: "MixerSet", chainId: 2, field: { _tag: "Level", value: 0.5 } }), { api })
    await runCore(executeCoreCmdSwitch({ _tag: "MixerSet", chainId: 2, field: { _tag: "Mute", value: true } }), { api })
    await runCore(executeCoreCmdSwitch({ _tag: "MixerSet", chainId: 2, field: { _tag: "Balance", value: -0.5 } }), { api })
    await runCore(executeCoreCmdSwitch({ _tag: "MixerSet", chainId: 2, field: { _tag: "Solo", value: false } }), { api })
    expect(bodies).toEqual([
      { cmd: "set_param", chain_id: 2, proc_id: 102, symbol: "volume", value: 88 },
      { cmd: "mixer", chain_id: 2, level: 0.5 },
      { cmd: "mixer", chain_id: 2, mute: true },
      { cmd: "mixer", chain_id: 2, balance: -0.5 },
      { cmd: "mixer", chain_id: 2, solo: false },
    ])
    await runCore(executeCoreCmdSwitch({ _tag: "SeqEdit", request: { _tag: "Tempo", bpm: 100 } }), { api })
    expect(bodies.length).toBe(5)
  })

  test("health fetch, bootstrap health error and panic reuse the HTTP API", async () => {
    const report = healthReportFixture()
    const fetched = await runCore(executeCoreCmd({ _tag: "FetchHealth" }), {
      api: makeApi({ health: Effect.succeed(report) }),
    })
    expect(fetched).toEqual(AppMessage.HealthFetched({ report }))

    const failed = await runCore(executeCoreCmd({ _tag: "FetchHealth" }), {
      api: makeApi({ health: Effect.fail(new ApiError({ message: "health down", status: 503 })) }),
    })
    expect(failed).toEqual(AppMessage.HealthFetchFailed({ message: "health down" }))

    const booted = await runCore(executeCoreCmd({ _tag: "Bootstrap" }), {
      api: makeApi({ health: Effect.fail(new ApiError({ message: "health down", status: 503 })) }),
    })
    expect(booted._tag).toBe("Bootstrapped")
    if (booted._tag !== "Bootstrapped") throw new Error()
    expect(booted.health).toBeNull()
    expect(booted.healthError).toBe("health down")
    expect(booted.state?.zynthian.chains.length).toBe(4)

    let panicCalls = 0
    const midi = makeMidi()
    await runCore(executeCoreCmdSilent({ _tag: "MidiPanic" }), {
      api: makeApi({
        panic: Effect.sync(() => {
          panicCalls += 1
        }),
      }),
      midi: midi.service,
    })
    expect(panicCalls).toBe(1)
    expect(midi.log).toEqual([["panic", undefined]])

    // A failing HTTP panic must not break the websocket panic path.
    await runCore(executeCoreCmdSilent({ _tag: "MidiPanic" }), {
      api: makeApi({ panic: Effect.fail(new ApiError({ message: "down", status: 503 })) }),
      midi: midi.service,
    })
    expect(midi.log).toEqual([
      ["panic", undefined],
      ["panic", undefined],
    ])
  })
})

// ---------------------------------------------------------------------------
// Monitor service with a fake browser audio environment

class FakeContext implements AudioContextLike {
  readonly baseLatency = 0.01
  readonly outputLatency = 0.03
  readonly sampleRate = 48000
  readonly destination = {}
  closed = false
  resumed = false
  sinkId: string | null = null
  moduleUrl: string | null = null
  failModule = false
  failResume = false
  scriptNode: FakeScriptProcessor | null = null
  readonly audioWorklet = {
    addModule: async (url: string): Promise<void> => {
      this.moduleUrl = url
      if (this.failModule) throw new Error("module failed")
    },
  }
  resume = async (): Promise<void> => {
    if (this.failResume) throw new Error("resume failed")
    this.resumed = true
  }
  close = async (): Promise<void> => {
    this.closed = true
  }
  setSinkId = async (id: string): Promise<void> => {
    this.sinkId = id
  }
  createScriptProcessor = (): ScriptProcessorLike => {
    this.scriptNode = new FakeScriptProcessor()
    return this.scriptNode
  }
}

class FakeWorklet implements WorkletNodeLike {
  connected = false
  disconnected = false
  posted: Array<{ msg: unknown; transfer?: ReadonlyArray<Transferable> }> = []
  readonly port = {
    onmessage: null as ((ev: { readonly data: unknown }) => void) | null,
    postMessage: (msg: unknown, transfer?: ReadonlyArray<Transferable>): void => {
      this.posted.push({ msg, transfer })
    },
  }
  connect(): void {
    this.connected = true
  }
  disconnect(): void {
    this.disconnected = true
  }
}

class FakeSocket implements WebSocketLike {
  binaryType = ""
  readyState = 1
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((ev: { readonly data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly url: string) {}
  close(): void {
    this.closed = true
    this.readyState = 3
  }
  send(): void {}
}

class FakeScriptProcessor implements ScriptProcessorLike {
  onaudioprocess: ((ev: { readonly outputBuffer: { getChannelData: (i: number) => Float32Array } }) => void) | null = null
  connected = false
  disconnected = false
  connect(): void {
    this.connected = true
  }
  disconnect(): void {
    this.disconnected = true
  }
}

const fakeEnv = (options: { readonly noWorklet?: boolean; readonly failModule?: boolean; readonly failResume?: boolean } = {}) => {
  const contexts: FakeContext[] = []
  const worklets: FakeWorklet[] = []
  const sockets: FakeSocket[] = []
  const env: MonitorEnvironmentService = {
    createContext: () => {
      const c = new FakeContext()
      c.failModule = options.failModule ?? false
      c.failResume = options.failResume ?? false
      if (options.noWorklet === true) {
        Object.defineProperty(c, "audioWorklet", { value: undefined })
      }
      contexts.push(c)
      return c
    },
    createWorkletNode: () => {
      const w = new FakeWorklet()
      worklets.push(w)
      return w
    },
    createWebSocket: (url) => {
      const s = new FakeSocket(url)
      sockets.push(s)
      return s
    },
    socketUrl: () => "wss://box/ws/audio",
  }
  const layer = MonitorService.layer.pipe(Layer.provide(Layer.succeed(MonitorEnvironment, env)))
  return { env, layer, contexts, worklets, sockets }
}

const runMonitor = <A>(
  fakes: ReturnType<typeof fakeEnv>,
  fn: (monitor: MonitorService["Service"]) => Effect.Effect<A>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*() {
        const monitor = yield* MonitorService
        return yield* fn(monitor)
      }),
    ).pipe(Effect.provide(fakes.layer)),
  )

describe("monitor service lifecycle", () => {
  test("single start creates one context/worklet/socket, stats update, mode/sink apply, stop cleans up", async () => {
    const fakes = fakeEnv()
    await runMonitor(fakes, (m) =>
      Effect.gen(function*() {
        expect((yield* m.current)._tag).toBe("Off")
        yield* m.start({ mode: "auto", sinkId: "sink1" })
        expect((yield* m.current)._tag).toBe("On")
        expect(fakes.contexts.length).toBe(1)
        expect(fakes.worklets.length).toBe(1)
        expect(fakes.sockets.length).toBe(1)
        const ctx = fakes.contexts[0]!
        const worklet = fakes.worklets[0]!
        const socket = fakes.sockets[0]!
        expect(ctx.moduleUrl).toBe("/audio-worklet.js")
        expect(ctx.resumed).toBe(true)
        expect(ctx.sinkId).toBe("sink1")
        expect(worklet.connected).toBe(true)
        expect(socket.url).toBe("wss://box/ws/audio")
        // Duplicate start while on must not create a second context.
        yield* m.start({ mode: "auto", sinkId: "sink1" })
        expect(fakes.contexts.length).toBe(1)
        expect(fakes.sockets.length).toBe(1)
        // Worklet stats message updates state.
        worklet.port.onmessage?.({ data: { type: "stats", bufferMs: 22, targetMs: 21, underruns: 2, dropped: 3, peak: 0.4 } })
        const on = yield* m.current
        expect(on._tag).toBe("On")
        if (on._tag === "On") {
          expect(on.stats.bufferMs).toBe(22)
          expect(on.stats.underruns).toBe(2)
          expect(on.baseLatencyMs).toBeCloseTo(10, 5)
          expect(on.deviceLatencyMs).toBeCloseTo(30, 5)
        }
        // Mode/sink apply to the running session.
        yield* m.setMode("safe")
        expect(worklet.posted.some((p) => {
          const msg = p.msg as { type?: string; frames?: number; floorFrames?: number; auto?: boolean }
          return msg.type === "target" && msg.frames === 3840 && msg.floorFrames === 2880 && msg.auto === false
        })).toBe(true)
        yield* m.setSink("sink2")
        expect(ctx.sinkId).toBe("sink2")
        // Feed a binary audio block (8-byte header + 2 stereo i16 frames) to the worklet.
        const block = new ArrayBuffer(8 + 4 * 4)
        const dv = new DataView(block)
        dv.setUint16(4, 4, true)
        dv.setInt16(8, 1000, true)
        dv.setInt16(10, -1000, true)
        socket.onmessage?.({ data: block })
        expect(worklet.posted.some((p) => (p.msg as { type?: string }).type === "pcm")).toBe(true)
        // Stop releases everything and publishes Off.
        yield* m.stop
        expect((yield* m.current)._tag).toBe("Off")
        expect(ctx.closed).toBe(true)
        expect(worklet.disconnected).toBe(true)
        expect(socket.closed).toBe(true)
        // Starting again creates exactly one fresh session (no leak of old one).
        yield* m.start({ mode: "low", sinkId: "" })
        expect((yield* m.current)._tag).toBe("On")
        expect(fakes.contexts.length).toBe(2)
        expect(fakes.contexts.filter((c) => !c.closed).length).toBe(1)
        yield* m.stop
        expect(fakes.contexts.every((c) => c.closed)).toBe(true)
      }),
    )
  })

  test("concurrent starts collapse to one session; concurrent stop/start sequence stays consistent", async () => {
    const fakes = fakeEnv()
    await runMonitor(fakes, (m) =>
      Effect.gen(function*() {
        // Three starts racing through the semaphore -> exactly one context/socket.
        yield* Effect.all(
          [
            m.start({ mode: "auto", sinkId: "" }),
            m.start({ mode: "auto", sinkId: "" }),
            m.start({ mode: "auto", sinkId: "" }),
          ],
          { concurrency: "unbounded" },
        )
        expect((yield* m.current)._tag).toBe("On")
        expect(fakes.contexts.length).toBe(1)
        expect(fakes.sockets.length).toBe(1)
        expect(fakes.contexts.filter((c) => !c.closed).length).toBe(1)
        // stop + start + stop in quick succession leaves off and no live resources.
        yield* Effect.all(
          [m.stop, m.start({ mode: "low", sinkId: "" }), m.stop],
          { concurrency: "unbounded" },
        )
        // At least one final stop ran; ensure cleanup by checking that one more
        // stop makes everything closed.
        yield* m.stop
        expect((yield* m.current)._tag).toBe("Off")
        expect(fakes.contexts.every((c) => c.closed)).toBe(true)
        expect(fakes.worklets.every((w) => w.disconnected)).toBe(true)
        expect(fakes.sockets.every((s) => s.closed)).toBe(true)
      }),
    )
  })

  test("remote socket close tears down resources and publishes Off", async () => {
    const fakes = fakeEnv()
    await runMonitor(fakes, (m) =>
      Effect.gen(function*() {
        yield* m.start({ mode: "auto", sinkId: "" })
        const socket = fakes.sockets[0]!
        const ctx = fakes.contexts[0]!
        const worklet = fakes.worklets[0]!
        socket.onclose?.()
        expect((yield* m.current)._tag).toBe("Off")
        expect(ctx.closed).toBe(true)
        expect(worklet.disconnected).toBe(true)
        expect(socket.closed).toBe(true)
      }),
    )
  })

  test("start failures clean up and leave the monitor Off", async () => {
    const failingModule = fakeEnv({ failModule: true })
    await runMonitor(failingModule, (m) =>
      Effect.gen(function*() {
        yield* m.start({ mode: "auto", sinkId: "" })
        expect((yield* m.current)._tag).toBe("Off")
        expect(failingModule.contexts[0]?.closed).toBe(true)
        expect(failingModule.sockets.length).toBe(0)
      }),
    )
    const failingResume = fakeEnv({ failResume: true })
    await runMonitor(failingResume, (m) =>
      Effect.gen(function*() {
        yield* m.start({ mode: "auto", sinkId: "" })
        expect((yield* m.current)._tag).toBe("Off")
        expect(failingResume.contexts[0]?.closed).toBe(true)
        expect(failingResume.worklets[0]?.disconnected).toBe(true)
      }),
    )
  })

  test("ScriptProcessor fallback path works when AudioWorklet is unavailable", async () => {
    const fakes = fakeEnv({ noWorklet: true })
    await runMonitor(fakes, (m) =>
      Effect.gen(function*() {
        yield* m.start({ mode: "low", sinkId: "" })
        expect((yield* m.current)._tag).toBe("On")
        const ctx = fakes.contexts[0]!
        const sp = ctx.scriptNode!
        expect(sp.connected).toBe(true)
        expect(fakes.worklets.length).toBe(0)
        // Feed PCM frames; the ring buffer will pull zeros initially and stats later.
        const socket = fakes.sockets[0]!
        const frames = 1024
        const block = new ArrayBuffer(8 + frames * 4)
        new DataView(block).setUint16(4, frames, true)
        socket.onmessage?.({ data: block })
        const left = new Float32Array(1024)
        const right = new Float32Array(1024)
        sp.onaudioprocess?.({ outputBuffer: { getChannelData: (i) => (i === 0 ? left : right) } })
        expect(left.length).toBe(1024)
        yield* m.stop
        expect((yield* m.current)._tag).toBe("Off")
        expect(ctx.closed).toBe(true)
        expect(sp.disconnected).toBe(true)
      }),
    )
  })
})

// Keep Schema referenced for transform types in this file.
void Schema
