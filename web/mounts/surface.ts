// Canvas mount for the keys / Launchpad mirror surface. The mount only draws
// the pure SurfaceScene and reports raw pointer coordinates + sizes; hit tests
// and MIDI intent live in the pure reducer.

import { Effect, Queue, Stream } from "effect"
import { Mount } from "effect/ui"
import type { AppMessage } from "../domain/messages.js"
import { AppMessage as AppMessageSchema } from "../domain/messages.js"
import type { SurfaceScene } from "../core/surface.js"
import { SurfaceScene as SurfaceSceneSchema } from "../core/surface.js"
import { effectiveCanvasSize, padGeom, rightCenter, topCenter } from "../core/canvas.js"
import { isWhite, padNote as scalePadNote } from "../core/pitch.js"
import { NOTE_NAMES } from "../domain/model.js"
import {
  LPX,
  PAL_HEX,
  RIGHT_CAPTION,
  RIGHT_LABEL,
  TOP_CAPTION,
  TOP_LABEL,
  deckColour,
  isPlayheadCell,
  padHint,
  padsHeaderText,
  setlistSlotIndex,
} from "../core/launchpad.js"

type MountEvent =
  | { readonly _tag: "Resized"; readonly width: number; readonly height: number }
  | {
      readonly _tag: "PointerDown"
      readonly pointerId: number
      readonly x: number
      readonly y: number
      readonly atMs: number
    }
  | {
      readonly _tag: "PointerMove"
      readonly pointerId: number
      readonly x: number
      readonly y: number
      readonly atMs: number
    }
  | { readonly _tag: "PointerUp"; readonly pointerId: number; readonly atMs: number }
  | { readonly _tag: "PointerCancel"; readonly pointerId: number; readonly atMs: number }

const drawRound = (
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  pal: number,
  label: string,
): void => {
  const lit = pal !== LPX.off
  ctx.beginPath()
  ctx.arc(cx, cy, r, 0, Math.PI * 2)
  if (lit) {
    ctx.fillStyle = PAL_HEX[pal] ?? "#232b3a"
    ctx.shadowColor = pal === LPX.dim ? "transparent" : (PAL_HEX[pal] ?? "transparent")
    ctx.shadowBlur = pal === LPX.dim ? 0 : 10
  } else {
    ctx.fillStyle = "#151a24"
    ctx.shadowBlur = 0
  }
  ctx.fill()
  ctx.shadowBlur = 0
  ctx.lineWidth = 1
  ctx.strokeStyle = lit ? "#3d5a5f" : "#262d3b"
  ctx.stroke()
  if (label) {
    const bright = pal !== LPX.dim && pal !== LPX.off
    ctx.fillStyle = bright ? "#07171a" : "#8a94a6"
    ctx.font = `${Math.max(7, Math.round(r * 0.78))}px system-ui`
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(label, cx, cy + 0.5)
    ctx.textAlign = "left"
    ctx.textBaseline = "alphabetic"
  }
}

const drawPads = (ctx: CanvasRenderingContext2D, w: number, h: number, scene: SurfaceScene): void => {
  const lp = scene.lp
  const mode = lp.padMode
  const fn = lp.mixFn
  const ds = scene.decks
  const { p, ox, oy, r, gridY } = padGeom(w, h)
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = "#0b0e14"
  ctx.fillRect(0, 0, w, h)

  const right = w - 12
  const armed = ds.find((d) => d.id === lp.armedDeck)
  const armedTitle = armed?.title ?? lp.armedTitle
  const header = padsHeaderText(
    lp,
    fn,
    mode,
    scene.seqPlaying,
    armedTitle ?? null,
  )
  const stateTxt = header.state
  ctx.textAlign = "right"
  ctx.font = "11px system-ui"
  ctx.fillStyle = scene.seqPlaying ? "#ffb454" : "#5b6577"
  ctx.fillText(stateTxt, right, 15)
  const sw = ctx.measureText(stateTxt).width
  ctx.fillStyle = "#95a0b4"
  ctx.fillText(header.detail, right - sw - 14, 15)
  const cw = ctx.measureText(header.detail).width
  ctx.textAlign = "left"
  ctx.font = "600 12px system-ui"
  ctx.fillStyle = "#e8ecf4"
  ctx.fillText(header.title, ox, 15)
  const tw = ctx.measureText(header.title).width
  ctx.font = "11px system-ui"
  ctx.fillStyle = "#7d879a"
  const room = right - (ox + tw + 14) - sw - 14 - cw - 14
  if (room > 60) {
    const dn = armedTitle ?? lp.armedTitle ?? ""
    if (dn) ctx.fillText(dn.length * 6.4 > room ? `${dn.slice(0, Math.max(3, Math.floor(room / 6.4) - 1))}…` : dn, ox + tw + 10, 15)
  }

  const top = (i: number): number => lp.leds.top[i] ?? 0
  const rightLed = (i: number): number => lp.leds.right[i] ?? 0
  const gridLed = (i: number): number => lp.leds.grid[i] ?? 0

  for (let t = 0; t < 8; t++) {
    const c = topCenter({ p, ox, oy, r, gridY }, t)
    const pal = top(t)
    if (TOP_CAPTION[t]) {
      const on = pal === LPX.greenBright || pal === LPX.red || pal === LPX.orange
      ctx.fillStyle = on ? "#dfe6f2" : pal === LPX.off ? "#44506a" : "#7d879a"
      const full = TOP_CAPTION[t] ?? ""
      const cap =
        p >= 44
          ? full
          : ({ Session: "Ses", Note: "Note", Custom: "Cust", Capture: "Cap" } as Record<string, string>)[full] ??
            full
      ctx.font = `${Math.max(7, Math.min(10, p * 0.28))}px system-ui`
      ctx.textAlign = "center"
      ctx.fillText(cap, c.cx, c.cy - r - 6)
      ctx.textAlign = "left"
    }
    drawRound(ctx, c.cx, c.cy, r, pal, TOP_LABEL[t] ?? "")
  }
  for (let q = 0; q < 8; q++) {
    const c = rightCenter({ p, ox, oy, r, gridY }, q)
    const pal = rightLed(q)
    drawRound(ctx, c.cx, c.cy, r, pal, RIGHT_LABEL[q] ?? "")
    ctx.font = `${Math.max(7, Math.min(10, p * 0.28))}px system-ui`
    ctx.fillStyle = pal === LPX.greenBright ? "#dfe6f2" : pal === LPX.off ? "#44506a" : "#7d879a"
    ctx.fillText(RIGHT_CAPTION[q] ?? "", c.cx + r + Math.max(4, p * 0.18), c.cy + 3.5)
  }

  const inset = Math.max(2, p * 0.075)
  const rad = Math.max(2, p * 0.12)
  for (let i = 0; i < 64; i++) {
    const col = i % 8
    const row = Math.floor(i / 8)
    const x = ox + col * p + inset
    const y = gridY + (7 - row) * p + inset
    const size = p - inset * 2
    const pal = gridLed(i)
    let fill = PAL_HEX[pal] ?? "#141a25"
    if (pal === 0) {
      if (mode === "roll" || mode === "notes") {
        if (mode === "notes") fill = i % 8 === 0 ? "#1b2334" : "#141a25"
        else fill = isWhite(lp.rollBase + row) ? "#1a2130" : "#12171f"
      } else if (mode === "setlist") {
        const item = lp.setlistItems[setlistSlotIndex(lp, i)]
        fill = item !== undefined ? "#121a28" : "#0d1119"
      } else {
        fill = ds[col] !== undefined ? "#121a28" : "#0d1119"
      }
    }
    ctx.beginPath()
    if (ctx.roundRect) ctx.roundRect(x, y, size, size, rad)
    else ctx.rect(x, y, size, size)
    ctx.fillStyle = fill
    const bright = pal !== 0 && pal !== LPX.dim
    ctx.shadowColor = bright ? fill : "transparent"
    ctx.shadowBlur = bright ? Math.max(4, p * 0.22) : 0
    ctx.fill()
    ctx.shadowBlur = 0
    if (isPlayheadCell(lp, i)) {
      ctx.lineWidth = 1.5
      ctx.strokeStyle = "#ffb454"
      ctx.stroke()
    } else if (bright) {
      ctx.lineWidth = 1
      ctx.strokeStyle = "rgba(255,255,255,.18)"
      ctx.stroke()
    }
    if (mode === "setlist") {
      const item = lp.setlistItems[setlistSlotIndex(lp, i)]
      if (item !== undefined) {
        ctx.fillStyle = bright ? "#07171a" : "#8a94a6"
        ctx.font = `${Math.max(7, Math.round(p * 0.2))}px system-ui`
        const label = item.title.length > 6 ? `${item.title.slice(0, 5)}…` : item.title
        ctx.fillText(label, x + 3, y + size - 4)
      }
    } else if (mode === "roll" && fn === "none" && col === 0) {
      const pitch = Math.min(127, lp.rollBase + row)
      ctx.fillStyle = pal ? "#07171a" : "#5b6577"
      ctx.font = `${Math.max(8, Math.round(p * 0.24))}px system-ui`
      ctx.fillText(`${NOTE_NAMES[pitch % 12] ?? "C"}${Math.floor(pitch / 12) - 1}`, x + 3, y + size - 4)
    } else if (mode === "notes" && fn === "none" && bright) {
      const n = scalePadNote(i, lp.scale, lp.root, lp.octave)
      ctx.fillStyle = "#07171a"
      ctx.font = `${Math.max(8, Math.round(p * 0.22))}px system-ui`
      ctx.fillText(`${NOTE_NAMES[n % 12] ?? "C"}${Math.floor(n / 12) - 1}`, x + 4, y + size - 4)
    } else if ((fn === "stop" || fn === "mute" || fn === "solo" || fn === "arm") && row === 0) {
      const d = ds[col]
      if (d) {
        ctx.fillStyle = bright ? "#07171a" : "#8a94a6"
        ctx.font = `${Math.max(7, Math.round(p * 0.2))}px system-ui`
        ctx.fillText(d.title.slice(0, 6), x + 3, y + size - 4)
      }
    }
  }

  if (fn === "none" && (mode === "stepper" || mode === "roll")) {
    ctx.fillStyle = "#4f5a6d"
    ctx.font = "9px system-ui"
    ctx.textAlign = "right"
    for (let row = 0; row < 8; row++) {
      const st = lp.padPage * 8 + row
      if (st >= scene.seqLength) continue
      ctx.fillText(String(st + 1), ox - 6, gridY + (7 - row) * p + p / 2 + 3)
    }
    ctx.textAlign = "left"
  }

  ctx.font = "10px system-ui"
  if (ds.length > 0 && (mode === "stepper" || fn !== "none")) {
    let x = ox
    for (let c = 0; c < Math.min(8, ds.length); c++) {
      const d = ds[c]
      if (d === undefined) break
      ctx.fillStyle = deckColour(c).hex
      ctx.fillRect(x, h - 26, 7, 7)
      ctx.fillStyle = d.id === lp.armedDeck ? "#cfd7e6" : "#7d879a"
      const label = d.title.slice(0, 14)
      ctx.fillText(label, x + 11, h - 19)
      x += ctx.measureText(label).width + 24
      if (x > right - 60) break
    }
  }
  const hint = padHint(mode, fn)
  let hintPx = 10
  ctx.font = `${hintPx}px system-ui`
  const hintAvail = w - ox - 8
  const hintWidth = ctx.measureText(hint).width
  if (hintWidth > hintAvail) {
    hintPx = Math.max(7, Math.floor((hintPx * hintAvail) / hintWidth))
    ctx.font = `${hintPx}px system-ui`
  }
  ctx.fillStyle = "#5b6577"
  ctx.fillText(hint, ox, h - 4)
}

const drawSurface = (canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, scene: SurfaceScene): void => {
  const rect = canvas.getBoundingClientRect()
  const size = effectiveCanvasSize(rect.width, rect.height)
  const dpr = window.devicePixelRatio || 1
  const pixelW = Math.max(1, Math.round(size.width * dpr))
  const pixelH = Math.max(1, Math.round(size.height * dpr))
  if (canvas.width !== pixelW) canvas.width = pixelW
  if (canvas.height !== pixelH) canvas.height = pixelH
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  const { width: w, height: h } = size
  if (scene.surface === "pads") {
    drawPads(ctx, w, h, scene)
    return
  }
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = "#10131a"
  ctx.fillRect(0, 0, w, h)
  const base = scene.octave
  const end = base + Math.round(2.5 * 12)
  const whites: number[] = []
  for (let n = base; n <= end; n++) if (isWhite(n)) whites.push(n)
  const kw = w / Math.max(1, whites.length)
  const pos = new Map<number, { readonly x: number; readonly w: number; readonly black: boolean }>()
  whites.forEach((n, i) => pos.set(n, { x: i * kw, w: kw, black: false }))
  for (let n = base; n <= end; n++) {
    if (isWhite(n)) continue
    const left = pos.get(n - 1)
    if (left === undefined) continue
    const bw = kw * 0.62
    pos.set(n, { x: left.x + left.w - bw / 2, w: bw, black: true })
  }
  const activeUi = new Set(scene.activeUi)
  const activeHw = new Set(scene.activeHw)
  for (const [n, g] of pos) {
    if (g.black) continue
    const on = activeUi.has(n) || activeHw.has(n)
    ctx.fillStyle = on ? "#5fd0c7" : "#e8ecf4"
    ctx.fillRect(g.x + 1, 4, g.w - 2, h - 8)
    ctx.strokeStyle = "#9aa4b5"
    ctx.lineWidth = 1
    ctx.strokeRect(g.x + 0.5, 4.5, g.w - 1, h - 9)
  }
  for (const [n, g] of pos) {
    if (!g.black) continue
    const on = activeUi.has(n) || activeHw.has(n)
    ctx.fillStyle = on ? "#2f8f88" : "#1b1f29"
    ctx.fillRect(g.x, 4, g.w, h * 0.62)
  }
  ctx.fillStyle = "#6b7385"
  ctx.font = "10px system-ui"
  for (const [n, g] of pos) {
    if (!g.black && n % 12 === 0) ctx.fillText(`C${Math.floor(n / 12) - 1}`, g.x + 4, h - 8)
  }
}

export const SurfaceCanvasMount = Mount.makeStream(
  "SurfaceCanvas",
  { args: { scene: SurfaceSceneSchema } },
  (canvas: HTMLCanvasElement, { scene }, changes) =>
    Stream.callback<MountEvent>(
      Effect.fnUntraced(function*(queue) {
        const ctx = canvas.getContext("2d")
        if (ctx === null) return
        let lastScene = scene
        let lastW = -1
        let lastH = -1
        const local = (e: PointerEvent): { x: number; y: number } => {
          const r = canvas.getBoundingClientRect()
          return { x: e.clientX - r.left, y: e.clientY - r.top }
        }
        const eventAtMs = (e: Event): number => {
          const now = typeof performance !== "undefined" ? performance.now() : 0
          return Number.isFinite(e.timeStamp) && Math.abs(e.timeStamp - now) < 1000 ? e.timeStamp : now
        }
        const emitSize = (): void => {
          const r = canvas.getBoundingClientRect()
          const size = effectiveCanvasSize(r.width, r.height)
          if (size.width !== lastW || size.height !== lastH) {
            lastW = size.width
            lastH = size.height
            Queue.offerUnsafe(queue, { _tag: "Resized", width: size.width, height: size.height })
          }
        }
        const draw = (): void => {
          try {
            drawSurface(canvas, ctx, lastScene)
          } catch (e) {
            console.warn("surface draw failed", e)
          }
        }
        const onDown = (e: PointerEvent): void => {
          const p = local(e)
          try {
            canvas.setPointerCapture(e.pointerId)
          } catch {
            /* capture unavailable */
          }
          Queue.offerUnsafe(queue, {
            _tag: "PointerDown",
            pointerId: e.pointerId,
            x: p.x,
            y: p.y,
            atMs: eventAtMs(e),
          })
          e.preventDefault()
        }
        const onMove = (e: PointerEvent): void => {
          const p = local(e)
          Queue.offerUnsafe(queue, {
            _tag: "PointerMove",
            pointerId: e.pointerId,
            x: p.x,
            y: p.y,
            atMs: eventAtMs(e),
          })
        }
        const onUp = (e: PointerEvent): void => {
          Queue.offerUnsafe(queue, {
            _tag: e.type === "pointercancel" ? "PointerCancel" : "PointerUp",
            pointerId: e.pointerId,
            atMs: eventAtMs(e),
          })
        }
        const onContext = (e: Event): void => e.preventDefault()
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            canvas.addEventListener("pointerdown", onDown)
            canvas.addEventListener("pointermove", onMove)
            canvas.addEventListener("pointerup", onUp)
            canvas.addEventListener("pointercancel", onUp)
            canvas.addEventListener("contextmenu", onContext)
          }),
          () =>
            Effect.sync(() => {
              canvas.removeEventListener("pointerdown", onDown)
              canvas.removeEventListener("pointermove", onMove)
              canvas.removeEventListener("pointerup", onUp)
              canvas.removeEventListener("pointercancel", onUp)
              canvas.removeEventListener("contextmenu", onContext)
            }),
        )
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const observer = new ResizeObserver(() => {
              emitSize()
              draw()
            })
            observer.observe(canvas)
            emitSize()
            draw()
            return observer
          }),
          (observer) =>
            Effect.sync(() => {
              observer.disconnect()
            }),
        )
        yield* Stream.runForEach(changes, ({ scene: next }) =>
          Effect.sync(() => {
            lastScene = next
            draw()
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)

export const canvasEventToMessage = (event: MountEvent): AppMessage => {
  switch (event._tag) {
    case "Resized":
      return AppMessageSchema.CanvasResized({ width: event.width, height: event.height })
    case "PointerDown":
      return AppMessageSchema.CanvasPointerDown({
        pointerId: event.pointerId,
        x: event.x,
        y: event.y,
        atMs: event.atMs,
      })
    case "PointerMove":
      return AppMessageSchema.CanvasPointerMove({
        pointerId: event.pointerId,
        x: event.x,
        y: event.y,
        atMs: event.atMs,
      })
    case "PointerUp":
      return AppMessageSchema.CanvasPointerUp({ pointerId: event.pointerId, atMs: event.atMs })
    case "PointerCancel":
      return AppMessageSchema.CanvasPointerCancel({
        pointerId: event.pointerId,
        atMs: event.atMs,
      })
  }
}
