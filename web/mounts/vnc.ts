// Canvas mount for the built-in VNC pane. WS + canvas + input listeners live
// in this Effect-managed mount; protocol parsing is pure in `core/vnc.ts`.

import { Effect, Queue, Stream } from "effect"
import { Mount } from "effect/ui"
import type { VncStatus } from "../domain/model.js"
import {
  initialVncState,
  decodeVnc,
  keysymFor,
  keyEvent,
  pointerEvent,
  type VncDecoderState,
  type VncFrameBuffer,
} from "../core/vnc.js"

export type VncMountEvent = { readonly _tag: "Status"; readonly status: VncStatus }

export const VncCanvasMount = Mount.makeStream(
  "VncCanvas",
  {},
  (canvas: HTMLCanvasElement) =>
    Stream.callback<VncMountEvent>(
      Effect.fnUntraced(function*(queue) {
        const ctx = canvas.getContext("2d")
        if (ctx === null) return
        let disposed = false
        let state: VncDecoderState = initialVncState()
        let fb: VncFrameBuffer | null = null
        let mask = 0
        const emit = (status: VncStatus): void => {
          if (!disposed) Queue.offerUnsafe(queue, { _tag: "Status", status })
        }
        emit({ _tag: "Connecting" })

        const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
        const ws = new WebSocket(`${proto}//${window.location.host}/ws/vnc`)
        ws.binaryType = "arraybuffer"
        let opened = false

        const send = (bytes: Uint8Array): void => {
          if (ws.readyState === 1) {
            try {
              ws.send(bytes)
            } catch {
              /* closing */
            }
          }
        }

        const pos = (e: PointerEvent | WheelEvent): { x: number; y: number } => {
          const r = canvas.getBoundingClientRect()
          const w = fb?.width ?? 0
          const h = fb?.height ?? 0
          const x = Math.max(0, Math.min(w - 1, Math.round(((e.clientX - r.left) * w) / Math.max(1, r.width))))
          const y = Math.max(0, Math.min(h - 1, Math.round(((e.clientY - r.top) * h) / Math.max(1, r.height))))
          return { x, y }
        }
        const sendPointer = (x: number, y: number): void => send(pointerEvent(mask, x, y))
        const buttonMask = (e: PointerEvent): number =>
          e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0

        const onPointerDown = (e: PointerEvent): void => {
          try {
            canvas.setPointerCapture(e.pointerId)
          } catch {
            /* capture unavailable */
          }
          const p = pos(e)
          mask = buttonMask(e)
          sendPointer(p.x, p.y)
          e.preventDefault()
        }
        const onPointerMove = (e: PointerEvent): void => {
          if (disposed) return
          const p = pos(e)
          sendPointer(p.x, p.y)
        }
        const onPointerUp = (e: PointerEvent): void => {
          const p = pos(e)
          mask = 0
          sendPointer(p.x, p.y)
        }
        const onWheel = (e: WheelEvent): void => {
          const p = pos(e)
          mask = e.deltaY < 0 ? 8 : 16
          sendPointer(p.x, p.y)
          mask = 0
          e.preventDefault()
        }
        const onContext = (e: Event): void => e.preventDefault()
        const onKey = (e: KeyboardEvent): void => {
          if (disposed) return
          const t = e.target
          if (t instanceof Element && t.matches("input, textarea, select")) return
          const sym = keysymFor(e.key)
          if (sym === 0) return
          send(keyEvent(e.type === "keydown", sym))
          e.preventDefault()
        }

        const applyEvents = (events: ReadonlyArray<import("../core/vnc.js").VncEvent>): void => {
          for (const ev of events) {
            if (ev._tag === "Send") send(ev.bytes)
            else if (ev._tag === "Framebuffer") {
              fb = ev.fb
              canvas.width = ev.fb.width
              canvas.height = ev.fb.height
              ctx.fillStyle = "#000"
              ctx.fillRect(0, 0, ev.fb.width, ev.fb.height)
              if (!opened) {
                opened = true
                emit({ _tag: "Connected" })
              }
            } else if (ev._tag === "RawRect") {
              try {
                const img = new ImageData(
                  new Uint8ClampedArray(ev.rgba.buffer as ArrayBuffer, ev.rgba.byteOffset, ev.rgba.byteLength),
                  ev.width,
                  ev.height,
                )
                ctx.putImageData(img, ev.x, ev.y)
              } catch {
                /* invalid rect */
              }
            } else if (ev._tag === "CopyRect") {
              try {
                ctx.drawImage(canvas, ev.srcX, ev.srcY, ev.width, ev.height, ev.x, ev.y, ev.width, ev.height)
              } catch {
                /* source not ready */
              }
            }
          }
        }

        ws.onmessage = (ev: MessageEvent) => {
          if (disposed) return
          if (typeof ev.data === "string") {
            try {
              const parsed = JSON.parse(ev.data) as { readonly vnc_error?: unknown }
              if (typeof parsed.vnc_error === "string") {
                emit({ _tag: "Failed", message: parsed.vnc_error })
              }
            } catch {
              /* ignore text */
            }
            return
          }
          if (!(ev.data instanceof ArrayBuffer)) return
          const result = decodeVnc(state, new Uint8Array(ev.data))
          state = result.state
          applyEvents(result.events)
          if (state.phase === "failed") {
            emit({ _tag: "Failed", message: state.error })
            try {
              ws.close()
            } catch {
              /* closing */
            }
          }
        }
        ws.onerror = () => {
          if (!disposed) emit({ _tag: "Failed", message: "VNC connection error" })
        }
        ws.onclose = () => {
          if (!disposed && state.phase !== "failed") {
            emit({ _tag: "Failed", message: "VNC connection closed" })
          }
        }

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            canvas.addEventListener("pointerdown", onPointerDown)
            canvas.addEventListener("pointermove", onPointerMove)
            canvas.addEventListener("pointerup", onPointerUp)
            canvas.addEventListener("pointercancel", onPointerUp)
            canvas.addEventListener("contextmenu", onContext)
            canvas.addEventListener("wheel", onWheel, { passive: false })
            document.addEventListener("keydown", onKey)
            document.addEventListener("keyup", onKey)
          }),
          () =>
            Effect.sync(() => {
              disposed = true
              ws.onopen = null
              ws.onmessage = null
              ws.onerror = null
              ws.onclose = null
              try {
                ws.close()
              } catch {
                /* already closed */
              }
              canvas.removeEventListener("pointerdown", onPointerDown)
              canvas.removeEventListener("pointermove", onPointerMove)
              canvas.removeEventListener("pointerup", onPointerUp)
              canvas.removeEventListener("pointercancel", onPointerUp)
              canvas.removeEventListener("contextmenu", onContext)
              canvas.removeEventListener("wheel", onWheel)
              document.removeEventListener("keydown", onKey)
              document.removeEventListener("keyup", onKey)
            }),
        )
      }),
    ),
)
