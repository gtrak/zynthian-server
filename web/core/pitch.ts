// Pure pitch/scale helpers shared by the canvas, sequencer and Launchpad mirror.

import { NOTE_NAMES, SCALE_ORDER, type Deck, type ScaleName } from "../domain/model.js"

export const SCALES: Readonly<Record<ScaleName, ReadonlyArray<number>>> = {
  "minor pentatonic": [0, 3, 5, 7, 10],
  "major pentatonic": [0, 2, 4, 7, 9],
  minor: [0, 2, 3, 5, 7, 8, 10],
  major: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
}

export const SCALE_SHORT: Readonly<Record<string, string>> = {
  "minor pentatonic": "mP",
  "major pentatonic": "MP",
  minor: "m",
  major: "M",
  dorian: "D",
  chromatic: "C",
}

export const WHITE_PCS: ReadonlySet<number> = new Set([0, 2, 4, 5, 7, 9, 11])
export const isWhite = (note: number): boolean => WHITE_PCS.has(((note % 12) + 12) % 12)

/** Old web UI default pitch per deck column (stepper writes these on empty cells). */
export const DEFAULT_SEQ_NOTES: ReadonlyArray<number> = [60, 48, 55, 64, 43, 67, 52, 57]

export const DEFAULT_NOTE_VELOCITY = 100
export const DEFAULT_NOTE_DURATION = 1
export const MIN_TEMPO = 30
export const MAX_TEMPO = 300

export const scaleNameOf = (raw: string | null | undefined): ScaleName =>
  (SCALE_ORDER as ReadonlyArray<string>).includes(raw ?? "")
    ? (raw as ScaleName)
    : "minor pentatonic"

export const clamp = (v: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, v))

export const clampNote = (v: number): number => clamp(Math.round(Number.isFinite(v) ? v : 0), 0, 127)

export const noteLabel = (note: number): string => {
  const n = Math.max(0, Math.min(127, Math.round(note)))
  return `${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1}`
}

export const pitchName = (note: number): string => NOTE_NAMES[((note % 12) + 12) % 12] ?? "C"

/** Scale-mapped pitch of Launchpad pad `i` (0 = bottom-left). */
export const padNote = (i: number, scale: string, root: number, octave: number): number => {
  const intervals = SCALES[scale as ScaleName] ?? SCALES["minor pentatonic"]
  const base = octave + root + 12
  const idx = Math.max(0, i)
  return clamp(
    base + 12 * Math.floor(idx / intervals.length) + (intervals[idx % intervals.length] ?? 0),
    0,
    127,
  )
}

/** Keyboard range: 2.5 octaves from the current octave setting. */
export const keyboardEnd = (octave: number): number => octave + Math.round(2.5 * 12)

/** MIDI channel for a deck (0 when unset/invalid, matching the old UI). */
export const deckChannel = (deck: Deck | null | undefined): number =>
  deck !== null && deck !== undefined && deck.midiChan !== null && deck.midiChan >= 0 && deck.midiChan <= 15
    ? deck.midiChan
    : 0

/** Old default pitch for a channel: explicit UI preference, else deck column default. */
export const defaultSeqNote = (
  decks: ReadonlyArray<Deck>,
  prefs: ReadonlyArray<{ readonly chan: number; readonly note: number }>,
  chan: number,
): number => {
  const pref = prefs.find((p) => p.chan === chan)
  if (pref !== undefined) return pref.note
  let idx = decks.findIndex((d) => (typeof d.midiChan === "number" ? d.midiChan : 0) === chan)
  if (idx < 0) idx = chan
  return DEFAULT_SEQ_NOTES[((idx % DEFAULT_SEQ_NOTES.length) + DEFAULT_SEQ_NOTES.length) % DEFAULT_SEQ_NOTES.length] ?? 60
}

/** Parse a user note bound; 0 is a valid value (the old `|| default` bug turned it into 127 for hi). */
export const parseNoteBound = (raw: string, fallback: number): number => {
  const trimmed = raw.trim()
  if (trimmed === "") return fallback
  const n = Number(trimmed)
  if (!Number.isFinite(n)) return fallback
  return clamp(Math.round(n), 0, 127)
}
