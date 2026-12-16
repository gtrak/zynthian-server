// Audio monitor service. The Effect service owns exactly one AudioContext and
// one `/ws/audio` WebSocket per listening session; start/stop are serialized
// through a Semaphore and the UI Model only mirrors the published MonitorState.
// This makes "UI says off while audio is still running" structurally impossible.

import { Context, Effect, Layer, PubSub, Schema, Semaphore, Stream } from "effect"
import type { MonitorMode, MonitorState, PcmStats } from "../domain/model.js"
import {
  JITTER_DOWN_PAUSE_TICKS,
  jitterCapFrames,
  jitterHealthyTick,
  jitterReportFrames,
  jitterTrimFrames,
  jitterUnderrunTarget,
  statsFromFrames,
} from "../core/jitter.js"
import {
  emptyStats,
  monitorFloorFrames,
  monitorTargetFrames,
} from "../core/monitor.js"

// Structural browser interfaces so tests can provide in-memory fakes.
export interface AudioContextLike {
  readonly baseLatency?: number
  readonly outputLatency?: number
  readonly sampleRate: number
  readonly destination: unknown
  readonly audioWorklet?: { readonly addModule: (url: string) => Promise<void> }
  readonly createScriptProcessor?: (
    bufferSize: number,
    inputChannels: number,
    outputChannels: number,
  ) => ScriptProcessorLike
  readonly resume: () => Promise<void>
  readonly close: () => Promise<void>
  readonly setSinkId?: (id: string) => Promise<void>
}

export interface WorkletNodeLike {
  readonly port: {
    onmessage: ((ev: { readonly data: unknown }) => void) | null
    postMessage: (message: unknown, transfer?: ReadonlyArray<Transferable>) => void
  }
  readonly connect: (dest: unknown) => void
  readonly disconnect: () => void
}

export interface ScriptProcessorLike {
  onaudioprocess: ((ev: { readonly outputBuffer: { getChannelData: (i: number) => Float32Array } }) => void) | null
  readonly connect: (dest: unknown) => void
  readonly disconnect: () => void
}

export interface WebSocketLike {
  binaryType: string
  readonly readyState: number
  readonly close: () => void
  readonly send: (data: ArrayBufferView | ArrayBuffer) => void
  onopen: (() => void) | null
  onmessage: ((ev: { readonly data: unknown }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
}

export interface MonitorEnvironmentService {
  readonly createContext: (options: { readonly sampleRate: number; readonly latencyHint: number }) => AudioContextLike
  readonly createWorkletNode: (ctx: AudioContextLike, name: string, options: unknown) => WorkletNodeLike
  readonly createWebSocket: (url: string) => WebSocketLike
  readonly socketUrl: () => string
}

export class MonitorEnvironment extends Context.Service<MonitorEnvironment, MonitorEnvironmentService>()(
  "zynthian/MonitorEnvironment",
) {
  static readonly live = Layer.sync(MonitorEnvironment, () => ({
    createContext: (options) => new AudioContext(options) as unknown as AudioContextLike,
    createWorkletNode: (ctx, name, options) =>
      new AudioWorkletNode(ctx as unknown as AudioContext, name, options as AudioWorkletNodeOptions) as unknown as WorkletNodeLike,
    createWebSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    socketUrl: () => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
      return `${proto}//${window.location.host}/ws/audio`
    },
  }))
}

export class MonitorStartError extends Schema.TaggedError<MonitorStartError>()("MonitorStartError", {
  message: Schema.String,
}) {}

/** ScriptProcessor fallback jitter ring; shares pure policy with the worklet. */
class PcmRing {
  private readonly sr: number
  private readonly cap: number
  private readonly buf: Float32Array
  private rd = 0
  private wr = 0
  private avail = 0
  private running = false
  private target: number
  private targetMin: number
  private auto: boolean
  private stableTicks = 0
  private downPause = 0
  private underruns = 0
  private inUnderrun = false
  private dropped = 0
  private peak = 0
  private sent = 0

  constructor(sampleRate: number, target: number, floor: number, auto: boolean, private readonly onStats: (s: PcmStats) => void) {
    this.sr = sampleRate
    this.auto = auto
    this.cap = jitterCapFrames(sampleRate)
    this.buf = new Float32Array(this.cap * 2)
    this.target = target
    this.targetMin = floor
  }

  setTarget(frames: number, floor: number, auto: boolean): void {
    this.target = frames
    this.targetMin = floor
    this.auto = auto
    this.trim()
  }

  private skip(n: number): void {
    const drop = Math.min(n, this.avail)
    if (drop <= 0) return
    this.rd = (this.rd + drop) % this.cap
    this.avail -= drop
    this.dropped += drop
  }

  private trim(): void {
    const drop = jitterTrimFrames(this.avail, this.target, this.sr)
    if (drop > 0) this.skip(drop)
  }

  push(i16: Int16Array): void {
    const frames = i16.length >> 1
    if (frames <= 0) return
    if (this.avail + frames > this.cap) this.skip(this.avail + frames - this.cap)
    for (let i = 0; i < frames; i++) {
      const dst = ((this.wr + i) % this.cap) * 2
      this.buf[dst] = (i16[i * 2] ?? 0) / 32768
      this.buf[dst + 1] = (i16[i * 2 + 1] ?? 0) / 32768
    }
    this.wr = (this.wr + frames) % this.cap
    this.avail += frames
  }

  pull(left: Float32Array, right: Float32Array): void {
    const n = left.length
    if (!this.running) {
      if (this.avail >= this.target) this.running = true
      else {
        left.fill(0)
        right.fill(0)
        return
      }
    }
    if (this.avail < n) {
      if (!this.inUnderrun) {
        this.inUnderrun = true
        this.underruns++
        this.target = jitterUnderrunTarget(this.target, this.sr)
        this.downPause = JITTER_DOWN_PAUSE_TICKS
        this.stableTicks = 0
      }
      left.fill(0)
      right.fill(0)
    } else {
      this.inUnderrun = false
      for (let i = 0; i < n; i++) {
        const src = ((this.rd + i) % this.cap) * 2
        const l = this.buf[src] ?? 0
        const r = this.buf[src + 1] ?? 0
        left[i] = l
        right[i] = r
        const a = Math.max(Math.abs(l), Math.abs(r))
        if (a > this.peak) this.peak = a
      }
      this.rd = (this.rd + n) % this.cap
      this.avail -= n
      this.trim()
    }
    this.sent += n
    if (this.sent >= jitterReportFrames(this.sr)) {
      this.sent = 0
      const next = jitterHealthyTick({
        auto: this.auto,
        downPause: this.downPause,
        stableTicks: this.stableTicks,
        target: this.target,
        targetMin: this.targetMin,
        sampleRate: this.sr,
      })
      this.downPause = next.downPause
      this.stableTicks = next.stableTicks
      this.target = next.target
      this.onStats(
        statsFromFrames({
          avail: this.avail,
          target: this.target,
          sampleRate: this.sr,
          underruns: this.underruns,
          dropped: this.dropped,
          peak: this.peak,
        }),
      )
      this.peak = 0
    }
  }
}

interface Session {
  readonly gen: number
  readonly ctx: AudioContextLike
  node: WorkletNodeLike | ScriptProcessorLike | null
  ws: WebSocketLike | null
  pcm: ((i16: Int16Array) => void) | null
  setTarget: ((frames: number, floor: number, auto: boolean) => void) | null
  ready: boolean
  lastStatsAt: number
}

export class MonitorService extends Context.Service<
  MonitorService,
  {
    readonly current: Effect.Effect<MonitorState>
    readonly changes: Stream.Stream<MonitorState>
    readonly start: (options: { readonly mode: MonitorMode; readonly sinkId: string }) => Effect.Effect<void>
    readonly stop: Effect.Effect<void>
    readonly setMode: (mode: MonitorMode) => Effect.Effect<void>
    readonly setSink: (sinkId: string) => Effect.Effect<void>
  }
>()("zynthian/MonitorService") {
  static readonly layer = Layer.effect(
    MonitorService,
    Effect.gen(function*() {
      const env = yield* MonitorEnvironment
      const pubsub = yield* PubSub.unbounded<MonitorState>()
      const semaphore = yield* Semaphore.make(1)
      let current: MonitorState = { _tag: "Off" }
      let generation = 0
      let session: Session | null = null
      let desired: { mode: MonitorMode; sinkId: string } = { mode: "auto", sinkId: "" }

      const publish = (state: MonitorState): void => {
        current = state
        PubSub.publishUnsafe(pubsub, state)
      }

      const safeClose = (s: Session): void => {
        const ws = s.ws
        s.ws = null
        if (ws !== null) {
          ws.onopen = null
          ws.onmessage = null
          ws.onclose = null
          ws.onerror = null
          try {
            ws.close()
          } catch {
            /* already closed */
          }
        }
        const node = s.node
        s.node = null
        if (node !== null) {
          try {
            node.disconnect()
          } catch {
            /* already disconnected */
          }
        }
        try {
          void s.ctx.close().catch(() => {})
        } catch {
          /* already closed */
        }
        s.pcm = null
        s.setTarget = null
      }

      const closeSession = (): void => {
        const s = session
        session = null
        if (s !== null) safeClose(s)
      }

      const start = (options: { readonly mode: MonitorMode; readonly sinkId: string }): Effect.Effect<void> =>
        Semaphore.withPermits(semaphore, 1)(
          Effect.gen(function*() {
            if (current._tag !== "Off") {
              publish(current)
              return
            }
            desired = { ...options }
            const gen = ++generation
            publish({ _tag: "Starting" })
            const result = yield* Effect.gen(function*() {
              const ctx = yield* Effect.sync(() =>
                env.createContext({ sampleRate: 48000, latencyHint: 0.01 }),
              )
              const s: Session = {
                gen,
                ctx,
                node: null,
                ws: null,
                pcm: null,
                setTarget: null,
                ready: false,
                lastStatsAt: 0,
              }
              session = s
              let latest: PcmStats = emptyStats()

              const emitStats = (stats: PcmStats): void => {
                if (!s.ready || session !== s || gen !== generation) return
                latest = stats
                const now = Date.now()
                if (s.lastStatsAt === 0 || now - s.lastStatsAt >= 200) {
                  s.lastStatsAt = now
                  publish({
                    _tag: "On",
                    stats,
                    baseLatencyMs: (ctx.baseLatency ?? 0) * 1000,
                    deviceLatencyMs: (ctx.outputLatency ?? 0) * 1000,
                  })
                }
              }
              const onState = (): MonitorState => ({
                _tag: "On",
                stats: latest,
                baseLatencyMs: (ctx.baseLatency ?? 0) * 1000,
                deviceLatencyMs: (ctx.outputLatency ?? 0) * 1000,
              })

              if (ctx.audioWorklet !== undefined) {
                const worklet = ctx.audioWorklet
                yield* Effect.tryPromise({
                  try: () => worklet.addModule("/audio-worklet.js"),
                  catch: (cause) =>
                    new MonitorStartError({
                      message: cause instanceof Error ? cause.message : "audio worklet load failed",
                    }),
                })
                if (session !== s || gen !== generation) return
                const node = env.createWorkletNode(ctx, "pcm-player", {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [2],
                  processorOptions: {
                    targetFrames: monitorTargetFrames(desired.mode, ctx.sampleRate || 48000),
                    floorFrames: monitorFloorFrames(desired.mode, ctx.sampleRate || 48000),
                    auto: desired.mode === "auto",
                  },
                })
                s.node = node
                node.port.onmessage = (ev) => {
                  const d = ev.data as { readonly type?: string } & PcmStats
                  if (d !== null && typeof d === "object" && d.type === "stats") emitStats(d)
                }
                s.pcm = (i16) => {
                  try {
                    node.port.postMessage({ type: "pcm", data: i16 }, [i16.buffer as ArrayBuffer])
                  } catch {
                    /* worklet closed */
                  }
                }
                s.setTarget = (frames, floor, auto) => {
                  try {
                    node.port.postMessage({ type: "target", frames, floorFrames: floor, auto })
                  } catch {
                    /* worklet closed */
                  }
                }
                node.connect(ctx.destination)
              } else {
                if (ctx.createScriptProcessor === undefined) {
                  return yield* new MonitorStartError({ message: "no audio processing node available" })
                }
                const sp = ctx.createScriptProcessor(1024, 0, 2)
                s.node = sp
                const sr = ctx.sampleRate || 48000
                const ring = new PcmRing(
                  sr,
                  monitorTargetFrames(desired.mode, sr),
                  monitorFloorFrames(desired.mode, sr),
                  desired.mode === "auto",
                  emitStats,
                )
                s.pcm = (i16) => ring.push(i16)
                s.setTarget = (frames, floor, auto) => ring.setTarget(frames, floor, auto)
                sp.onaudioprocess = (ev) =>
                  ring.pull(ev.outputBuffer.getChannelData(0), ev.outputBuffer.getChannelData(1))
                sp.connect(ctx.destination)
              }

              yield* Effect.tryPromise({
                try: () => ctx.resume(),
                catch: (cause) =>
                  new MonitorStartError({
                    message: cause instanceof Error ? cause.message : "audio context resume failed",
                  }),
              })
              if (session !== s || gen !== generation) return

              if (desired.sinkId !== "" && ctx.setSinkId !== undefined) {
                yield* Effect.tryPromise({
                  try: () => ctx.setSinkId!(desired.sinkId),
                  catch: (cause) =>
                    new MonitorStartError({
                      message: cause instanceof Error ? cause.message : "setSinkId failed",
                    }),
                }).pipe(
                  Effect.catch((e) =>
                    Effect.sync(() => {
                      console.warn("monitor setSinkId:", e.message)
                    }),
                  ),
                )
              }
              if (session !== s || gen !== generation) return

              const ws = env.createWebSocket(env.socketUrl())
              s.ws = ws
              ws.binaryType = "arraybuffer"
              ws.onmessage = (ev) => {
                if (session !== s || s.gen !== generation) return
                if (!(ev.data instanceof ArrayBuffer) || ev.data.byteLength < 8) return
                const dv = new DataView(ev.data)
                const frames = dv.getUint16(4, true)
                if (!frames || ev.data.byteLength < 8 + frames * 4) return
                const i16 = new Int16Array(ev.data.slice(8, 8 + frames * 4))
                s.pcm?.(i16)
              }
              ws.onclose = () => {
                if (session !== s || s.gen !== generation) return
                generation++
                closeSession()
                publish({ _tag: "Off" })
              }
              ws.onerror = () => {
                if (session !== s || s.gen !== generation) return
                console.warn("monitor socket error")
              }
              s.ready = true
              publish(onState())
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  console.warn("monitor start failed", cause)
                  if (gen === generation) {
                    closeSession()
                    publish({ _tag: "Off" })
                  }
                }),
              ),
            )
            void result
          }),
        )

      const stop: Effect.Effect<void> = Semaphore.withPermits(semaphore, 1)(
        Effect.sync(() => {
          generation++
          const was = current
          closeSession()
          if (was._tag !== "Off") publish({ _tag: "Off" })
        }),
      )

      const setMode = (mode: MonitorMode): Effect.Effect<void> =>
        Effect.sync(() => {
          desired = { ...desired, mode }
          const s = session
          if (s !== null && s.setTarget !== null) {
            const sr = s.ctx.sampleRate || 48000
            s.setTarget(monitorTargetFrames(mode, sr), monitorFloorFrames(mode, sr), mode === "auto")
          }
        })

      const setSink = (sinkId: string): Effect.Effect<void> =>
        Effect.gen(function*() {
          desired = { ...desired, sinkId }
          const s = session
          if (s !== null && s.ctx.setSinkId !== undefined) {
            yield* Effect.tryPromise({
              try: () => s.ctx.setSinkId!(sinkId),
              catch: (cause) =>
                new MonitorStartError({
                  message: cause instanceof Error ? cause.message : "setSinkId failed",
                }),
            }).pipe(
              Effect.catch((e) =>
                Effect.sync(() => {
                  console.warn("monitor setSinkId:", e.message)
                }),
              ),
            )
          }
        })

      yield* Effect.addFinalizer(() =>
        Effect.gen(function*() {
          generation++
          closeSession()
          yield* PubSub.shutdown(pubsub)
        }),
      )

      return MonitorService.of({
        current: Effect.sync(() => current),
        changes: Stream.fromPubSub(pubsub),
        start,
        stop,
        setMode,
        setSink,
      })
    }),
  )
}
