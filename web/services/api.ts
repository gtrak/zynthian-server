// Effect service wrapping the Rust server's JSON API. All HTTP and validation
// goes through here; Commands and Subscriptions call typed methods, never fetch.

import { Context, Effect, Layer, Predicate, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import type { LpActionPayload, MpkActionPayload } from "../domain/commands.js"
import type {
  ApiState,
  Catalog,
  BackupRestoreResult,
  EngineInfo,
  FavoritesView,
  HealthReport,
  LpState,
  MpkState,
  RouteRule,
  RouteZone,
  SeqArrangementView,
  SeqPlayhead,
  SeqRecordStatus,
  SeqScenesView,
  SeqState,
  SeqTiming,
  SetlistView,
  SnapshotView,
  ZynthianState,
  BankInfo,
  PresetInfo,
} from "../domain/model.js"
import {
  RawApiState,
  RawBackupRestoreReply,
  RawCatalog,
  RawCmdReply,
  RawFavoritesReply,
  RawHealth,
  RawLpState,
  RawMpkState,
  RawRoutes,
  RawSeqArrangementReply,
  RawSeqHistoryReply,
  RawSeqRecordReply,
  RawSeqPlayhead,
  RawSeqSceneMutationReply,
  RawSeqSceneStopReply,
  RawSeqScenesReply,
  RawSeqState,
  RawSeqTiming,
  RawSetlistReply,
  RawSnapReply,
  normalizeApiState,
  normalizeBackupRestoreReply,
  normalizeCatalog,
  normalizeFavoritesReply,
  normalizeHealth,
  normalizeLpState,
  normalizeMpkState,
  normalizeRoutes,
  normalizeSeqArrangementReply,
  normalizeSeqHistoryReply,
  normalizeSeqRecordReply,
  normalizeSeqPlayhead,
  normalizeSeqSceneMutationReply,
  normalizeSeqSceneStopReply,
  normalizeSeqScenesReply,
  normalizeSeqState,
  normalizeSeqTimingReply,
  normalizeSetlistReply,
  normalizeZynthian,
  normalizeSnapReply,
  type NormalizedSeqRecordReply,
  type NormalizedSeqSceneMutationReply,
  type NormalizedSnapReply,
  type NormalizedSetlistReply,
} from "../core/normalize.js"

export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  message: Schema.String,
  status: Schema.NullOr(Schema.Number),
}) {}


export type SeqPath =
  | "/seq/note"
  | "/seq/notes"
  | "/seq/clear"
  | "/seq/tempo"
  | "/seq/length"
  | "/seq/transport"
export type SeqScenePath =
  | "/seq/scene/add"
  | "/seq/scene/duplicate"
  | "/seq/scene/remove"
  | "/seq/scene/rename"
export type SeqArrangementPath =
  | "/seq/arrangement"
  | "/seq/arrangement/play"
  | "/seq/arrangement/stop"
export type SnapPath =
  | "/snapshots"
  | "/snapshots/save"
  | "/snapshots/load"
  | "/zs3/save"
  | "/zs3/load"
  | "/zs3/next"
  | "/zs3/prev"

export type SetlistPath =
  | "/setlist/add"
  | "/setlist/remove"
  | "/setlist/move"
  | "/setlist/load"
  | "/setlist/next"
  | "/setlist/prev"

export interface SetRouteBody {
  readonly dev: number
  readonly lo?: number
  readonly hi?: number
  readonly chan?: number
  readonly clear?: boolean
  readonly zones?: ReadonlyArray<RouteZone>
}

export interface FavoriteInput {
  readonly engine: string
  readonly bank: string
  readonly preset: string
  readonly name?: string
}

export interface FavoriteToggleResult extends FavoritesView {
  readonly favorite: boolean
}

const errorMessageOf = (body: unknown, status: number): string => {
  if (Predicate.isObject(body) && "error" in body) {
    const e = body.error
    if (Predicate.isString(e) && e !== "") return e
  }
  return `HTTP ${status}`
}

const mpkActionToJson = (action: MpkActionPayload): Record<string, unknown> => {
  switch (action._tag) {
    case "Set": {
      const out: Record<string, unknown> = { action: "set" }
      if (action.keysChan !== undefined) out.keysChan = action.keysChan
      if (action.padsChan !== undefined) out.padsChan = action.padsChan
      if (action.knobActions !== undefined) out.knobActions = action.knobActions
      return out
    }
    case "Preset":
      return { action: "preset", step: action.step }
    case "Focus":
      return { action: "focus", step: action.step }
    case "Cc":
      return { action: "cc", cc: action.cc, value: action.value }
  }
}

const actionToJson = (action: LpActionPayload): Record<string, unknown> => {
  switch (action._tag) {
    case "Top":
      return { action: "top", t: action.t }
    case "Right":
      return { action: "right", q: action.q }
    case "Pad":
      return { action: "pad", i: action.i, on: action.on, vel: action.vel }
    case "Set": {
      const out: Record<string, unknown> = { action: "set" }
      if (action.padMode !== null) out.padMode = action.padMode
      if (action.mixFn !== null) out.mixFn = action.mixFn
      if (action.armedChan !== null) out.armedChan = action.armedChan
      if (action.armedDeck !== null) out.armedDeck = action.armedDeck
      if (action.root !== null) out.root = action.root
      if (action.scale !== null) out.scale = action.scale
      if (action.octave !== null) out.octave = action.octave
      if (action.padPage !== null) out.padPage = action.padPage
      if (action.rollBase !== null) out.rollBase = action.rollBase
      if (action.setlistPage !== null) out.setlistPage = action.setlistPage
      return out
    }
  }
}

export class Api extends Context.Service<
  Api,
  {
    readonly state: Effect.Effect<ApiState, ApiError>
    readonly cmd: (body: Readonly<Record<string, unknown>>) => Effect.Effect<ZynthianState | null, ApiError>
    readonly catalog: (kind: "engines" | "banks" | "presets") => Effect.Effect<Catalog, ApiError>
    readonly lpState: Effect.Effect<LpState, ApiError>
    readonly lpAction: (action: LpActionPayload) => Effect.Effect<LpState, ApiError>
    readonly mpkState: Effect.Effect<MpkState, ApiError>
    readonly mpkAction: (action: MpkActionPayload) => Effect.Effect<MpkState, ApiError>
    readonly seqState: Effect.Effect<SeqState, ApiError>
    readonly seqPlayhead: Effect.Effect<SeqPlayhead, ApiError>
    readonly seqPost: (path: SeqPath, body: unknown) => Effect.Effect<SeqState, ApiError>
    readonly seqSceneState: (index: number) => Effect.Effect<SeqState, ApiError>
    readonly seqPlayheadAt: (phrase: number) => Effect.Effect<SeqPlayhead, ApiError>
    readonly seqScenes: Effect.Effect<SeqScenesView, ApiError>
    readonly seqScenePost: (
      path: SeqScenePath,
      body: unknown,
    ) => Effect.Effect<NormalizedSeqSceneMutationReply, ApiError>
    readonly seqScenePlay: (index: number) => Effect.Effect<SeqState, ApiError>
    readonly seqSceneStop: Effect.Effect<SeqState, ApiError>
    readonly seqHistory: (
      kind: "undo" | "redo",
      body: { readonly phrase: number; readonly chan: number },
    ) => Effect.Effect<{ readonly changed: boolean; readonly view: SeqState }, ApiError>
    readonly seqTiming: Effect.Effect<SeqTiming, ApiError>
    readonly seqSetTiming: (body: Readonly<Record<string, number>>) => Effect.Effect<SeqTiming, ApiError>
    readonly seqRecord: Effect.Effect<SeqRecordStatus, ApiError>
    readonly seqRecordPost: (
      body: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<NormalizedSeqRecordReply, ApiError>
    readonly seqArrangement: Effect.Effect<SeqArrangementView, ApiError>
    readonly seqArrangementPost: (
      path: SeqArrangementPath,
      body: unknown,
    ) => Effect.Effect<SeqArrangementView, ApiError>
    readonly routes: Effect.Effect<ReadonlyArray<RouteRule>, ApiError>
    readonly setRoutes: (body: SetRouteBody) => Effect.Effect<ReadonlyArray<RouteRule>, ApiError>
    readonly favorites: Effect.Effect<FavoritesView, ApiError>
    readonly toggleFavorite: (input: FavoriteInput) => Effect.Effect<FavoriteToggleResult, ApiError>
    readonly recordRecent: (input: FavoriteInput) => Effect.Effect<FavoritesView, ApiError>
    readonly health: Effect.Effect<HealthReport, ApiError>
    readonly restoreBackup: (backup: unknown) => Effect.Effect<BackupRestoreResult, ApiError>
    readonly panic: Effect.Effect<void, ApiError>
    readonly snapList: Effect.Effect<SnapshotView, ApiError>
    readonly snapPost: (path: SnapPath, body: unknown) => Effect.Effect<NormalizedSnapReply, ApiError>
    readonly setlist: Effect.Effect<SetlistView, ApiError>
    readonly setlistPost: (path: SetlistPath, body: unknown) => Effect.Effect<NormalizedSetlistReply, ApiError>
  }
>()("zynthian/Api") {
  static readonly layer = Layer.effect(
    Api,
    Effect.gen(function*() {
      const root = yield* HttpClient.HttpClient
      const client = root.pipe(HttpClient.mapRequestInput(HttpClientRequest.prependUrl("/api")))

      const decode = <A, I>(schema: Schema.Codec<A, I>, value: unknown): Effect.Effect<A, ApiError> =>
        Schema.decodeUnknownEffect(schema)(value).pipe(
          Effect.mapError(
            (e) => new ApiError({ message: `invalid server response: ${e.message}`, status: null }),
          ),
        )

      const requestRaw = (
        path: string,
        method: "GET" | "POST",
        body?: unknown,
        params?: ReadonlyArray<readonly [string, string]>,
      ): Effect.Effect<unknown, ApiError> =>
        Effect.gen(function*() {
          let req =
            method === "GET"
              ? HttpClientRequest.get(path)
              : HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body ?? {}))
          if (params !== undefined) {
            for (const [key, value] of params) {
              req = HttpClientRequest.appendUrlParam(req, key, value)
            }
          }
          const response = yield* client.execute(req).pipe(
            Effect.mapError((cause) => new ApiError({ message: cause.message, status: null })),
          )
          // Auth enabled and the session expired: the server refuses the call,
          // so send the browser back to `/` (which serves the login page).
          if (response.status === 401 && typeof window !== "undefined") {
            window.location.assign("/")
          }
          const json = yield* response.json.pipe(
            Effect.catch(() => Effect.succeed(null)),
          )
          if (response.status < 200 || response.status >= 300) {
            return yield* new ApiError({
              message: errorMessageOf(json, response.status),
              status: response.status,
            })
          }
          return json
        })

      const jsonOrDie = (
        path: string,
        method: "GET" | "POST",
        body?: unknown,
        params?: ReadonlyArray<readonly [string, string]>,
      ) => requestRaw(path, method, body, params)

      const state: Effect.Effect<ApiState, ApiError> = Effect.gen(function*() {
        const raw = yield* decode(RawApiState, yield* jsonOrDie("/state", "GET"))
        return normalizeApiState(raw)
      })

      const cmd = Effect.fnUntraced(function*(body: Readonly<Record<string, unknown>>) {
        const raw = yield* decode(RawCmdReply, yield* jsonOrDie("/cmd", "POST", body))
        return raw.zynthian === undefined || raw.zynthian === null
          ? null
          : normalizeZynthian(raw.zynthian)
      })

      const catalog = Effect.fnUntraced(function*(kind: "engines" | "banks" | "presets") {
        const json = yield* jsonOrDie(`/catalog/${kind}`, "GET")
        // The box answers `null` for banks/presets before a chain has been
        // selected (no catalogue file yet); treat it as an empty catalogue.
        if (json === null || json === undefined) return { engines: [], banks: [], presets: [] }
        const raw = yield* decode(RawCatalog, json)
        return normalizeCatalog(raw)
      })

      const lpRaw = Effect.fnUntraced(function*(req: Effect.Effect<unknown, ApiError>) {
        const raw = yield* decode(RawLpState, yield* req)
        if (!raw.ok) return yield* new ApiError({ message: "Launchpad mirror unavailable", status: null })
        return normalizeLpState(raw)
      })

      const mpkRaw = Effect.fnUntraced(function*(req: Effect.Effect<unknown, ApiError>) {
        const raw = yield* decode(RawMpkState, yield* req)
        if (raw.ok === false) {
          return yield* new ApiError({ message: "MPK state unavailable", status: null })
        }
        return normalizeMpkState(raw)
      })

      const seqRaw = Effect.fnUntraced(function*(req: Effect.Effect<unknown, ApiError>) {
        const raw = yield* decode(RawSeqState, yield* req)
        if (raw.ok === false) {
          return yield* new ApiError({ message: raw.error ?? "sequencer unavailable", status: null })
        }
        return normalizeSeqState(raw)
      })

      const playheadRaw = Effect.fnUntraced(function*(req: Effect.Effect<unknown, ApiError>) {
        const raw = yield* decode(RawSeqPlayhead, yield* req)
        if (raw.ok === false) {
          return yield* new ApiError({ message: raw.error ?? "sequencer unavailable", status: null })
        }
        return normalizeSeqPlayhead(raw)
      })

      const seqSceneState = Effect.fnUntraced(function*(index: number) {
        return yield* seqRaw(jsonOrDie(`/seq/scene/${index}`, "GET"))
      })

      const seqPlayheadAt = Effect.fnUntraced(function*(phrase: number) {
        const params = phrase > 0 ? ([['phrase', String(phrase)]] as const) : undefined
        return yield* playheadRaw(jsonOrDie("/seq/playhead", "GET", undefined, params))
      })

      const seqScenes: Effect.Effect<SeqScenesView, ApiError> = Effect.gen(function*() {
        const raw = normalizeSeqScenesReply(
          yield* decode(RawSeqScenesReply, yield* jsonOrDie("/seq/scenes", "GET")),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "scenes unavailable", status: null })
        }
        return { scenes: raw.scenes, active: raw.active }
      })

      const seqScenePost = Effect.fnUntraced(function*(path: SeqScenePath, body: unknown) {
        const raw = normalizeSeqSceneMutationReply(
          yield* decode(RawSeqSceneMutationReply, yield* jsonOrDie(path, "POST", body)),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "scene request failed", status: null })
        }
        return raw
      })

      const seqScenePlay = Effect.fnUntraced(function*(index: number) {
        return yield* seqRaw(jsonOrDie("/seq/scene/play", "POST", { index }))
      })

      const seqSceneStop: Effect.Effect<SeqState, ApiError> = Effect.gen(function*() {
        const raw = normalizeSeqSceneStopReply(
          yield* decode(RawSeqSceneStopReply, yield* jsonOrDie("/seq/scene/stop", "POST", {})),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "scene stop failed", status: null })
        }
        if (raw.view === null) {
          return yield* new ApiError({ message: "invalid scene stop response", status: null })
        }
        return raw.view
      })

      const seqHistory = Effect.fnUntraced(function*(
        kind: "undo" | "redo",
        body: { readonly phrase: number; readonly chan: number },
      ) {
        const path = kind === "undo" ? "/seq/undo" : "/seq/redo"
        const raw = normalizeSeqHistoryReply(
          yield* decode(RawSeqHistoryReply, yield* jsonOrDie(path, "POST", body)),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? `${kind} failed`, status: null })
        }
        const view = raw.view
        if (view === null) {
          return yield* new ApiError({ message: `invalid ${kind} response`, status: null })
        }
        return { changed: raw.changed, view }
      })

      const decodeTiming = (value: unknown): Effect.Effect<SeqTiming, ApiError> =>
        decode(RawSeqTiming, value).pipe(
          Effect.flatMap((raw) => {
            const normalized = normalizeSeqTimingReply(raw)
            return normalized.ok
              ? Effect.succeed(normalized.timing)
              : Effect.fail(
                  new ApiError({ message: normalized.error ?? "timing unavailable", status: null }),
                )
          }),
        )

      const seqTiming: Effect.Effect<SeqTiming, ApiError> = Effect.gen(function*() {
        return yield* decodeTiming(yield* jsonOrDie("/seq/timing", "GET"))
      })

      const seqSetTiming = Effect.fnUntraced(function*(body: Readonly<Record<string, number>>) {
        return yield* decodeTiming(yield* jsonOrDie("/seq/timing", "POST", body))
      })

      const seqRecord: Effect.Effect<SeqRecordStatus, ApiError> = Effect.gen(function*() {
        const raw = normalizeSeqRecordReply(
          yield* decode(RawSeqRecordReply, yield* jsonOrDie("/seq/record", "GET")),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "recorder unavailable", status: null })
        }
        return raw.status
      })

      const seqRecordPost = Effect.fnUntraced(function*(body: Readonly<Record<string, unknown>>) {
        const raw = normalizeSeqRecordReply(
          yield* decode(RawSeqRecordReply, yield* jsonOrDie("/seq/record", "POST", body)),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "record action failed", status: null })
        }
        return raw
      })

      const seqArrangement: Effect.Effect<SeqArrangementView, ApiError> = Effect.gen(function*() {
        const raw = normalizeSeqArrangementReply(
          yield* decode(RawSeqArrangementReply, yield* jsonOrDie("/seq/arrangement", "GET")),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "arrangement unavailable", status: null })
        }
        if (raw.view === null) {
          return yield* new ApiError({ message: "invalid arrangement response", status: null })
        }
        return raw.view
      })

      const seqArrangementPost = Effect.fnUntraced(function*(
        path: SeqArrangementPath,
        body: unknown,
      ) {
        const raw = normalizeSeqArrangementReply(
          yield* decode(RawSeqArrangementReply, yield* jsonOrDie(path, "POST", body)),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "arrangement request failed", status: null })
        }
        if (raw.view === null) {
          return yield* new ApiError({ message: "invalid arrangement response", status: null })
        }
        return raw.view
      })

      const routes: Effect.Effect<ReadonlyArray<RouteRule>, ApiError> = Effect.gen(function*() {
        const raw = yield* decode(RawRoutes, yield* jsonOrDie("/routes", "GET"))
        return normalizeRoutes(raw)
      })

      const setRoutes = Effect.fnUntraced(function*(body: SetRouteBody) {
        const raw = yield* decode(RawRoutes, yield* jsonOrDie("/routes", "POST", body))
        return normalizeRoutes(raw)
      })

      const favoriteBody = (input: FavoriteInput): Record<string, unknown> => ({
        engine: input.engine,
        bank: input.bank,
        preset: input.preset,
        ...(input.name === undefined ? {} : { name: input.name }),
      })

      const favorites: Effect.Effect<FavoritesView, ApiError> = Effect.gen(function*() {
        const raw = normalizeFavoritesReply(
          yield* decode(RawFavoritesReply, yield* jsonOrDie("/favorites", "GET")),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "favorites unavailable", status: null })
        }
        return { favorites: [...raw.favorites], recents: [...raw.recents] }
      })

      const toggleFavorite = Effect.fnUntraced(function*(input: FavoriteInput) {
        const raw = normalizeFavoritesReply(
          yield* decode(
            RawFavoritesReply,
            yield* jsonOrDie("/favorites/toggle", "POST", favoriteBody(input)),
          ),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "could not update favorite", status: null })
        }
        return {
          favorites: [...raw.favorites],
          recents: [...raw.recents],
          favorite: raw.favorite === true,
        }
      })

      const recordRecent = Effect.fnUntraced(function*(input: FavoriteInput) {
        const raw = normalizeFavoritesReply(
          yield* decode(
            RawFavoritesReply,
            yield* jsonOrDie("/favorites/recent", "POST", favoriteBody(input)),
          ),
        )
        if (!raw.ok) {
          return yield* new ApiError({ message: raw.error ?? "could not record recent", status: null })
        }
        return { favorites: [...raw.favorites], recents: [...raw.recents] }
      })

      const health: Effect.Effect<HealthReport, ApiError> = Effect.gen(function*() {
        const raw = yield* decode(RawHealth, yield* jsonOrDie("/health", "GET"))
        return normalizeHealth(raw)
      })

      const panic: Effect.Effect<void, ApiError> = jsonOrDie("/panic", "POST", {}).pipe(Effect.asVoid)

      const restoreBackup = Effect.fnUntraced(function*(backup: unknown) {
        const raw = normalizeBackupRestoreReply(
          yield* decode(RawBackupRestoreReply, yield* jsonOrDie("/restore", "POST", { confirm: true, backup })),
        )
        if (!raw.ok) return yield* new ApiError({ message: raw.error ?? "restore failed", status: null })
        return { restored: raw.restored, restartRequired: raw.restartRequired }
      })

      const snapDecode = (value: unknown): Effect.Effect<NormalizedSnapReply, ApiError> =>
        decode(RawSnapReply, value).pipe(Effect.map(normalizeSnapReply))

      const snapList: Effect.Effect<SnapshotView, ApiError> = Effect.gen(function*() {
        const raw = yield* snapDecode(yield* jsonOrDie("/snapshots", "GET"))
        if (!raw.ok) return yield* new ApiError({ message: raw.error ?? "snapshots unavailable", status: null })
        if (raw.view === null) return yield* new ApiError({ message: "invalid snapshot list", status: null })
        return raw.view
      })

      const snapPost = Effect.fnUntraced(function*(path: SnapPath, body: unknown) {
        const raw = yield* snapDecode(yield* jsonOrDie(path, "POST", body))
        if (!raw.ok) return yield* new ApiError({ message: raw.error ?? "snapshot request failed", status: null })
        return raw
      })

      const setlistDecode = (value: unknown): Effect.Effect<NormalizedSetlistReply, ApiError> =>
        decode(RawSetlistReply, value).pipe(Effect.map(normalizeSetlistReply))

      const setlist: Effect.Effect<SetlistView, ApiError> = Effect.gen(function*() {
        const raw = yield* setlistDecode(yield* jsonOrDie("/setlist", "GET"))
        if (!raw.ok) return yield* new ApiError({ message: raw.error ?? "setlist unavailable", status: null })
        return raw.view
      })

      const setlistPost = Effect.fnUntraced(function*(path: SetlistPath, body: unknown) {
        const raw = yield* setlistDecode(yield* jsonOrDie(path, "POST", body))
        if (!raw.ok) return yield* new ApiError({ message: raw.error ?? "setlist request failed", status: null })
        return raw
      })

      return Api.of({
        state,
        cmd,
        catalog,
        lpState: lpRaw(jsonOrDie("/lp/state", "GET")),
        lpAction: Effect.fnUntraced(function*(action: LpActionPayload) {
          return yield* lpRaw(jsonOrDie("/lp/action", "POST", actionToJson(action)))
        }),
        mpkState: mpkRaw(jsonOrDie("/mpk/state", "GET")),
        mpkAction: Effect.fnUntraced(function*(action: MpkActionPayload) {
          return yield* mpkRaw(jsonOrDie("/mpk/action", "POST", mpkActionToJson(action)))
        }),
        seqState: seqRaw(jsonOrDie("/seq/state", "GET")),
        seqPlayhead: playheadRaw(jsonOrDie("/seq/playhead", "GET")),
        seqPost: Effect.fnUntraced(function*(path: SeqPath, body: unknown) {
          return yield* seqRaw(jsonOrDie(path, "POST", body))
        }),
        seqSceneState,
        seqPlayheadAt,
        seqScenes,
        seqScenePost,
        seqScenePlay,
        seqSceneStop,
        seqHistory,
        seqTiming,
        seqSetTiming,
        seqRecord,
        seqRecordPost,
        seqArrangement,
        seqArrangementPost,
        routes,
        setRoutes,
        favorites,
        toggleFavorite,
        recordRecent,
        health,
        restoreBackup,
        panic,
        snapList,
        snapPost,
        setlist,
        setlistPost,
      })
    }),
  )
}

export type CatalogData = {
  readonly engines: ReadonlyArray<EngineInfo>
  readonly banks: ReadonlyArray<BankInfo>
  readonly presets: ReadonlyArray<PresetInfo>
}
