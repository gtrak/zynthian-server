// Pure monitor policy and presentation. AudioContext/WebSocket lifecycle lives
// in the Effect service; the Model only ever holds the service's published
// union state, so the UI cannot report "off" while a stream is still running.

import type { MonitorMode, MonitorState, PcmStats } from "../domain/model.js"

// The stream arrives in 10 ms JACK blocks over WebSocket, so the playable
// margin is roughly `target - 10 ms`; the auto floor leaves ~20 ms of network
// jitter headroom instead of dropping to a single period.
export const MONITOR_TARGET_MS: Readonly<Record<MonitorMode, number>> = {
  auto: 35,
  low: 20,
  balanced: 45,
  safe: 80,
}

export const MONITOR_FLOOR_MS: Readonly<Record<MonitorMode, number>> = {
  auto: 30,
  low: 15,
  balanced: 35,
  safe: 60,
}

export const monitorTargetFrames = (mode: MonitorMode, sampleRate = 48000): number =>
  Math.round(((MONITOR_TARGET_MS[mode] ?? 35) / 1000) * sampleRate)

export const monitorFloorFrames = (mode: MonitorMode, sampleRate = 48000): number =>
  Math.round(((MONITOR_FLOOR_MS[mode] ?? 30) / 1000) * sampleRate)

export const monitorActive = (state: MonitorState): boolean =>
  state._tag === "On" || state._tag === "Starting"

export const monitorButtonText = (state: MonitorState): string =>
  monitorActive(state) ? "🔊 monitor" : "🔇 monitor"

export const monitorPillIcon = (state: MonitorState): string => (monitorActive(state) ? "🔊" : "🔇")

export const monitorSheetToggleText = (state: MonitorState): string =>
  monitorActive(state) ? "🔊 monitor on — tap to mute" : "🔇 monitor off — tap to listen"

export const monitorTotalOutputMs = (state: MonitorState): number =>
  state._tag === "On" ? state.baseLatencyMs + state.deviceLatencyMs : 0

export const monitorTotalMs = (state: MonitorState): number =>
  state._tag === "On" ? state.stats.bufferMs + state.baseLatencyMs + state.deviceLatencyMs : 0

/** Stable latency from the engine transport to the audio leaving the browser
 * monitor output: the jitter buffer target (not the instantaneous fill, which
 * oscillates block to block) plus Web Audio base/output latency. The playhead
 * and recording timestamps subtract this so the cursor matches what is heard. */
export const monitorPlaybackLatencyMs = (state: MonitorState): number => {
  if (state._tag !== "On") return 0
  const positive = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0)
  const target = positive(state.stats.targetMs)
  const buffer = target > 0 ? target : positive(state.stats.bufferMs)
  return buffer + positive(state.baseLatencyMs) + positive(state.deviceLatencyMs)
}

export const monitorPillText = (state: MonitorState): string => {
  if (state._tag === "On") return `${Math.round(monitorTotalMs(state))}ms`
  if (state._tag === "Starting") return "starting…"
  return "off"
}

export const monitorLatencyText = (state: MonitorState): string => {
  if (state._tag !== "On") return state._tag === "Starting" ? "starting audio…" : "monitor is off"
  const s = state.stats
  const out = state.baseLatencyMs + state.deviceLatencyMs
  const total = s.bufferMs + out
  const under = s.underruns ? ` · ${s.underruns} underrun${s.underruns === 1 ? "" : "s"}` : ""
  return (
    `${total.toFixed(0)}ms (${s.bufferMs.toFixed(0)} buf + ${state.baseLatencyMs.toFixed(0)} base + ` +
    `${state.deviceLatencyMs.toFixed(0)} device)${under}`
  )
}

export const monitorTitle = (state: MonitorState): string =>
  state._tag === "On" ? monitorLatencyText(state) : "monitor off — tap for settings"

export const emptyStats = (): PcmStats => ({ bufferMs: 0, targetMs: 0, underruns: 0, dropped: 0, peak: 0 })

/** Toggle intent: only a service-reported Off starts a new context. */
export const monitorToggleIntent = (state: MonitorState): "start" | "stop" =>
  state._tag === "Off" ? "start" : "stop"
