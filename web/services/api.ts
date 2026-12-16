// Effect service wrapping the Rust server's JSON API. All HTTP and validation
// goes through here; Commands and Subscriptions call typed methods, never fetch.

import { Context, Effect, Layer, Predicate, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import type { LpActionPayload } from "../domain/commands.js"
import type {
  ApiState,
  Catalog,
  EngineInfo,
  LpState,
  RouteRule,
  SeqPlayhead,
  SeqState,
  SnapshotView,
  ZynthianState,
  BankInfo,
  PresetInfo,
} from "../domain/model.js"
import {
  RawApiState,
  RawCatalog,
  RawCmdReply,
  RawLpState,
  RawRoutes,
  RawSeqPlayhead,
  RawSeqState,
  RawSnapReply,
  normalizeApiState,
  normalizeCatalog,
  normalizeLpState,
  normalizeRoutes,
  normalizeSeqPlayhead,
  normalizeSeqState,
  normalizeZynthian,
  normalizeSnapReply,
  type NormalizedSnapReply,
} from "../core/normalize.js"

export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  message: Schema.String,
  status: Schema.NullOr(Schema.Number),
}) {}


export type SeqPath = "/seq/note" | "/seq/clear" | "/seq/tempo" | "/seq/length" | "/seq/transport"
export type SnapPath =
  | "/snapshots"
  | "/snapshots/save"
  | "/snapshots/load"
  | "/zs3/save"
  | "/zs3/load"
  | "/zs3/next"
  | "/zs3/prev"

export interface SetRouteBody {
  readonly dev: number
  readonly lo?: number
  readonly hi?: number
  readonly chan?: number
  readonly clear?: boolean
}

const errorMessageOf = (body: unknown, status: number): string => {
  if (Predicate.isObject(body) && "error" in body) {
    const e = body.error
    if (Predicate.isString(e) && e !== "") return e
  }
  return `HTTP ${status}`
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
    readonly seqState: Effect.Effect<SeqState, ApiError>
    readonly seqPlayhead: Effect.Effect<SeqPlayhead, ApiError>
    readonly seqPost: (path: SeqPath, body: unknown) => Effect.Effect<SeqState, ApiError>
    readonly routes: Effect.Effect<ReadonlyArray<RouteRule>, ApiError>
    readonly setRoutes: (body: SetRouteBody) => Effect.Effect<ReadonlyArray<RouteRule>, ApiError>
    readonly snapList: Effect.Effect<SnapshotView, ApiError>
    readonly snapPost: (path: SnapPath, body: unknown) => Effect.Effect<NormalizedSnapReply, ApiError>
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
      ): Effect.Effect<unknown, ApiError> =>
        Effect.gen(function*() {
          const req =
            method === "GET"
              ? HttpClientRequest.get(path)
              : HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body ?? {}))
          const response = yield* client.execute(req).pipe(
            Effect.mapError((cause) => new ApiError({ message: cause.message, status: null })),
          )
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

      const jsonOrDie = (path: string, method: "GET" | "POST", body?: unknown) =>
        requestRaw(path, method, body)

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

      const routes: Effect.Effect<ReadonlyArray<RouteRule>, ApiError> = Effect.gen(function*() {
        const raw = yield* decode(RawRoutes, yield* jsonOrDie("/routes", "GET"))
        return normalizeRoutes(raw)
      })

      const setRoutes = Effect.fnUntraced(function*(body: SetRouteBody) {
        const raw = yield* decode(RawRoutes, yield* jsonOrDie("/routes", "POST", body))
        return normalizeRoutes(raw)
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

      return Api.of({
        state,
        cmd,
        catalog,
        lpState: lpRaw(jsonOrDie("/lp/state", "GET")),
        lpAction: Effect.fnUntraced(function*(action: LpActionPayload) {
          return yield* lpRaw(jsonOrDie("/lp/action", "POST", actionToJson(action)))
        }),
        seqState: seqRaw(jsonOrDie("/seq/state", "GET")),
        seqPlayhead: playheadRaw(jsonOrDie("/seq/playhead", "GET")),
        seqPost: Effect.fnUntraced(function*(path: SeqPath, body: unknown) {
          return yield* seqRaw(jsonOrDie(path, "POST", body))
        }),
        routes,
        setRoutes,
        snapList,
        snapPost,
      })
    }),
  )
}

export type CatalogData = {
  readonly engines: ReadonlyArray<EngineInfo>
  readonly banks: ReadonlyArray<BankInfo>
  readonly presets: ReadonlyArray<PresetInfo>
}
