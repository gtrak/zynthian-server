// Pure monitor policy and presentation. AudioContext/WebSocket lifecycle lives
// in the Effect service; the Model only ever holds the service's published
// union state, so the UI cannot report "off" while a stream is still running.

import type { MonitorMode, MonitorState, PcmStats } from "../domain/model.js"

export const MONITOR_TARGET_MS: Readonly<Record<MonitorMode, number>> = {
  auto: 20,
  low: 20,
  balanced: 40,
  safe: 80,
}

export const MONITOR_FLOOR_MS: Readonly<Record<MonitorMode, number>> = {
  auto: 10.5,
  low: 13,
  balanced: 30,
  safe: 60,
}

export const monitorTargetFrames = (mode: MonitorMode, sampleRate = 48000): number =>
  Math.round(((MONITOR_TARGET_MS[mode] ?? 20) / 1000) * sampleRate)

export const monitorFloorFrames = (mode: MonitorMode, sampleRate = 48000): number =>
  Math.round(((MONITOR_FLOOR_MS[mode] ?? 10.5) / 1000) * sampleRate)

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
