// Pointer-drag tracking for the piano-roll grid.  Rendered cells listen for
// pointerdown/up, but touch pointers are implicitly captured by the cell where
// the press began, so pointerenter on neighbouring cells never fires.  This
// mount listens to bubbling pointermove on the grid and resolves the cell under
// the pointer with elementFromPoint, emitting SeqRollDragEnter for every move
// cell (mouse, pen and touch).  The reducer ignores events when no drag is
// active or the pointer/deck does not match.

import { Effect, Queue, Schema, Stream } from "effect"
import { Mount } from "effect/ui"
import { AppMessage } from "../domain/messages.js"

export const RollDragEvent = Schema.Struct({
  pointerId: Schema.Int,
  deckId: Schema.Int,
  step: Schema.Int,
  note: Schema.Int,
})
export type RollDragEvent = typeof RollDragEvent.Type

export const rollDragEventToMessage = (event: RollDragEvent): AppMessage =>
  AppMessage.SeqRollDragEnter({
    deckId: event.deckId,
    step: event.step,
    note: event.note,
    pointerId: event.pointerId,
  })

export const RollDragMount = Mount.makeStream(
  "RollDrag",
  { args: { deckId: Schema.Int } },
  (container: HTMLElement, { deckId }, changes) =>
    Stream.callback<RollDragEvent>(
      Effect.fnUntraced(function*(queue) {
        let currentDeck = deckId
        const onMove = (e: PointerEvent): void => {
          // Hover with no button pressed (mouse/pen) is not a drag; touch
          // pointers report buttons=1 while in contact, but don't rely on it.
          if (e.pointerType !== "touch" && e.buttons === 0) return
          const hit = document.elementFromPoint(e.clientX, e.clientY)
          const cell = hit instanceof Element ? hit.closest(".roll-cell") : null
          if (!(cell instanceof HTMLElement)) return
          const step = Number(cell.dataset.step)
          const note = Number(cell.dataset.note)
          if (!Number.isInteger(step) || !Number.isInteger(note)) return
          Queue.offerUnsafe(queue, {
            pointerId: e.pointerId,
            deckId: currentDeck,
            step,
            note,
          })
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => container.addEventListener("pointermove", onMove)),
          () => Effect.sync(() => container.removeEventListener("pointermove", onMove)),
        )
        yield* Stream.runForEach(changes, ({ deckId: next }) =>
          Effect.sync(() => {
            currentDeck = next
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)
