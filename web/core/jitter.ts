// Pure policy for the monitor jitter buffer (shared by the AudioWorklet and
// the ScriptProcessor fallback). Keeps the fill at `target`:
//   * too high -> drop excess frames (drift correction)
//   * too low  -> grow target by 6 ms (cap 100 ms) and pause lowering ~16 s
//   * auto     -> walk target down 1 ms every ~8 s of healthy stream

export const JITTER_KEEP_MS = 500
export const JITTER_MAX_MS = 100
export const JITTER_UNDERRUN_GROW_MS = 6
export const JITTER_TARGET_STEP_MS = 1
export const JITTER_TRIM_SLACK_MS = 12
export const JITTER_DOWN_PAUSE_TICKS = 128
export const JITTER_STABLE_TICKS_FOR_STEP = 64
export const JITTER_STATS_PER_SECOND = 8

export const jitterCapFrames = (sampleRate: number): number =>
  Math.ceil((sampleRate * JITTER_KEEP_MS) / 1000)

export const jitterMaxFrames = (sampleRate: number): number =>
  Math.round(sampleRate * (JITTER_MAX_MS / 1000))

export const jitterSlackFrames = (sampleRate: number): number =>
  Math.round(sampleRate * (JITTER_TRIM_SLACK_MS / 1000))

export const jitterTrimFrames = (availFrames: number, targetFrames: number, sampleRate: number): number => {
  const excess = availFrames - targetFrames
  return excess > jitterSlackFrames(sampleRate) ? excess : 0
}

export const jitterUnderrunTarget = (targetFrames: number, sampleRate: number): number =>
  Math.min(
    targetFrames + Math.round(sampleRate * (JITTER_UNDERRUN_GROW_MS / 1000)),
    jitterMaxFrames(sampleRate),
  )

/** Returns the next target after a stable tick, or the same target while paused/not ready. */
export const jitterHealthyTick = (params: {
  readonly auto: boolean
  readonly downPause: number
  readonly stableTicks: number
  readonly target: number
  readonly targetMin: number
  readonly sampleRate: number
}): { readonly downPause: number; readonly stableTicks: number; readonly target: number } => {
  if (!params.auto) return { downPause: params.downPause, stableTicks: params.stableTicks, target: params.target }
  if (params.downPause > 0) {
    return { downPause: params.downPause - 1, stableTicks: params.stableTicks, target: params.target }
  }
  const stableTicks = params.stableTicks + 1
  if (stableTicks >= JITTER_STABLE_TICKS_FOR_STEP) {
    const step = Math.round(params.sampleRate * (JITTER_TARGET_STEP_MS / 1000))
    const target = params.target - step >= params.targetMin ? params.target - step : params.target
    return { downPause: 0, stableTicks: 0, target }
  }
  return { downPause: 0, stableTicks, target: params.target }
}

export const jitterReportFrames = (sampleRate: number): number =>
  sampleRate / JITTER_STATS_PER_SECOND

export const statsFromFrames = (params: {
  readonly avail: number
  readonly target: number
  readonly sampleRate: number
  readonly underruns: number
  readonly dropped: number
  readonly peak: number
}) => ({
  bufferMs: (params.avail / params.sampleRate) * 1000,
  targetMs: (params.target / params.sampleRate) * 1000,
  underruns: params.underruns,
  dropped: params.dropped,
  peak: params.peak,
})
