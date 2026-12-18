// Pure canvas geometry and hit testing for the keyboard and Launchpad mirror.
// The browser mount only draws and reports coordinates; every hit decision is
// made here from plain model data.

import type { CanvasSize, Surface } from "../domain/model.js"
import { clamp, isWhite } from "./pitch.js"

export interface KeyGeom {
  readonly note: number
  readonly x: number
  readonly w: number
  readonly black: boolean
}

export interface PadGeom {
  readonly p: number
  readonly ox: number
  readonly oy: number
  readonly r: number
  readonly gridY: number
}

export type SurfaceHit =
  | { readonly _tag: "None" }
  | { readonly _tag: "Key"; readonly note: number; readonly velocity: number }
  | { readonly _tag: "Pad"; readonly index: number }
  | { readonly _tag: "Top"; readonly t: number }
  | { readonly _tag: "Right"; readonly q: number }

export const SURFACE_KEYS_OCTAVES = 2.5
/** Narrow screens trade octave range for touch-sized keys. */
export const SURFACE_KEY_MIN_WHITE_PX = 44
const SURFACE_KEY_MIN_SPAN = 12

/** Effective canvas size used by drawing and hit testing (matches old Keyboard). */
export const effectiveCanvasSize = (cssWidth: number, cssHeight: number): CanvasSize => ({
  width: Math.max(240, Math.round(cssWidth)),
  height: Math.max(120, Math.round(cssHeight)),
})

/** Largest MIDI span (up to 2.5 octaves) whose white keys stay touch-sized. */
export const keyboardSpanForWidth = (octave: number, width: number): number => {
  const maxSpan = Math.round(SURFACE_KEYS_OCTAVES * 12)
  if (!Number.isFinite(width) || width <= 0) return maxSpan
  for (let span = maxSpan; span > SURFACE_KEY_MIN_SPAN; span--) {
    // End on a white key so the rightmost key is never a clipped black sliver.
    if (!isWhite(octave + span)) continue
    let whites = 0
    for (let n = octave; n <= octave + span; n++) if (isWhite(n)) whites++
    if (width / Math.max(1, whites) >= SURFACE_KEY_MIN_WHITE_PX) return span
  }
  return SURFACE_KEY_MIN_SPAN
}

export const keyGeometry = (octave: number, width: number): ReadonlyArray<KeyGeom> => {
  const base = octave
  const end = base + keyboardSpanForWidth(octave, width)
  const whites: number[] = []
  for (let n = base; n <= end; n++) if (isWhite(n)) whites.push(n)
  const kw = width / Math.max(1, whites.length)
  const pos: KeyGeom[] = []
  whites.forEach((n, i) => pos.push({ note: n, x: i * kw, w: kw, black: false }))
  const whiteByNote = new Map(whites.map((n, i) => [n, i * kw]))
  for (let n = base; n <= end; n++) {
    if (isWhite(n)) continue
    const left = whiteByNote.get(n - 1)
    if (left === undefined) continue
    const bw = kw * 0.62
    pos.push({ note: n, x: left + kw - bw / 2, w: bw, black: true })
  }
  return pos
}

export const velocityAt = (y: number, height: number): number =>
  Math.max(24, Math.round(38 + clamp(y / Math.max(1, height), 0, 1) * 89))

export const keyAt = (octave: number, size: CanvasSize, x: number, y: number): number | null => {
  const geom = keyGeometry(octave, size.width)
  for (const g of geom) {
    if (g.black && x >= g.x && x <= g.x + g.w && y <= size.height * 0.62) return g.note
  }
  for (const g of geom) {
    if (!g.black && x >= g.x && x <= g.x + g.w) return g.note
  }
  return null
}

export const padGeom = (width: number, height: number): PadGeom => {
  const head = 34
  const foot = 30
  const m = 6
  const sideL = 16
  const sideR = 62
  const availW = width - m - sideL - sideR
  const p = Math.max(14, Math.min(availW / 9, (height - head - foot - 2 * m) / 9))
  const gw = p * 9
  const ox = Math.max(m + sideL, Math.round((width - gw - sideR + sideL) / 2))
  const oy = Math.round(head + (height - head - foot - gw) / 2)
  return { p, ox, oy, r: p * 0.32, gridY: oy + p }
}

export const padCenter = (geom: PadGeom, i: number): { readonly x: number; readonly y: number; readonly s: number } => ({
  x: geom.ox + (i % 8) * geom.p,
  y: geom.gridY + (7 - Math.floor(i / 8)) * geom.p,
  s: geom.p,
})

export const topCenter = (geom: PadGeom, t: number): { readonly cx: number; readonly cy: number } => ({
  cx: geom.ox + t * geom.p + geom.p / 2,
  cy: geom.oy + geom.p / 2,
})

export const rightCenter = (geom: PadGeom, q: number): { readonly cx: number; readonly cy: number } => ({
  cx: geom.ox + 8.5 * geom.p,
  cy: geom.gridY + (7 - q) * geom.p + geom.p / 2,
})

export const padAt = (geom: PadGeom, x: number, y: number): number | null => {
  const col = Math.floor((x - geom.ox) / geom.p)
  const row = Math.floor((y - geom.gridY) / geom.p)
  if (col < 0 || col > 7 || row < 0 || row > 7) return null
  return (7 - row) * 8 + col
}

export const borderAt = (geom: PadGeom, x: number, y: number): { readonly kind: "top" | "right"; readonly i: number } | null => {
  const rr = geom.r * 1.45
  for (let t = 0; t < 8; t++) {
    const c = topCenter(geom, t)
    if (Math.hypot(x - c.cx, y - c.cy) <= rr) return { kind: "top", i: t }
  }
  for (let q = 0; q < 8; q++) {
    const c = rightCenter(geom, q)
    if (Math.hypot(x - c.cx, y - c.cy) <= rr) return { kind: "right", i: q }
  }
  return null
}

export const rollPitch = (rollBase: number, row: number): number =>
  clamp(rollBase + row, 0, 127)

/** Pure hit test for a pointer coordinate in the surface canvas. */
export const hitSurface = (
  surface: Surface,
  octave: number,
  size: CanvasSize,
  x: number,
  y: number,
): SurfaceHit => {
  if (surface === "pads") {
    const geom = padGeom(size.width, size.height)
    const border = borderAt(geom, x, y)
    if (border !== null) {
      return border.kind === "top"
        ? { _tag: "Top", t: border.i }
        : { _tag: "Right", q: border.i }
    }
    const index = padAt(geom, x, y)
    return index === null ? { _tag: "None" } : { _tag: "Pad", index }
  }
  const note = keyAt(octave, size, x, y)
  return note === null
    ? { _tag: "None" }
    : { _tag: "Key", note, velocity: velocityAt(y, size.height) }
}

/** Knob drag value delta policy (classic vertical drag, Shift = fine). */
export const knobValueDuringDrag = (
  startValue: number,
  min: number,
  max: number,
  toggle: boolean,
  startY: number,
  currentY: number,
  shift: boolean,
): number => {
  const span = max - min
  const dy = (startY - currentY) / (shift ? 600 : 220)
  let v = toggle ? (startValue ? 1 : 0) : startValue + dy * span
  if (toggle) v = dy > 0.05 || (startValue === 0 && dy > -0.2) ? (startValue ? 1 : 0) : 0
  v = clamp(v, min, max)
  return Math.round(v * 1000) / 1000
}

export const keyVelocity = (size: CanvasSize, y: number): number => velocityAt(y, size.height)

