// Pure parsing/serialization of persisted browser preferences. Both the entry
// module (initial props) and the Platform service (writes) share these helpers.

import type {
  InitialProps,
  MonitorMode,
  RackPage,
  SeqView,
  SheetKind,
  SoundTab,
  Surface,
} from "../domain/model.js"
import { DEFAULT_NOTE_DURATION, DEFAULT_NOTE_VELOCITY, clamp } from "./pitch.js"

/** Gate lengths offered for new roll notes (in steps). */
export const SEQ_ROLL_DURATIONS: ReadonlyArray<number> = [1, 2, 4, 8, 16]

/** Horizontal roll zoom multipliers (index stored in prefs). */
export const SEQ_ROLL_ZOOMS: ReadonlyArray<number> = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2]
export const DEFAULT_SEQ_ROLL_ZOOM = 3

export const clampRollZoom = (v: number): number =>
  Number.isFinite(v) ? clamp(Math.round(v), 0, SEQ_ROLL_ZOOMS.length - 1) : DEFAULT_SEQ_ROLL_ZOOM

export const parseSeqRollZoomPref = (raw: string | null): number => {
  if (raw === null || raw.trim() === "") return DEFAULT_SEQ_ROLL_ZOOM
  const n = Number(raw)
  return Number.isInteger(n) ? clampRollZoom(n) : DEFAULT_SEQ_ROLL_ZOOM
}

export const seqRollZoomFactor = (zoom: number): number =>
  SEQ_ROLL_ZOOMS[clampRollZoom(zoom)] ?? 1

export const seqRollZoomPercent = (zoom: number): string =>
  `${Math.round(seqRollZoomFactor(zoom) * 100)}%`

/** Step column width in px at the given zoom index and layout density. */
export const seqRollStepPx = (zoom: number, compact: boolean): number =>
  Math.max(12, Math.round((compact ? 40 : 30) * seqRollZoomFactor(zoom)))

export const clampRollVelocity = (v: number): number =>
  Number.isFinite(v) ? clamp(Math.round(v), 1, 127) : DEFAULT_NOTE_VELOCITY

export const sanitizeRollDuration = (v: number): number =>
  Number.isFinite(v) && SEQ_ROLL_DURATIONS.includes(v) ? v : DEFAULT_NOTE_DURATION

/** Parse a velocity input string; null when the field is empty or non-numeric. */
export const parseRollVelocityInput = (raw: string): number | null => {
  const text = raw.trim()
  if (text === "") return null
  const n = Number(text)
  return Number.isFinite(n) ? clampRollVelocity(n) : null
}

/** Parse a gate value; null when it is not one of the offered lengths. */
export const parseRollDurationInput = (raw: number): number | null =>
  Number.isInteger(raw) && SEQ_ROLL_DURATIONS.includes(raw) ? raw : null

export const parseSeqRollVelocityPref = (raw: string | null): number => {
  if (raw === null) return DEFAULT_NOTE_VELOCITY
  const value = parseRollVelocityInput(raw)
  return value === null ? DEFAULT_NOTE_VELOCITY : value
}

export const parseSeqRollDurationPref = (raw: string | null): number => {
  if (raw === null) return DEFAULT_NOTE_DURATION
  const text = raw.trim()
  if (text === "") return DEFAULT_NOTE_DURATION
  const n = Number(text)
  return Number.isFinite(n) ? sanitizeRollDuration(n) : DEFAULT_NOTE_DURATION
}

export interface PrefReader {
  readonly getItem: (key: string) => string | null
}

export const parseDevFollow = (raw: string | null): ReadonlyArray<number> => {
  if (raw === null || raw === "") return []
  try {
    const v: unknown = JSON.parse(raw)
    if (v === null || typeof v !== "object" || Array.isArray(v)) return []
    const out: number[] = []
    for (const [k, on] of Object.entries(v)) {
      if (on !== true) continue
      const n = Number(k)
      if (Number.isInteger(n) && !out.includes(n)) out.push(n)
    }
    return out
  } catch {
    return []
  }
}

export const encodeDevFollow = (zmips: ReadonlyArray<number>): string => {
  const obj: Record<string, boolean> = {}
  for (const z of zmips) obj[String(z)] = true
  return JSON.stringify(obj)
}

const parseMonitorMode = (raw: string | null): MonitorMode =>
  raw === "auto" || raw === "low" || raw === "balanced" || raw === "safe" ? raw : "auto"

const parseRackPage = (raw: string | null): RackPage =>
  raw === "Main" || raw === "Env" || raw === "All" ? raw : "Main"

const parseSurface = (raw: string | null): Surface => (raw === "pads" ? "pads" : "keys")

const parseSeqView = (raw: string | null): SeqView => (raw === "roll" ? "roll" : "steps")

export const parseSheetKind = (raw: unknown): SheetKind | null =>
  raw === "decks" || raw === "monitor" || raw === "lphelp" ? raw : null

export interface RawHistoryState {
  readonly msheet?: unknown
  readonly from?: unknown
}

export const decodeHistoryState = (
  raw: unknown,
): { readonly historySheet: SheetKind | null; readonly from: string | null } => {
  if (raw === null || typeof raw !== "object") return { historySheet: null, from: null }
  const rec = raw as RawHistoryState
  return {
    historySheet: parseSheetKind(rec.msheet),
    from: typeof rec.from === "string" ? rec.from : null,
  }
}

export const readInitialProps = (
  storage: PrefReader,
  environment: {
    readonly viewport: { readonly width: number; readonly height: number }
    readonly hash: string
    readonly historyState: unknown
    readonly fullscreen: boolean
    readonly online: boolean
  },
): InitialProps => {
  const focusRaw = storage.getItem("focusDeck")
  const focusNum = focusRaw === null ? NaN : Number(focusRaw)
  const focusDeckId = Number.isInteger(focusNum) && focusNum > 0 ? focusNum : null
  const octRaw = storage.getItem("octave")
  const octNum = octRaw === null ? NaN : Number(octRaw)
  const octave = Number.isFinite(octNum) && octNum > 0 ? clamp(Math.round(octNum), 12, 96) : 48
  const hist = decodeHistoryState(environment.historyState)
  return {
    viewport: environment.viewport,
    hash: environment.hash || "#/play",
    historySheet: hist.historySheet,
    historyFrom: hist.from,
    fullscreen: environment.fullscreen,
    focusDeckId,
    rackPage: parseRackPage(storage.getItem("rackPage")),
    octave,
    surface: parseSurface(storage.getItem("surface")),
    seqView: parseSeqView(storage.getItem("seqView")),
    seqRollVelocity: parseSeqRollVelocityPref(storage.getItem("seqRollVelocity")),
    seqRollDuration: parseSeqRollDurationPref(storage.getItem("seqRollDuration")),
    seqRollZoom: parseSeqRollZoomPref(storage.getItem("seqRollZoom")),
    followFocus: storage.getItem("followFocus") === "1",
    devFollow: parseDevFollow(storage.getItem("devFollow")),
    monitorMode: parseMonitorMode(storage.getItem("monitorMode")),
    monitorSink: storage.getItem("monitorSink") ?? "",
    online: environment.online,
  }
}

export const soundTabFromPref = (raw: string | null): SoundTab =>
  raw === "params" || raw === "fx" || raw === "presets" ? raw : "presets"
