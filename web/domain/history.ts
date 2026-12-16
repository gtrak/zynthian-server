// Shared browser-history vocabulary (kept with the domain so Platform, core
// reducers and tests agree on one shape).

import { Schema } from "effect"
import { SheetKind } from "./model.js"

export const HistorySnapshot = Schema.Struct({
  hash: Schema.String,
  historySheet: Schema.NullOr(SheetKind),
  from: Schema.NullOr(Schema.String),
})
export type HistorySnapshot = typeof HistorySnapshot.Type
