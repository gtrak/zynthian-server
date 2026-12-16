// Pure scene derivation for the surface canvas Mount.

import { Schema } from "effect"
import type { AppModel } from "../domain/model.js"
import { LpState as LpStateSchema, Surface as SurfaceSchema } from "../domain/model.js"
import { decksOf } from "./decks.js"

export const SceneDeck = Schema.Struct({ id: Schema.Int, title: Schema.String })
export type SceneDeck = typeof SceneDeck.Type

export const SurfaceScene = Schema.Struct({
  surface: SurfaceSchema,
  octave: Schema.Number,
  activeUi: Schema.Array(Schema.Number),
  activeHw: Schema.Array(Schema.Number),
  lp: LpStateSchema,
  decks: Schema.Array(SceneDeck),
  seqPlaying: Schema.Boolean,
  seqLength: Schema.Number,
})
export type SurfaceScene = typeof SurfaceScene.Type

export const surfaceScene = (model: AppModel): SurfaceScene => ({
  surface: model.surface,
  octave: model.octave,
  activeUi: [...model.keyboard.activeUi],
  activeHw: [...model.keyboard.activeHw],
  lp: model.lp,
  decks: decksOf(model).map((d) => ({ id: d.id, title: d.title || `Deck ${d.id}` })),
  seqPlaying: model.seq.playing,
  seqLength: model.seq.length,
})

