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
import { clamp } from "./pitch.js"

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
    followFocus: storage.getItem("followFocus") === "1",
    devFollow: parseDevFollow(storage.getItem("devFollow")),
    monitorMode: parseMonitorMode(storage.getItem("monitorMode")),
    monitorSink: storage.getItem("monitorSink") ?? "",
    online: environment.online,
  }
}

export const soundTabFromPref = (raw: string | null): SoundTab =>
  raw === "params" || raw === "fx" || raw === "presets" ? raw : "presets"
