// Pure Launchpad X / MK1 surface facts shared by the mirror canvas and pads UI.

import { NOTE_NAMES, type Deck, type LpState, type MixFn, type PadMode, type Surface } from "../domain/model.js"
import { padNote } from "./pitch.js"

/** Track colours (mirrors Launchpad Session columns) + palette codes. */
export const DECK_COLOURS: ReadonlyArray<{ readonly pal: number; readonly hex: string }> = [
  { pal: 13, hex: "#ffff61" }, // yellow
  { pal: 5, hex: "#ff6161" }, // red
  { pal: 45, hex: "#6161ff" }, // blue
  { pal: 53, hex: "#ff61ff" }, // magenta
  { pal: 37, hex: "#61eeff" }, // cyan
  { pal: 21, hex: "#61ff61" }, // green
  { pal: 9, hex: "#ffb361" }, // orange
  { pal: 49, hex: "#a161ff" }, // purple
]

export const deckColour = (i: number): { readonly pal: number; readonly hex: string } =>
  DECK_COLOURS[((i % 8) + 8) % 8] ?? { pal: 13, hex: "#ffff61" }

/** Launchpad X palette indices used by the surface. */
export const LPX = {
  off: 0,
  dim: 1,
  grey: 2,
  white: 3,
  red: 5,
  orange: 9,
  amber: 13,
  yellow: 13,
  lime: 17,
  green: 19,
  greenBright: 21,
  greenDark: 23,
  cyan: 37,
  teal: 39,
  sky: 41,
  blue: 45,
  violet: 49,
  magenta: 53,
  pink: 57,
} as const

/** Canvas fill per Launchpad palette code (semantic subset we use). */
export const PAL_HEX: Readonly<Record<number, string>> = {
  0: "#141a25",
  1: "#232b3a",
  3: "#ffffff",
  5: "#ff6161",
  9: "#ffb361",
  13: "#ffff61",
  19: "#81b361",
  21: "#61ff61",
  37: "#61eeff",
  39: "#61a1b3",
  45: "#6161ff",
  49: "#a161ff",
  53: "#ff61ff",
}

/** Setlist grid slots per page (8×8; pages 0..1, up to 128 items). */
export const SETLIST_PAGE_SIZE = 64

export const setlistSlotIndex = (lp: LpState, i: number): number =>
  lp.setlistPage * SETLIST_PAGE_SIZE + i

export const activeSetlistIndex = (lp: LpState): number | null => {
  if (lp.setlistActiveId === null) return null
  const index = lp.setlistItems.findIndex((item) => item.id === lp.setlistActiveId)
  return index < 0 ? null : index
}

export const setlistActiveTitle = (lp: LpState): string | null => {
  const index = activeSetlistIndex(lp)
  return index === null ? null : (lp.setlistItems[index]?.title ?? null)
}

// Top row, left → right: ▲ ▼ ◄ ► | Session | Note | Custom | ● Capture MIDI
export const TOP_LABEL: ReadonlyArray<string> = ["▲", "▼", "◄", "►", "Ses", "Note", "Cust", "●"]
export const TOP_CAPTION: ReadonlyArray<string> = ["", "", "", "", "Session", "Note", "Custom", "Capture"]

// Right column, q = 0 bottom … 7 top (printed labels top→bottom:
// Volume, Pan, Send A, Send B, Stop Clip, Mute, Solo, Record Arm).
export const RIGHT_FN: ReadonlyArray<MixFn> = [
  "arm",
  "solo",
  "mute",
  "stop",
  "sendB",
  "sendA",
  "pan",
  "volume",
]
export const RIGHT_CAPTION: ReadonlyArray<string> = [
  "Record Arm",
  "Solo",
  "Mute",
  "Stop Clip",
  "Send B",
  "Send A",
  "Pan",
  "Volume",
]
export const RIGHT_LABEL: ReadonlyArray<string> = ["›", "›", "›", "›", "›", "›", "›", "›"]

export const isBottomOverlay = (fn: MixFn): boolean =>
  fn === "stop" || fn === "mute" || fn === "solo" || fn === "arm"

/** Playhead cell in the mirror (the Rust service reports engine step in `/api/lp/state`). */
export const isPlayheadCell = (lp: LpState, i: number): boolean => {
  if (!lp.playing || lp.mixFn !== "none") return false
  if (lp.padMode !== "stepper" && lp.padMode !== "roll") return false
  const base = lp.padPage * 8
  const st = lp.step
  if (st < base || st >= base + 8) return false
  const k = st - base
  return lp.padMode === "stepper" ? Math.floor(i / 8) === k : i % 8 === k
}

export const lpPadNote = (lp: LpState, i: number): number => padNote(i, lp.scale, lp.root, lp.octave)

export const padModeLabel = (mode: PadMode): string =>
  mode === "stepper" ? "Stepper" : mode === "notes" ? "Notes" : mode === "roll" ? "Piano roll" : "Setlist"

export const padTitle = (fn: MixFn, mode: PadMode): string =>
  fn === "volume" || fn === "pan"
    ? "MIXER"
    : mode === "stepper"
      ? "STEPPER"
      : mode === "notes"
        ? "NOTES"
        : mode === "roll"
          ? "PIANO ROLL"
          : "SETLIST"

/** Text shown in the pads header (pure derivation from engine + lp state). */
export const padsHeaderText = (
  lp: LpState,
  fn: MixFn,
  mode: PadMode,
  playing: boolean,
  armedTitle: string | null,
): { readonly title: string; readonly detail: string; readonly state: string } => {
  let detail: string
  if (fn !== "none") {
    detail = RIGHT_CAPTION[RIGHT_FN.indexOf(fn)] ?? fn
  } else if (mode === "stepper") {
    const tracks = lp.decks.length
    detail = `steps ${lp.padPage * 8 + 1}–${lp.padPage * 8 + 8} · ${tracks} track${tracks === 1 ? "" : "s"}`
  } else if (mode === "notes") {
    detail = `${armedTitle ?? "no deck"} · ${NOTE_NAMES[lp.root % 12] ?? "C"} ${lp.scale}`
  } else if (mode === "setlist") {
    const count = lp.setlistItems.length
    const active = setlistActiveTitle(lp)
    detail = `page ${lp.setlistPage + 1}/2 · ${count} item${count === 1 ? "" : "s"}${active !== null ? ` · ${active}` : ""}`
  } else {
    const base = lp.rollBase
    const low = `${NOTE_NAMES[base % 12] ?? "C"}${Math.floor(base / 12) - 1}`
    const hiNote = base + 7
    const hi = `${NOTE_NAMES[hiNote % 12] ?? "C"}${Math.floor(hiNote / 12) - 1}`
    detail = `${low}–${hi} · steps ${lp.padPage * 8 + 1}–${lp.padPage * 8 + 8}`
  }
  const state =
    mode === "setlist"
      ? playing
        ? "● playing"
        : "○ setlist"
      : playing
        ? mode === "notes" && fn === "none"
          ? "● capture"
          : "● playing"
        : "○ stopped"
  return { title: padTitle(fn, mode), detail, state }
}

export const padHint = (mode: PadMode, fn: MixFn): string => {
  if (fn === "volume") return "Volume: tap a pad — column = track, height = level"
  if (fn === "pan") return "Pan: rows = tracks, column = balance (left → right)"
  if (fn === "stop") return "Stop Clip: bottom row stops that track"
  if (fn === "mute") return "Mute: bottom row toggles mute per track"
  if (fn === "solo") return "Solo: bottom row toggles solo per track"
  if (fn === "arm") return "Record Arm: bottom row arms that deck for the pads"
  if (mode === "setlist") return "tap slot = recall item · ▲▼ setlist page · ◄► prev/next"
  if (mode === "stepper") return "tap = toggle step · ▲▼ step page · ◄► track · Capture = play"
  if (mode === "notes") return "pads play the armed deck · ▲▼ octave · ◄► key · Capture = play + record"
  return "tap = toggle note (pitch × step) · ▲▼ pitch window · ◄► page"
}

export const surfaceLabel = (surface: Surface): string => (surface === "pads" ? "pads" : "keys")

export const armedDeckOf = (decks: ReadonlyArray<Deck>, lp: LpState): Deck | null =>
  decks.find((d) => d.id === lp.armedDeck) ?? null
