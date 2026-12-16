// Effect interpreters for CoreCmd. All side effects live here; every branch
// returns a typed AppMessage (or void for silent intents) and never throws.

import { Effect } from "effect"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd, SeqRequest } from "../domain/commands.js"
import type { ApiState, AudioOutputsState, BankInfo, PresetInfo, SnapshotView, ZynthianState } from "../domain/model.js"
import { ApiError, Api, type SeqPath, type SnapPath } from "./api.js"
import { Platform } from "./platform.js"
import { Midi } from "./midi.js"
import { MonitorService } from "./monitor.js"

export interface Services {
  readonly api: Api["Service"]
  readonly platform: Platform["Service"]
  readonly midi: Midi["Service"]
  readonly monitor: MonitorService["Service"]
}

export type CoreServices = Api | Platform | Midi | MonitorService

export const coreServices = Effect.gen(function*() {
  const api = yield* Api
  const platform = yield* Platform
  const midi = yield* Midi
  const monitor = yield* MonitorService
  return { api, platform, midi, monitor } satisfies Services
})

const message = (msg: AppMessage): AppMessage => msg

const fetchOrNull = <A>(effect: Effect.Effect<A, ApiError>): Effect.Effect<A | null> =>
  effect.pipe(
    Effect.match({
      onSuccess: (a) => a,
      onFailure: () => null,
    }),
  )

const stateAfterCmd = (api: Api["Service"], body: Readonly<Record<string, unknown>>): Effect.Effect<ZynthianState, ApiError> =>
  Effect.gen(function*() {
    const fromCmd = yield* api.cmd(body)
    if (fromCmd !== null && fromCmd.chains.length > 0) return fromCmd
    const state = yield* api.state
    return state.zynthian
  })

const snapViewOf = (api: Api["Service"], view: SnapshotView | null): Effect.Effect<SnapshotView, ApiError> =>
  view !== null ? Effect.succeed(view) : api.snapList

const loadSoundPresetsEffect = (
  api: Api["Service"],
  deckId: number,
  synthName: string,
): Effect.Effect<AppMessage> =>
  Effect.gen(function*() {
    yield* api.cmd({ cmd: "banks", chain_id: deckId })
    const bcat = yield* api.catalog("banks")
    const banks = bcat.banks
    let chosen: BankInfo | null = null
    let presets: ReadonlyArray<PresetInfo> = []
    const attempts = Math.min(5, banks.length)
    for (let i = 0; i < attempts; i++) {
      const b = banks[i]
      if (b === undefined) break
      yield* api.cmd({ cmd: "presets", chain_id: deckId, bank: b.index })
      const pcat = yield* api.catalog("presets")
      chosen = b
      presets = pcat.presets
      if (presets.length > 0) break
    }
    return AppMessage.SoundPresetsLoaded({
      deckId,
      synthName,
      banks: [...banks],
      presets: [...presets],
      bank: chosen?.index ?? 0,
    })
  }).pipe(
    Effect.match({
      onSuccess: (m) => m,
      onFailure: (e) => AppMessage.SoundPresetsFailed({ deckId, synthName, message: e.message }),
    }),
  )

const seqEditEffect = (api: Api["Service"], request: SeqRequest): Effect.Effect<AppMessage> => {
  const send = (path: SeqPath, body: unknown) =>
    api.seqPost(path, body).pipe(
      Effect.match({
        onSuccess: (state) => AppMessage.SeqEditCompleted({ state }),
        onFailure: (e) => AppMessage.SeqEditFailed({ message: e.message }),
      }),
    )
  switch (request._tag) {
    case "NoteAdd":
      return send("/seq/note", {
        chan: request.chan,
        step: request.step,
        note: request.note,
        velocity: request.velocity,
        duration: request.duration,
      })
    case "NoteRemove":
      return send("/seq/note", {
        chan: request.chan,
        step: request.step,
        note: request.note,
        remove: true,
      })
    case "Clear":
      return send("/seq/clear", request.chan === null ? {} : { chan: request.chan })
    case "Tempo":
      return send("/seq/tempo", { bpm: request.bpm })
    case "Length":
      return send("/seq/length", { chan: request.chan, steps: request.steps })
    case "Transport":
      return send("/seq/transport", { action: request.action })
  }
}

export const executeCoreCmd = (cmd: CoreCmd): Effect.Effect<AppMessage, never, CoreServices> => {
  switch (cmd._tag) {
    case "Bootstrap":
      return Effect.gen(function*() {
        const { api, platform } = yield* coreServices
        const stateR = yield* Effect.gen(function*() {
          const state = yield* api.state
          return { value: state, error: null as string | null }
        }).pipe(
          Effect.match({
            onSuccess: (v) => v,
            onFailure: (e: ApiError) => ({ value: null as ApiState | null, error: e.message }),
          }),
        )
        const lpR = yield* Effect.gen(function*() {
          const lp = yield* api.lpState
          return { value: lp, error: null as string | null }
        }).pipe(
          Effect.match({
            onSuccess: (v) => v,
            onFailure: (e: ApiError) => ({ value: null, error: e.message }),
          }),
        )
        const seqR = yield* Effect.gen(function*() {
          const seq = yield* api.seqState
          return { value: seq, error: null as string | null }
        }).pipe(
          Effect.match({
            onSuccess: (v) => v,
            onFailure: (e: ApiError) => ({ value: null, error: e.message }),
          }),
        )
        const audioOutputs: AudioOutputsState = yield* platform.listAudioOutputs
        return AppMessage.Bootstrapped({
          state: stateR.value,
          stateError: stateR.error,
          lp: lpR.value,
          lpError: lpR.error,
          seq: seqR.value,
          seqError: seqR.error,
          audioOutputs,
        })
      })

    case "RefreshAll":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        const state = yield* fetchOrNull(api.state)
        const seq = yield* fetchOrNull(api.seqState)
        const lp = yield* fetchOrNull(api.lpState)
        return AppMessage.BackendRefreshed({ reason: cmd.reason, state, seq, lp })
      })

    case "LpAction":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* api.lpAction(cmd.action).pipe(
          Effect.match({
            onSuccess: (state) => AppMessage.LpActionCompleted({ state }),
            onFailure: (e) => AppMessage.LpActionFailed({ message: e.message }),
          }),
        )
      })

    case "FetchLp":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* api.lpState.pipe(
          Effect.match({
            onSuccess: (lp) => AppMessage.LpPolled({ lp }),
            onFailure: (e) => AppMessage.LpRefreshFailed({ message: e.message }),
          }),
        )
      })

    case "FetchRoutes":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* api.routes.pipe(
          Effect.match({
            onSuccess: (rules) => AppMessage.RoutesLoaded({ rules: [...rules] }),
            onFailure: (e) => AppMessage.RoutesLoadFailed({ message: e.message }),
          }),
        )
      })

    case "ConfigureDevice":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          const routeBody =
            cmd.mode._tag === "Deck"
              ? { dev: cmd.capture, chan: cmd.mode.chan, lo: cmd.lo, hi: cmd.hi }
              : { dev: cmd.capture, clear: true }
          const rules = yield* api.setRoutes(routeBody)
          if (cmd.mode._tag === "Deck") {
            yield* api.cmd({ cmd: "unroute", zmip: cmd.zmip, route: false })
            yield* api.cmd({ cmd: "follow", on: false, zmip: cmd.zmip })
          } else if (cmd.mode._tag === "Follow") {
            yield* api.cmd({ cmd: "unroute", zmip: cmd.zmip, route: true })
            yield* api.cmd({ cmd: "follow", on: true, zmip: cmd.zmip })
          } else {
            yield* api.cmd({ cmd: "unroute", zmip: cmd.zmip, route: true })
            yield* api.cmd({ cmd: "follow", on: false, zmip: cmd.zmip })
          }
          const state = yield* fetchOrNull(api.state)
          return AppMessage.DeviceConfigured({
            deviceName: cmd.deviceName,
            capture: cmd.capture,
            zmip: cmd.zmip,
            mode: cmd.mode,
            context: cmd.context,
            rules: [...rules],
            state,
          })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e) =>
              AppMessage.DeviceConfigureFailed({ deviceName: cmd.deviceName, message: e.message }),
          }),
        )
      })

    case "LoadEngineCatalog":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          yield* api.cmd({ cmd: "engines" })
          const catalog = yield* api.catalog("engines")
          return AppMessage.EngineCatalogLoaded({ engines: [...catalog.engines] })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) => AppMessage.EngineCatalogFailed({ message: e.message }),
          }),
        )
      })

    case "RenameDeck":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* stateAfterCmd(api, { cmd: "rename", chain_id: cmd.deckId, title: cmd.title }).pipe(
          Effect.match({
            onSuccess: (state) => AppMessage.DeckRenamed({ deckId: cmd.deckId, title: cmd.title, state }),
            onFailure: (e) =>
              AppMessage.DeckActionFailed({ operation: "rename", deckId: cmd.deckId, message: e.message }),
          }),
        )
      })

    case "DeleteDeck":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* stateAfterCmd(api, { cmd: "remove_chain", chain_id: cmd.deckId }).pipe(
          Effect.match({
            onSuccess: (state) => AppMessage.DeckDeleted({ deckId: cmd.deckId, state }),
            onFailure: (e) =>
              AppMessage.DeckActionFailed({ operation: "delete", deckId: cmd.deckId, message: e.message }),
          }),
        )
      })

    case "AddDeck":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* stateAfterCmd(api, { cmd: "add_chain", engine: cmd.engineCode }).pipe(
          Effect.match({
            onSuccess: (state) => AppMessage.DeckAdded({ engineCode: cmd.engineCode, state }),
            onFailure: (e) =>
              AppMessage.DeckActionFailed({ operation: "add", deckId: null, message: e.message }),
          }),
        )
      })

    case "SetDeckEngine":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* stateAfterCmd(api, { cmd: "set_engine", chain_id: cmd.deckId, engine: cmd.engineCode }).pipe(
          Effect.match({
            onSuccess: (state) =>
              AppMessage.DeckEngineSet({ deckId: cmd.deckId, engineCode: cmd.engineCode, state }),
            onFailure: (e) =>
              AppMessage.DeckActionFailed({ operation: "engine", deckId: cmd.deckId, message: e.message }),
          }),
        )
      })

    case "LoadSoundPresets":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* loadSoundPresetsEffect(api, cmd.deckId, cmd.synthName)
      })

    case "LoadSoundBank":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          yield* api.cmd({ cmd: "presets", chain_id: cmd.deckId, bank: cmd.bank })
          const cat = yield* api.catalog("presets")
          return AppMessage.SoundBankLoaded({
            deckId: cmd.deckId,
            synthName: cmd.synthName,
            bank: cmd.bank,
            presets: [...cat.presets],
          })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) =>
              AppMessage.SoundPresetsFailed({ deckId: cmd.deckId, synthName: cmd.synthName, message: e.message }),
          }),
        )
      })

    case "PresetStep":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* stateAfterCmd(api, { cmd: "preset_step", chain_id: cmd.deckId, step: cmd.step }).pipe(
          Effect.match({
            onSuccess: (state) => AppMessage.PresetStepped({ state }),
            onFailure: (e) =>
              AppMessage.SoundPresetActionFailed({
                deckId: cmd.deckId,
                synthName: cmd.synthName,
                message: e.message,
              }),
          }),
        )
      })

    case "ChooseSoundPreset":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* stateAfterCmd(api, {
          cmd: "set_preset",
          chain_id: cmd.deckId,
          bank: cmd.bank,
          index: cmd.index,
        }).pipe(
          Effect.match({
            onSuccess: (state) => AppMessage.SoundPresetChosen({ state }),
            onFailure: (e) =>
              AppMessage.SoundPresetActionFailed({
                deckId: cmd.deckId,
                synthName: cmd.synthName,
                message: e.message,
              }),
          }),
        )
      })

    case "ChooseSoundEngine":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* stateAfterCmd(api, {
          cmd: "set_engine",
          chain_id: cmd.deckId,
          engine: cmd.engineCode,
        }).pipe(
          Effect.match({
            onSuccess: (state) =>
              AppMessage.SoundEngineChosen({ deckId: cmd.deckId, engineCode: cmd.engineCode, state }),
            onFailure: (e) => AppMessage.SoundEngineActionFailed({ message: e.message }),
          }),
        )
      })

    case "LoadOverlayPresetBanks":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          yield* api.cmd({ cmd: "banks", chain_id: cmd.deckId })
          const bcat = yield* api.catalog("banks")
          const banks = bcat.banks
          const bank = banks[0]?.index ?? 0
          let presets: ReadonlyArray<PresetInfo> = []
          if (banks.length > 0) {
            yield* api.cmd({ cmd: "presets", chain_id: cmd.deckId, bank })
            presets = (yield* api.catalog("presets")).presets
          }
          return AppMessage.OverlayPresetBanksLoaded({
            deckId: cmd.deckId,
            banks: [...banks],
            bank,
            presets: [...presets],
          })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) =>
              AppMessage.OverlayPresetsFailed({ deckId: cmd.deckId, message: e.message }),
          }),
        )
      })

    case "LoadOverlayPresetBank":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          yield* api.cmd({ cmd: "presets", chain_id: cmd.deckId, bank: cmd.bank })
          const cat = yield* api.catalog("presets")
          return AppMessage.OverlayPresetBankLoaded({
            deckId: cmd.deckId,
            bank: cmd.bank,
            presets: [...cat.presets],
          })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) =>
              AppMessage.OverlayPresetsFailed({ deckId: cmd.deckId, message: e.message }),
          }),
        )
      })

    case "ChooseOverlayPreset":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* stateAfterCmd(api, {
          cmd: "set_preset",
          chain_id: cmd.deckId,
          bank: cmd.bank,
          index: cmd.index,
        }).pipe(
          Effect.match({
            onSuccess: (state) => AppMessage.OverlayPresetChosen({ state }),
            onFailure: (e) =>
              AppMessage.OverlayPresetsFailed({ deckId: cmd.deckId, message: e.message }),
          }),
        )
      })

    case "AddFx":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          yield* api.cmd({ cmd: "add_fx", chain_id: cmd.deckId, engine: cmd.engineCode })
          const state = (yield* api.state).zynthian
          return AppMessage.FxAdded({
            deckId: cmd.deckId,
            engineName: cmd.engineName,
            before: cmd.before,
            state,
          })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) =>
              AppMessage.FxActionFailed({ operation: "add", deckId: cmd.deckId, message: e.message }),
          }),
        )
      })

    case "RemoveFx":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          yield* api.cmd({ cmd: "remove_fx", chain_id: cmd.deckId, proc_id: cmd.procId })
          const state = (yield* api.state).zynthian
          return AppMessage.FxRemoved({ deckId: cmd.deckId, before: cmd.before, state })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) =>
              AppMessage.FxActionFailed({ operation: "remove", deckId: cmd.deckId, message: e.message }),
          }),
        )
      })

    case "SeqEdit":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* seqEditEffect(api, cmd.request)
      })

    case "FetchSnapshots":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* api.snapList.pipe(
          Effect.match({
            onSuccess: (view) => AppMessage.SnapshotsFetched({ view }),
            onFailure: (e) => AppMessage.SnapshotsFetchFailed({ message: e.message }),
          }),
        )
      })

    case "SaveSnapshot":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          const r = yield* api.snapPost("/snapshots/save", { name: cmd.name, overwrite: cmd.overwrite })
          const view = yield* snapViewOf(api, r.view)
          return AppMessage.SnapshotSaved({ view, saved: r.saved ?? cmd.name })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) => AppMessage.SnapshotActionFailed({ message: e.message }),
          }),
        )
      })

    case "LoadSnapshot":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          const r = yield* api.snapPost("/snapshots/load", { name: cmd.name })
          const view = yield* snapViewOf(api, r.view)
          return AppMessage.SnapshotLoaded({ view, loaded: r.loaded ?? cmd.name })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) => AppMessage.SnapshotActionFailed({ message: e.message }),
          }),
        )
      })

    case "SaveZs3":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        const body = cmd.title !== null && cmd.title !== "" ? { title: cmd.title } : {}
        return yield* Effect.gen(function*() {
          const r = yield* api.snapPost("/zs3/save", body)
          const view = yield* snapViewOf(api, r.view)
          return AppMessage.Zs3Saved({ view, savedZs3: r.savedZs3 ?? "", title: r.title ?? null })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) => AppMessage.SnapshotActionFailed({ message: e.message }),
          }),
        )
      })

    case "LoadZs3":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        return yield* Effect.gen(function*() {
          const r = yield* api.snapPost("/zs3/load", { id: cmd.id })
          const view = yield* snapViewOf(api, r.view)
          return AppMessage.Zs3Loaded({ view, loadedZs3: r.loadedZs3 ?? null, requestedId: cmd.id })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) => AppMessage.SnapshotActionFailed({ message: e.message }),
          }),
        )
      })

    case "StepZs3":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        const path: SnapPath = cmd.forward ? "/zs3/next" : "/zs3/prev"
        return yield* Effect.gen(function*() {
          const r = yield* api.snapPost(path, {})
          const view = yield* snapViewOf(api, r.view)
          return AppMessage.Zs3Stepped({
            view,
            changed: r.changed !== false,
            loadedZs3: r.loadedZs3 ?? null,
            message: r.message ?? null,
            forward: cmd.forward,
          })
        }).pipe(
          Effect.match({
            onSuccess: (m) => m,
            onFailure: (e: ApiError) => AppMessage.SnapshotActionFailed({ message: e.message }),
          }),
        )
      })

    case "ToggleFullscreen":
      return Effect.gen(function*() {
        const { platform } = yield* coreServices
        return yield* platform.toggleFullscreen.pipe(
          Effect.match({
            onSuccess: (active) => AppMessage.FullscreenChanged({ active }),
            onFailure: (e) => AppMessage.FullscreenFailed({ message: e.message }),
          }),
        )
      })

    case "LoadAudioOutputs":
      return Effect.gen(function*() {
        const { platform } = yield* coreServices
        const outputs = yield* platform.listAudioOutputs
        return AppMessage.AudioOutputsLoaded({ outputs })
      })

    default:
      return Effect.succeed(
        message({ _tag: "StatePollFailed", message: `internal: ${cmd._tag} is not a message command` }),
      )
  }
}

const ignoreFailures = <A, E>(label: string, effect: Effect.Effect<A, E>): Effect.Effect<void> =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause(() => Effect.sync(() => console.warn(`background ${label} failed`))),
  )

export const executeCoreCmdSilent = (cmd: CoreCmd): Effect.Effect<void, never, CoreServices> => {
  switch (cmd._tag) {
    case "SavePref":
      return Effect.gen(function*() {
        const { platform } = yield* coreServices
        yield* platform.persist(cmd.key, cmd.value)
      })
    case "HistoryPush":
      return Effect.gen(function*() {
        const { platform } = yield* coreServices
        yield* platform.pushHistory({
          hash: cmd.hash,
          sameUrl: cmd.sameUrl,
          historySheet: cmd.historySheet,
          from: cmd.from,
        })
      })
    case "HistoryReplace":
      return Effect.gen(function*() {
        const { platform } = yield* coreServices
        yield* platform.replaceHistory({
          hash: cmd.hash,
          sameUrl: cmd.sameUrl,
          historySheet: cmd.historySheet,
          from: cmd.from,
        })
      })
    case "HistoryBack":
      return Effect.gen(function*() {
        const { platform } = yield* coreServices
        yield* platform.back
      })
    case "ControlFocus":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        yield* ignoreFailures("focus", api.cmd({ cmd: "focus", chain_id: cmd.deckId }))
      })
    case "ControlFollow":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        const body: Record<string, unknown> = { cmd: "follow", on: cmd.on }
        if (cmd.zmip !== null) body.zmip = cmd.zmip
        yield* ignoreFailures("follow", api.cmd(body))
      })
    case "ControlUnroute":
      return Effect.gen(function*() {
        const { api } = yield* coreServices
        yield* ignoreFailures("unroute", api.cmd({ cmd: "unroute", zmip: cmd.zmip, route: cmd.route }))
      })
    case "MidiSynth":
      return Effect.gen(function*() {
        const { midi } = yield* coreServices
        yield* midi.synth(cmd.bytes)
      })
    case "MidiPanic":
      return Effect.gen(function*() {
        const { midi } = yield* coreServices
        yield* midi.panic
      })
    case "MonitorStart":
      return Effect.gen(function*() {
        const { monitor } = yield* coreServices
        yield* monitor.start({ mode: cmd.mode, sinkId: cmd.sinkId })
      })
    case "MonitorStop":
      return Effect.gen(function*() {
        const { monitor } = yield* coreServices
        yield* monitor.stop
      })
    case "MonitorSetMode":
      return Effect.gen(function*() {
        const { monitor } = yield* coreServices
        yield* monitor.setMode(cmd.mode)
      })
    case "MonitorSetSink":
      return Effect.gen(function*() {
        const { monitor } = yield* coreServices
        yield* monitor.setSink(cmd.sinkId)
      })
    default:
      return Effect.void
  }
}

export const executeCoreCmdSwitch = (cmd: CoreCmd): Effect.Effect<void, never, CoreServices> => {
  if (cmd._tag === "SetParam") {
    return Effect.gen(function*() {
      const { api } = yield* coreServices
      yield* Effect.sleep("50 millis")
      yield* ignoreFailures(
        "set_param",
        api.cmd({
          cmd: "set_param",
          chain_id: cmd.chainId,
          proc_id: cmd.procId,
          symbol: cmd.symbol,
          value: cmd.value,
        }),
      )
    })
  }
  if (cmd._tag === "MixerSet") {
    return Effect.gen(function*() {
      const { api } = yield* coreServices
      if (cmd.field._tag === "Level" || cmd.field._tag === "Balance") {
        yield* Effect.sleep("60 millis")
      }
      const field = cmd.field
      const body: Record<string, unknown> = { cmd: "mixer", chain_id: cmd.chainId }
      switch (field._tag) {
        case "Level":
          body.level = field.value
          break
        case "Balance":
          body.balance = field.value
          break
        case "Mute":
          body.mute = field.value
          break
        case "Solo":
          body.solo = field.value
          break
      }
      yield* ignoreFailures("mixer", api.cmd(body))
    })
  }
  return Effect.void
}
