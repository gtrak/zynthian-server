// Server push channel (`/ws/events`): one WebSocket carrying state, Launchpad,
// MPK, sequencer, playhead, record, arrangement and scenes events.  Replaces
// every browser polling loop; the service also remembers the watched scene
// phrase and re-subscribes it after reconnects.

import { Context, Effect, Layer, PubSub, Queue, Ref, Schema, Stream } from "effect"
import type {
  ApiState,
  LpState,
  MpkState,
  SeqArrangementView,
  SeqPlayhead,
  SeqRecordStatus,
  SeqState,
} from "../domain/model.js"
import {
  RawApiState,
  RawLpState,
  RawMpkState,
  RawSeqArrangementReply,
  RawSeqPlayhead,
  RawSeqRecordReply,
  RawSeqState,
  normalizeApiState,
  normalizeLpState,
  normalizeMpkState,
  normalizeSeqArrangementReply,
  normalizeSeqPlayhead,
  normalizeSeqRecordReply,
  normalizeSeqState,
} from "../core/normalize.js"

export type EventsEvent =
  | { readonly _tag: "State"; readonly state: ApiState }
  | { readonly _tag: "Lp"; readonly lp: LpState }
  | { readonly _tag: "Mpk"; readonly mpk: MpkState }
  | {
      readonly _tag: "Seq"
      readonly phrase: number
      readonly state: SeqState | null
      readonly error: string | null
    }
  | { readonly _tag: "Playhead"; readonly phrase: number; readonly playhead: SeqPlayhead }
  | { readonly _tag: "Record"; readonly status: SeqRecordStatus }
  | { readonly _tag: "Arrangement"; readonly view: SeqArrangementView }
  | { readonly _tag: "Scenes" }
  | { readonly _tag: "Reconnected" }
  | { readonly _tag: "Disconnected" }

const decodeSync = <A, I>(schema: Schema.Codec<A, I>, value: unknown): A | null => {
  try {
    return Schema.decodeUnknownSync(schema)(value)
  } catch {
    return null
  }
}

const asInt = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback

export const decodePushEvent = (value: unknown): EventsEvent | null => {
  if (typeof value !== "object" || value === null) return null
  const obj = value as Record<string, unknown>
  switch (obj.type) {
    case "state": {
      const raw = decodeSync(RawApiState, obj.state)
      return raw === null ? null : { _tag: "State", state: normalizeApiState(raw) }
    }
    case "lp": {
      const raw = decodeSync(RawLpState, obj.state)
      return raw === null ? null : { _tag: "Lp", lp: normalizeLpState(raw) }
    }
    case "mpk": {
      const raw = decodeSync(RawMpkState, obj.state)
      return raw === null ? null : { _tag: "Mpk", mpk: normalizeMpkState(raw) }
    }
    case "seq": {
      const phrase = asInt(obj.phrase)
      if (obj.error !== undefined && obj.error !== null) {
        return { _tag: "Seq", phrase, state: null, error: String(obj.error) }
      }
      const raw = decodeSync(RawSeqState, obj.state)
      return raw === null ? null : { _tag: "Seq", phrase, state: normalizeSeqState(raw), error: null }
    }
    case "playhead": {
      const raw = decodeSync(RawSeqPlayhead, obj.view)
      return raw === null
        ? null
        : { _tag: "Playhead", phrase: asInt(obj.phrase), playhead: normalizeSeqPlayhead(raw) }
    }
    case "record": {
      const raw = decodeSync(RawSeqRecordReply, obj.status)
      if (raw === null) return null
      const normalized = normalizeSeqRecordReply(raw)
      return normalized.ok ? { _tag: "Record", status: normalized.status } : null
    }
    case "arrangement": {
      const raw = decodeSync(RawSeqArrangementReply, obj.view)
      if (raw === null) return null
      const normalized = normalizeSeqArrangementReply(raw)
      return normalized.view === null ? null : { _tag: "Arrangement", view: normalized.view }
    }
    case "scenes":
      return { _tag: "Scenes" }
    default:
      return null
  }
}

export class Events extends Context.Service<
  Events,
  {
    readonly events: Stream.Stream<EventsEvent>
    readonly watch: (phrase: number) => Effect.Effect<void>
  }
>()("zynthian/Events") {
  static readonly layer = Layer.effect(
    Events,
    Effect.gen(function*() {
      const pubsub = yield* PubSub.unbounded<EventsEvent>()
      const socketRef = yield* Ref.make<WebSocket | null>(null)
      const phraseRef = yield* Ref.make(0)
      const hadConnection = yield* Ref.make(false)
      const events = Stream.fromPubSub(pubsub)

      const sendWatch = (ws: WebSocket, phrase: number): void => {
        if (ws.readyState !== 1) return
        try {
          ws.send(JSON.stringify({ type: "watch", phrase }))
        } catch {
          /* socket closed between check and send */
        }
      }

      const connectOnce = Effect.gen(function*() {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
        const url = `${proto}//${window.location.host}/ws/events`
        const opened = yield* Queue.unbounded<boolean>()
        const closed = yield* Queue.unbounded<void>()
        const ws = yield* Effect.acquireRelease(
          Effect.sync(() => new WebSocket(url)),
          (sock) =>
            Effect.sync(() => {
              sock.onopen = null
              sock.onmessage = null
              sock.onerror = null
              sock.onclose = null
              try {
                sock.close()
              } catch {
                /* already closed */
              }
            }),
        )
        ws.onopen = () => {
          Queue.offerUnsafe(opened, true)
        }
        ws.onerror = () => {
          Queue.offerUnsafe(opened, false)
        }
        ws.onclose = () => {
          Queue.offerUnsafe(opened, false)
          Queue.offerUnsafe(closed, undefined)
        }
        ws.onmessage = (ev: MessageEvent) => {
          if (typeof ev.data !== "string") return
          let raw: unknown
          try {
            raw = JSON.parse(ev.data)
          } catch {
            return
          }
          const event = decodePushEvent(raw)
          if (event !== null) PubSub.publishUnsafe(pubsub, event)
        }
        yield* Ref.set(socketRef, ws)
        const openedOk = yield* Queue.take(opened)
        if (openedOk) {
          const phrase = yield* Ref.get(phraseRef)
          sendWatch(ws, phrase)
          const wasConnected = yield* Ref.getAndSet(hadConnection, true)
          if (wasConnected) PubSub.publishUnsafe(pubsub, { _tag: "Reconnected" })
          yield* Queue.take(closed)
          PubSub.publishUnsafe(pubsub, { _tag: "Disconnected" })
        }
        yield* Ref.set(socketRef, null)
      })

      const loop = Effect.forever(
        connectOnce.pipe(
          Effect.catchCause(() => Effect.void),
          Effect.andThen(Effect.sleep("1 second")),
        ),
      )
      yield* Effect.forkScoped(loop)
      yield* Effect.addFinalizer(() => PubSub.shutdown(pubsub))

      return Events.of({
        events,
        watch: (phrase) =>
          Effect.gen(function*() {
            yield* Ref.set(phraseRef, phrase)
            const ws = yield* Ref.get(socketRef)
            if (ws !== null) sendWatch(ws, phrase)
          }),
      })
    }),
  )
}
