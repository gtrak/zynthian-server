// pcm-player: AudioWorklet that plays the Zynthian master bus streamed over
// /ws/audio as 16-bit stereo PCM. This is a realtime DSP shell (no Effect
// runtime is available in AudioWorkletGlobalScope); the jitter-buffer policy
// lives in pure functions in `core/jitter.ts`, tested outside the worklet.

import {
  JITTER_DOWN_PAUSE_TICKS,
  jitterCapFrames,
  jitterHealthyTick,
  jitterReportFrames,
  jitterTrimFrames,
  jitterUnderrunTarget,
} from "./core/jitter.js"

type InMsg =
  | { type: "pcm"; data: Int16Array }
  | { type: "target"; frames: number; floorFrames: number; auto: boolean }
  | { type: "reset" }

export interface PcmStats {
  type: "stats"
  targetMs: number
  bufferMs: number
  underruns: number
  dropped: number
  peak: number
}

interface ProcessorOpts {
  processorOptions?: {
    targetFrames?: number
    floorFrames?: number
    auto?: boolean
  }
}

class PcmPlayer extends AudioWorkletProcessor {
  private cap: number
  private buf: Float32Array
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
  private sinceReport = 0

  constructor(options: ProcessorOpts) {
    super()
    const po = options.processorOptions ?? {}
    this.cap = jitterCapFrames(sampleRate)
    this.buf = new Float32Array(this.cap * 2)
    this.target = po.targetFrames ?? Math.round(sampleRate * 0.02)
    this.targetMin = po.floorFrames ?? Math.round(sampleRate * 0.0105)
    this.auto = po.auto ?? true

    this.port.onmessage = (e: MessageEvent<InMsg>) => {
      const msg = e.data
      if (msg.type === "pcm") this.push(msg.data)
      else if (msg.type === "target") {
        this.targetMin = msg.floorFrames
        this.target = msg.frames
        this.auto = msg.auto
        this.trim()
      } else if (msg.type === "reset") {
        this.avail = 0
        this.rd = this.wr = 0
        this.running = false
        this.inUnderrun = false
      }
    }
  }

  private push(i16: Int16Array): void {
    const frames = i16.length >> 1
    if (frames <= 0) return
    if (this.avail + frames > this.cap) {
      const drop = this.avail + frames - this.cap
      this.skip(drop)
    }
    for (let i = 0; i < frames; i++) {
      const dst = ((this.wr + i) % this.cap) * 2
      this.buf[dst] = (i16[i * 2] ?? 0) / 32768
      this.buf[dst + 1] = (i16[i * 2 + 1] ?? 0) / 32768
    }
    this.wr = (this.wr + frames) % this.cap
    this.avail += frames
  }

  private skip(n: number): void {
    const drop = Math.min(n, this.avail)
    if (drop <= 0) return
    this.rd = (this.rd + drop) % this.cap
    this.avail -= drop
    this.dropped += drop
  }

  private trim(): void {
    const drop = jitterTrimFrames(this.avail, this.target, sampleRate)
    if (drop > 0) this.skip(drop)
  }

  override process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0]
    if (out === undefined) return true
    const left = out[0]
    if (left === undefined) return true
    const right = out[1] ?? left
    const n = left.length

    if (!this.running) {
      if (this.avail >= this.target) this.running = true
      else {
        left.fill(0)
        right.fill(0)
        return true
      }
    }

    if (this.avail < n) {
      // Count a dropout once per episode, not once per 128-frame quantum:
      // one 200 ms network hiccup used to add ~75 "underruns" and over-grow
      // the target on every quantum.
      if (!this.inUnderrun) {
        this.inUnderrun = true
        this.underruns++
        this.target = jitterUnderrunTarget(this.target, sampleRate)
        this.downPause = JITTER_DOWN_PAUSE_TICKS
        this.stableTicks = 0
      }
      left.fill(0)
      right.fill(0)
      return true
    }
    this.inUnderrun = false

    for (let i = 0; i < n; i++) {
      const src = ((this.rd + i) % this.cap) * 2
      const l = this.buf[src] ?? 0
      const r = this.buf[src + 1] ?? 0
      left[i] = l
      right[i] = r
      const a = l < 0 ? -l : l
      const b = r < 0 ? -r : r
      const p = a > b ? a : b
      if (p > this.peak) this.peak = p
    }
    this.rd = (this.rd + n) % this.cap
    this.avail -= n
    this.trim()

    this.sinceReport += n
    if (this.sinceReport >= jitterReportFrames(sampleRate)) {
      this.sinceReport = 0
      const next = jitterHealthyTick({
        auto: this.auto,
        downPause: this.downPause,
        stableTicks: this.stableTicks,
        target: this.target,
        targetMin: this.targetMin,
        sampleRate,
      })
      this.downPause = next.downPause
      this.stableTicks = next.stableTicks
      this.target = next.target
      const stats: PcmStats = {
        type: "stats",
        targetMs: (this.target / sampleRate) * 1000,
        bufferMs: (this.avail / sampleRate) * 1000,
        underruns: this.underruns,
        dropped: this.dropped,
        peak: this.peak,
      }
      this.port.postMessage(stats)
      this.peak = 0
    }
    return true
  }
}

registerProcessor("pcm-player", PcmPlayer)

