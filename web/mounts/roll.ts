// Pointer-drag and wheel tracking for the piano-roll grid.  Rendered cells
// listen for pointerdown/up, but touch pointers are implicitly captured by the
// cell where the press began, so pointerenter on neighbouring cells never
// fires.  This mount listens to bubbling pointermove on the grid and resolves
// the grid cell under the pointer (skipping note overlays via elementsFromPoint),
// emitting a Cell event for every move cell (mouse, pen and touch).  It also
// captures ctrl/meta+wheel (including trackpad pinch, which browsers report as
// ctrlKey wheel) and emits Zoom steps without letting the browser page-zoom.
// The reducer dispatches Cell events by the active drag mode and ignores stale
// pointers.

import { Effect, Queue, Schema, Stream } from "effect"
import { Component, Mount } from "effect/ui"
import { AppMessage } from "../domain/messages.js"

export interface RollCellEvent {
  readonly _tag: "Cell"
  readonly pointerId: number
  readonly deckId: number
  readonly step: number
  readonly note: number
}

export interface RollZoomEvent {
  readonly _tag: "Zoom"
  readonly delta: number
}

export type RollEvent = RollCellEvent | RollZoomEvent

export const rollEventToMessage = (event: RollEvent): AppMessage =>
  event._tag === "Zoom"
    ? AppMessage.ClickedSeqRollZoom({ delta: event.delta })
    : AppMessage.SeqRollDragEnter({
        deckId: event.deckId,
        step: event.step,
        note: event.note,
        pointerId: event.pointerId,
      })

/** Normalize one wheel event into whole zoom steps (smooth trackpad events
 * accumulate until they reach the threshold). Returns delta 0 while below it. */
export const wheelZoomStep = (
  deltaY: number,
  deltaMode: number,
  accumulated: number,
  threshold = 20,
): { readonly delta: number; readonly accumulated: number } => {
  const unit = deltaMode === 1 ? 33 : deltaMode === 2 ? 100 : 1
  const next = accumulated + deltaY * unit
  if (!Number.isFinite(next)) return { delta: 0, accumulated: 0 }
  if (Math.abs(next) < threshold) return { delta: 0, accumulated: next }
  return { delta: next < 0 ? 1 : -1, accumulated: 0 }
}

export const RollDragMount = Mount.makeStream(
  "RollDrag",
  { args: { deckId: Schema.Int } },
  (container: HTMLElement, { deckId }, changes) =>
    Stream.callback<RollEvent>(
      Effect.fnUntraced(function*(queue) {
        let currentDeck = deckId
        let zoomAccum = 0
        const onMove = (e: PointerEvent): void => {
          // Hover with no button pressed (mouse/pen) is not a drag; touch
          // pointers report buttons=1 while in contact, but don't rely on it.
          if (e.pointerType !== "touch" && e.buttons === 0) return
          const stack = document.elementsFromPoint(e.clientX, e.clientY)
          let cell: HTMLElement | null = null
          for (const el of stack) {
            const hit = el.closest(".roll-cell, .roll-ruler-cell")
            if (hit instanceof HTMLElement) {
              cell = hit
              break
            }
          }
          if (cell === null) return
          const step = Number(cell.dataset.step)
          const isRuler = cell.classList.contains("roll-ruler-cell")
          const note = isRuler ? 0 : Number(cell.dataset.note)
          if (!Number.isInteger(step) || !Number.isInteger(note)) return
          Queue.offerUnsafe(queue, {
            _tag: "Cell",
            pointerId: e.pointerId,
            deckId: currentDeck,
            step,
            note,
          })
        }
        const onWheel = (e: WheelEvent): void => {
          if (!e.ctrlKey && !e.metaKey) return
          e.preventDefault()
          const step = wheelZoomStep(e.deltaY, e.deltaMode, zoomAccum)
          zoomAccum = step.accumulated
          if (step.delta === 0) return
          Queue.offerUnsafe(queue, { _tag: "Zoom", delta: step.delta })
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            container.addEventListener("pointermove", onMove)
            container.addEventListener("wheel", onWheel, { passive: false })
          }),
          () =>
            Effect.sync(() => {
              container.removeEventListener("pointermove", onMove)
              container.removeEventListener("wheel", onWheel)
            }),
        )
        yield* Stream.runForEach(changes, ({ deckId: next }) =>
          Effect.sync(() => {
            currentDeck = next
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)


/** Smooth client-side playhead overlay.  Tracks the engine transport clock
 * completely client-side between sparse server sync polls; the mount reads
 * the rendered step columns so it stays aligned through scrolling and zoom. */
export const SeqPlayheadMount = Mount.make(
  "SeqPlayhead",
  {
    args: {
      playing: Schema.Boolean,
      anchorStep: Schema.Number,
      anchorAtMs: Schema.Number,
      stepMs: Schema.Number,
      length: Schema.Int,
    },
  },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function*() {
      let cfg = initial
      const render = (now: number): void => {
        if (!cfg.playing) {
          node.style.opacity = "0"
          return
        }
        const grid = node.parentElement
        if (grid === null) return
        const sample = grid.querySelector('[data-step="0"]')
        if (!(sample instanceof HTMLElement)) return
        const next = grid.querySelector('[data-step="1"]')
        const gridRect = grid.getBoundingClientRect()
        const r0 = sample.getBoundingClientRect()
        const r1 = next instanceof HTMLElement ? next.getBoundingClientRect() : null
        const x0 = r0.left - gridRect.left
        const stride = r1 !== null ? r1.left - r0.left : r0.width + 2
        const len = cfg.length > 0 ? cfg.length : 1
        const stepMs = cfg.stepMs > 0 && Number.isFinite(cfg.stepMs) ? cfg.stepMs : 125
        const raw = cfg.anchorStep + (now - cfg.anchorAtMs) / stepMs
        const wrapped = ((raw % len) + len) % len
        node.style.opacity = "1"
        node.style.transform = `translateX(${x0 + wrapped * stride}px)`
      }
      let raf = 0
      const tick = (now: number): void => {
        render(now)
        raf = requestAnimationFrame(tick)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          raf = requestAnimationFrame(tick)
          return () => cancelAnimationFrame(raf)
        }),
        (stop) => Effect.sync(stop),
      )
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          cfg = next
          render(typeof performance !== "undefined" ? performance.now() : 0)
        }),
      ).pipe(Effect.forkScoped)
      yield* Effect.never
      return Component.noop
    }),
)
