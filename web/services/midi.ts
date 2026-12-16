// MIDI WebSocket bridge service: owns the `/ws/midi` connection, reconnects,
// forwards browser MIDI frames, and publishes connection/tap facts.

import { Context, Effect, Fiber, Layer, PubSub, Queue, Ref, Stream } from "effect"

export type MidiEvent =
  | { readonly _tag: "Connection"; readonly connected: boolean }
  | { readonly _tag: "Tap"; readonly dev: number; readonly bytes: ReadonlyArray<number> }

export class Midi extends Context.Service<
  Midi,
  {
    readonly events: Stream.Stream<MidiEvent>
    readonly connected: Effect.Effect<boolean>
    readonly synth: (bytes: ReadonlyArray<number>) => Effect.Effect<void>
    readonly dev: (bytes: ReadonlyArray<number>) => Effect.Effect<void>
    readonly panic: Effect.Effect<void>
  }
>()("zynthian/Midi") {
  static readonly layer = Layer.effect(
    Midi,
    Effect.gen(function*() {
      const pubsub = yield* PubSub.unbounded<MidiEvent>()
      const socketRef = yield* Ref.make<WebSocket | null>(null)
      const connectedRef = yield* Ref.make(false)
      const events = Stream.fromPubSub(pubsub)

      const publish = (event: MidiEvent): void => {
        PubSub.publishUnsafe(pubsub, event)
      }

      const connectOnce = Effect.gen(function*() {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
        const url = `${proto}//${window.location.host}/ws/midi`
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
        ws.binaryType = "arraybuffer"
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
          if (!(ev.data instanceof ArrayBuffer)) return
          const b = new Uint8Array(ev.data)
          if (b.length >= 2 && b[0] === 0x10) {
            publish({ _tag: "Tap", dev: b[1] ?? 0, bytes: Array.from(b.subarray(2)) })
          }
        }
        yield* Ref.set(socketRef, ws)
        const openedOk = yield* Queue.take(opened)
        if (openedOk) {
          yield* Ref.set(connectedRef, true)
          publish({ _tag: "Connection", connected: true })
          yield* Queue.take(closed)
        }
        yield* Ref.set(socketRef, null)
        const was = yield* Ref.getAndSet(connectedRef, false)
        if (was) publish({ _tag: "Connection", connected: false })
      })

      const loop = Effect.forever(
        connectOnce.pipe(
          Effect.catchCause(() => Effect.void),
          Effect.andThen(Effect.sleep("1 second")),
        ),
      )
      yield* Effect.forkScoped(loop)
      yield* Effect.addFinalizer(() =>
        Effect.gen(function*() {
          yield* PubSub.shutdown(pubsub)
        }),
      )

      const sendFrame = Effect.fnUntraced(function*(frame: number, bytes: ReadonlyArray<number>) {
        const ws = yield* Ref.get(socketRef)
        if (ws === null || ws.readyState !== 1) return
        const msg = new Uint8Array(1 + bytes.length)
        msg[0] = frame
        for (let i = 0; i < bytes.length; i++) msg[i + 1] = bytes[i] ?? 0
        try {
          ws.send(msg)
        } catch {
          /* connection closed between check and send */
        }
      })

      return Midi.of({
        events,
        connected: Ref.get(connectedRef),
        synth: (bytes) => sendFrame(0x01, bytes),
        dev: (bytes) => sendFrame(0x02, bytes),
        panic: sendFrame(0x03, []),
      })
    }),
  )
}

export type MidiFiber = Fiber.Fiber<void>
