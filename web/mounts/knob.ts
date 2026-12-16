// Canvas knob face mount (pure data in, pixels out).

import { Effect, Schema, Stream } from "effect"
import { Component, Mount } from "effect/ui"
import { clamp } from "../core/pitch.js"

export const KnobArgs = Schema.Struct({
  value: Schema.Number,
  min: Schema.Number,
  max: Schema.Number,
  toggle: Schema.Boolean,
})
export type KnobArgs = typeof KnobArgs.Type

const drawKnob = (canvas: HTMLCanvasElement, args: KnobArgs): void => {
  const ctx = canvas.getContext("2d")
  if (ctx === null) return
  const span = args.max - args.min
  const n = args.toggle ? (args.value ? 1 : 0) : span > 0 ? clamp((args.value - args.min) / span, 0, 1) : 0
  ctx.clearRect(0, 0, 48, 48)
  ctx.lineWidth = 5
  ctx.strokeStyle = "#2e3648"
  ctx.beginPath()
  ctx.arc(24, 24, 17, Math.PI * 0.75, Math.PI * 2.25)
  ctx.stroke()
  ctx.strokeStyle = "#5fd0c7"
  ctx.beginPath()
  ctx.arc(24, 24, 17, Math.PI * 0.75, Math.PI * 0.75 + Math.PI * 1.5 * n)
  ctx.stroke()
  const a = Math.PI * 0.75 + Math.PI * 1.5 * n
  ctx.strokeStyle = "#e8ecf4"
  ctx.beginPath()
  ctx.moveTo(24 + Math.cos(a) * 7, 24 + Math.sin(a) * 7)
  ctx.lineTo(24 + Math.cos(a) * 15, 24 + Math.sin(a) * 15)
  ctx.stroke()
}

export const KnobDraw = Mount.make(
  "KnobDraw",
  { args: { knob: KnobArgs } },
  (canvas: HTMLCanvasElement, { knob }, changes) =>
    Effect.gen(function*() {
      yield* Effect.sync(() => drawKnob(canvas, knob))
      yield* Stream.runForEach(changes, ({ knob: next }) => Effect.sync(() => drawKnob(canvas, next)))
      return Component.noop
    }),
)
