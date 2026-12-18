// Pure functional core for the engine-backed sequencer UI. Optimistic edits,
// pending-command reconciliation, row derivation and playhead application are
// all pure transitions returning [nextSeq, requests].

import type {
  Deck,
  SeqArrangementState,
  SeqArrangementView,
  SeqClientHeldNote,
  SeqClock,
  SeqClockAnchor,
  SeqLane,
  SeqModel,
  SeqNoteRef,
  SeqPlayhead,
  SeqRollDrag,
  SeqRollTimeRange,
  SeqSceneSummary,
  SeqState,
  SeqStepNotes,
  SeqNote,
  SeqRecordNote,
  SeqRecordState,
  SeqRecordStatus,
  SeqTiming,
  SeqTimingField,
} from "../domain/model.js"
import type { SeqHistoryKind } from "../domain/messages.js"
import type { SeqNoteEdit, SeqRequest, SeqTimingPatch } from "../domain/commands.js"
import {
  DEFAULT_NOTE_DURATION,
  DEFAULT_NOTE_VELOCITY,
  MAX_TEMPO,
  MIN_TEMPO,
  clamp,
  clampNote,
  deckChannel,
  defaultSeqNote,
} from "./pitch.js"
import { clampRollVelocity, sanitizeRollDuration } from "./prefs.js"

export const SEQ_HINT = "one row per deck — tap steps to build a pattern"
export const SEQ_ROLL_HINT =
  "drag empty cells to paint · drag notes to move / edge to resize · right-click or erase tool removes · gate + velocity set new notes · select + copy/paste · space play/stop · R record"
export const DEFAULT_STEPS = 16

export const notesAt = (lane: SeqLane, step: number): ReadonlyArray<number> =>
  lane.notes.find((n) => n.step === step)?.notes ?? []

/** Sub-step start offset in engine steps, clamped to [0, 1). */
export const noteOffset = (n: { readonly offset?: number | undefined }): number => {
  const raw = n.offset
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0
  return clamp(raw, 0, 0.999)
}

const sameNoteOffset = (
  a: { readonly offset?: number | undefined },
  b: { readonly offset?: number | undefined },
): boolean =>
  Math.abs(noteOffset(a) - noteOffset(b)) < 1e-6

const sortMeta = (meta: ReadonlyArray<SeqNote>): ReadonlyArray<SeqNote> =>
  [...meta].sort(
    (a, b) => a.step - b.step || noteOffset(a) - noteOffset(b) || a.note - b.note,
  )

const groupStepNotes = (meta: ReadonlyArray<SeqNote>): ReadonlyArray<SeqStepNotes> => {
  const byStep = new Map<number, number[]>()
  for (const n of meta) {
    const cur = byStep.get(n.step)
    if (cur === undefined) byStep.set(n.step, [n.note])
    else if (!cur.includes(n.note)) cur.push(n.note)
  }
  const notes: SeqStepNotes[] = []
  for (const [step, pitches] of byStep) {
    notes.push({ step, notes: pitches.slice().sort((a, b) => a - b) })
  }
  return notes.sort((a, b) => a.step - b.step)
}

/** Full note metadata for a lane; legacy lanes without meta derive starts. */
export const seqLaneNotes = (lane: SeqLane): ReadonlyArray<SeqNote> =>
  lane.meta !== undefined
    ? lane.meta
    : lane.notes.flatMap((n) =>
        n.notes.map((note) => ({
          step: n.step,
          note,
          velocity: lane.vel,
          duration: DEFAULT_NOTE_DURATION,
        })),
      )

export const noteSpan = (n: SeqNote): number =>
  Math.max(1, Number.isFinite(n.duration) ? Math.ceil(noteOffset(n) + n.duration) : 1)

/** The note whose start/pitch matches the cell and whose duration covers `step`.
 * When same-pitch notes overlap, a start on this exact step wins, otherwise the
 * latest start covering the step is shown (so a later note stays visible). */
export const noteCovering = (lane: SeqLane, step: number, note: number): SeqNote | null => {
  const covering = seqLaneNotes(lane).filter(
    (n) => n.note === note && n.step <= step && step < n.step + noteSpan(n),
  )
  if (covering.length === 0) return null
  return (
    covering.find((n) => n.step === step) ??
    covering.reduce((latest, n) =>
      n.step + noteOffset(n) > latest.step + noteOffset(latest) ? n : latest,
    )
  )
}

const noteKeyOf = (n: { readonly step: number; readonly note: number }): string =>
  `${n.step}:${n.note}`

const noteRefOf = (n: { readonly step: number; readonly note: number }): SeqNoteRef => ({
  step: n.step,
  note: n.note,
})

const uniqueRefs = (refs: ReadonlyArray<SeqNoteRef>): ReadonlyArray<SeqNoteRef> => {
  const seen = new Set<string>()
  const out: SeqNoteRef[] = []
  for (const ref of refs) {
    const key = noteKeyOf(ref)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ step: ref.step, note: ref.note })
  }
  return out
}

export const rollSelectionHas = (
  selection: ReadonlyArray<SeqNoteRef>,
  ref: { readonly step: number; readonly note: number },
): boolean => selection.some((s) => s.step === ref.step && s.note === ref.note)

const selectedNotesOf = (
  notes: ReadonlyArray<SeqNote>,
  selection: ReadonlyArray<SeqNoteRef>,
): ReadonlyArray<SeqNote> => notes.filter((n) => rollSelectionHas(selection, n))

const laneStepsFor = (lane: SeqLane): number => (lane.steps > 0 ? lane.steps : DEFAULT_STEPS)

/** Note-edit diff between two note lists: removals first, then adds/replacements. */
export const noteEditOpsBetween = (
  before: ReadonlyArray<SeqNote>,
  after: ReadonlyArray<SeqNote>,
): ReadonlyArray<SeqNoteEdit> => {
  const beforeMap = new Map(before.map((n) => [noteKeyOf(n), n]))
  const afterMap = new Map(after.map((n) => [noteKeyOf(n), n]))
  const ops: SeqNoteEdit[] = []
  for (const prev of beforeMap.values()) {
    const next = afterMap.get(noteKeyOf(prev))
    if (
      next === undefined ||
      next.velocity !== prev.velocity ||
      next.duration !== prev.duration ||
      !sameNoteOffset(next, prev)
    ) {
      ops.push({ step: prev.step, note: prev.note, remove: true })
    }
  }
  for (const next of afterMap.values()) {
    const prev = beforeMap.get(noteKeyOf(next))
    if (
      prev === undefined ||
      next.velocity !== prev.velocity ||
      next.duration !== prev.duration ||
      !sameNoteOffset(next, prev)
    ) {
      const offset = noteOffset(next)
      ops.push({
        step: next.step,
        note: next.note,
        velocity: next.velocity,
        duration: next.duration,
        ...(offset > 0 ? { offset } : {}),
      })
    }
  }
  return ops
}

/** Visible step span of a lane's time ruler. */
const rangeOfSteps = (a: number, b: number): SeqRollTimeRange => ({
  start: Math.min(a, b),
  end: Math.max(a, b),
})

const notesOverlappingRange = (
  notes: ReadonlyArray<SeqNote>,
  range: SeqRollTimeRange,
): ReadonlyArray<SeqNoteRef> =>
  notes
    .filter((n) => n.step <= range.end && n.step + noteSpan(n) - 1 >= range.start)
    .map(noteRefOf)

const notesInMarquee = (
  notes: ReadonlyArray<SeqNote>,
  stepA: number,
  stepB: number,
  noteA: number,
  noteB: number,
): ReadonlyArray<SeqNote> => {
  const loStep = Math.min(stepA, stepB)
  const hiStep = Math.max(stepA, stepB)
  const loNote = Math.min(noteA, noteB)
  const hiNote = Math.max(noteA, noteB)
  return notes.filter(
    (n) =>
      n.note >= loNote &&
      n.note <= hiNote &&
      n.step <= hiStep &&
      n.step + noteSpan(n) - 1 >= loStep,
  )
}

const translateNotes = (
  base: ReadonlyArray<SeqNote>,
  selection: ReadonlyArray<SeqNoteRef>,
  dStep: number,
  dNote: number,
): ReadonlyArray<SeqNote> => {
  const selected = new Set(selection.map(noteKeyOf))
  const moved = base
    .filter((n) => selected.has(noteKeyOf(n)))
    .map((n) => ({ ...n, step: n.step + dStep, note: n.note + dNote }))
  const targets = new Set(moved.map(noteKeyOf))
  const others = base.filter((n) => !selected.has(noteKeyOf(n)) && !targets.has(noteKeyOf(n)))
  return sortMeta([...others, ...moved])
}

const clampTranslation = (
  notes: ReadonlyArray<SeqNote>,
  selection: ReadonlyArray<SeqNoteRef>,
  steps: number,
  dStep: number,
  dNote: number,
): { readonly dStep: number; readonly dNote: number } => {
  const selected = selectedNotesOf(notes, selection)
  if (selected.length === 0) return { dStep: 0, dNote: 0 }
  let loStep = Number.NEGATIVE_INFINITY
  let hiStep = Number.POSITIVE_INFINITY
  let loNote = Number.NEGATIVE_INFINITY
  let hiNote = Number.POSITIVE_INFINITY
  for (const n of selected) {
    loStep = Math.max(loStep, -n.step)
    hiStep = Math.min(hiStep, steps - noteSpan(n) - n.step)
    loNote = Math.max(loNote, -n.note)
    hiNote = Math.min(hiNote, 127 - n.note)
  }
  // Never force a move to repair an already-overhanging note: zero is always allowed.
  if (loStep > hiStep) {
    loStep = 0
    hiStep = 0
  } else {
    loStep = Math.min(loStep, 0)
    hiStep = Math.max(hiStep, 0)
  }
  if (loNote > hiNote) {
    loNote = 0
    hiNote = 0
  } else {
    loNote = Math.min(loNote, 0)
    hiNote = Math.max(hiNote, 0)
  }
  return {
    dStep: clamp(Math.round(dStep), loStep, hiStep),
    dNote: clamp(Math.round(dNote), loNote, hiNote),
  }
}

const withLaneMeta = (seq: SeqModel, lane: SeqLane, notes: ReadonlyArray<SeqNote>): SeqModel =>
  upsertLane(seq, withMeta(lane, notes))

/** The note starting at exactly this cell, if any. */
export const noteAt = (lane: SeqLane, step: number, note: number): SeqNote | null =>
  seqLaneNotes(lane).find((n) => n.step === step && n.note === note) ?? null

const withMeta = (lane: SeqLane, meta: ReadonlyArray<SeqNote>): SeqLane => {
  const sorted = sortMeta(meta)
  return { ...lane, notes: groupStepNotes(sorted), meta: sorted }
}

const rollDefaults = (seq: SeqModel): { readonly velocity: number; readonly duration: number } => ({
  velocity: clampRollVelocity(seq.rollVelocity),
  duration: sanitizeRollDuration(seq.rollDuration),
})

export const defaultLane = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  chan: number,
): SeqLane => ({
  chan,
  note: defaultSeqNote(decks, seq.notePrefs, chan),
  vel: DEFAULT_NOTE_VELOCITY,
  steps: 0,
  notes: [],
  meta: [],
})

export const findLane = (seq: SeqModel, chan: number): SeqLane | null =>
  seq.lanes.find((l) => l.chan === chan) ?? null

export const laneOr = (seq: SeqModel, decks: ReadonlyArray<Deck>, chan: number): SeqLane =>
  findLane(seq, chan) ?? defaultLane(seq, decks, chan)

export const upsertLane = (seq: SeqModel, updated: SeqLane): SeqModel => {
  const exists = seq.lanes.some((l) => l.chan === updated.chan)
  const lanes = exists
    ? seq.lanes.map((l) => (l.chan === updated.chan ? updated : l))
    : [...seq.lanes, updated]
  return {
    ...seq,
    lanes,
    length: Math.max(DEFAULT_STEPS, ...lanes.map((l) => l.steps)),
  }
}

export const laneForDeck = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
): { readonly deck: Deck | null; readonly chan: number; readonly lane: SeqLane } => {
  const deck = decks.find((d) => d.id === deckId) ?? null
  const chan = deckChannel(deck)
  return { deck, chan, lane: laneOr(seq, decks, chan) }
}

export const stepsFor = (seq: SeqModel, decks: ReadonlyArray<Deck>, deckId: number): number => {
  const { lane } = laneForDeck(seq, decks, deckId)
  return lane.steps > 0 ? lane.steps : DEFAULT_STEPS
}

export const playStepFor = (seq: SeqModel, chan: number): number => {
  const step = seq.playSteps.find((p) => p.chan === chan)?.step
  if (seq.playing && step !== undefined) return step
  return seq.step > 0 ? seq.step : 0
}

export const laneStepsForChan = (seq: SeqModel, chan: number): number => {
  const lane = seq.lanes.find((l) => l.chan === chan)
  if (lane !== undefined && lane.steps > 0) return lane.steps
  return seq.length > 0 ? seq.length : DEFAULT_STEPS
}

const positiveMod = (value: number, mod: number): number => {
  if (!(mod > 0)) return 0
  return ((value % mod) + mod) % mod
}

const shortestStepDiff = (observed: number, predicted: number, len: number): number => {
  if (!(len > 0)) return observed - predicted
  let diff = positiveMod(observed - predicted, len)
  if (diff > len / 2) diff -= len
  return diff
}

export interface SeqClockPosition {
  /** Unwrapped fractional step (useful for durations). */
  readonly raw: number
  /** Fractional step wrapped into the lane loop (for the visual playhead). */
  readonly wrapped: number
  readonly step: number
  readonly len: number
}

/** Evaluate the client transport clock at a local timestamp (ms, same origin
 * as `performance.now()`, rAF timestamps and DOM event.timeStamp). */
export const seqClockPosition = (
  clock: SeqClock,
  chan: number,
  atMs: number,
): SeqClockPosition => {
  const anchor: SeqClockAnchor | undefined =
    clock.anchors.find((a) => a.chan === chan) ?? clock.anchors[0]
  const len = anchor !== undefined && anchor.len > 0 ? anchor.len : clock.length > 0 ? clock.length : DEFAULT_STEPS
  if (!clock.playing || anchor === undefined) {
    return { raw: 0, wrapped: 0, step: 0, len }
  }
  const stepMs = Number.isFinite(clock.stepMs) && clock.stepMs > 0 ? clock.stepMs : 125
  const at = Number.isFinite(atMs) ? atMs : clock.atMs
  const raw = anchor.step + (at - clock.atMs) / stepMs
  const wrapped = positiveMod(raw, len)
  return { raw, wrapped, step: Math.floor(wrapped), len }
}

/** Quantize a recorded note start/end to the grid, matching seq_record.rs:
 * both boundaries round to the grid, start wraps into the lane (splitting
 * into integer step + sub-step offset), duration is a grid multiple clamped
 * to the lane.  Fractional grids below one step allow finer quantization. */
export const quantizeRecordNote = (
  rawStartStep: number,
  rawEndStep: number,
  quantize: number,
  laneSteps: number,
): { readonly step: number; readonly offset: number; readonly duration: number } => {
  const lane = Math.max(1, Math.floor(Number.isFinite(laneSteps) ? laneSteps : DEFAULT_STEPS))
  const grid =
    Number.isFinite(quantize) && quantize > 0 ? Math.min(quantize, lane) : Math.min(1, lane)
  const startRaw = Number.isFinite(rawStartStep) && rawStartStep > 0 ? rawStartStep : 0
  const endRaw = Number.isFinite(rawEndStep) && rawEndStep > startRaw ? rawEndStep : startRaw
  const startUnits = Math.round(startRaw / grid)
  let endUnits = Math.round(endRaw / grid)
  if (endUnits <= startUnits) endUnits = startUnits + 1
  const wrapped = positiveMod(startUnits * grid, lane)
  let step = Math.floor(wrapped)
  let offset = Math.round((wrapped - step) * 1e6) / 1e6
  if (offset < 1e-4) {
    offset = 0
  } else if (offset > 0.9999) {
    step = (step + 1) % lane
    offset = 0
  }
  const unit = Math.min(grid, lane)
  const span = Math.max(Math.min((endUnits - startUnits) * grid, lane), unit)
  return { step, offset, duration: Math.round(span * 1e6) / 1e6 }
}

const stepInRange = (lane: SeqLane, step: number): boolean =>
  lane.steps <= 0 || (step >= 0 && step < lane.steps)

const addPending = (seq: SeqModel, count: number): SeqModel => ({ ...seq, pending: seq.pending + count })

export interface SeqTransition {
  readonly seq: SeqModel
  readonly requests: ReadonlyArray<SeqRequest>
}

export const seqToggle = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null || !stepInRange(lane, step)) return { seq, requests: [] }
  const existing = notesAt(lane, step)
  if (existing.length > 0) {
    const nextLane = withMeta(
      lane,
      seqLaneNotes(lane).filter((n) => n.step !== step),
    )
    return {
      seq: addPending(upsertLane(seq, nextLane), existing.length),
      requests: existing.map((note) => ({ _tag: "NoteRemove", phrase, chan, step, note })),
    }
  }
  const defaults = rollDefaults(seq)
  const note = lane.note
  const nextLane = withMeta(lane, [
    ...seqLaneNotes(lane),
    { step, note, velocity: defaults.velocity, duration: defaults.duration },
  ])
  return {
    seq: addPending(upsertLane(seq, nextLane), 1),
    requests: [
      {
        _tag: "NoteAdd",
        phrase,
        chan,
        step,
        note,
        velocity: defaults.velocity,
        duration: defaults.duration,
      },
    ],
  }
}

export const seqToggleRoll = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  if (deck === null || !stepInRange(lane, step)) return { seq, requests: [] }
  const covering = noteCovering(lane, step, pitch)
  if (covering !== null) {
    const nextLane = withMeta(
      lane,
      seqLaneNotes(lane).filter((n) => !(n.step === covering.step && n.note === pitch)),
    )
    return {
      seq: addPending(upsertLane(seq, nextLane), 1),
      requests: [{ _tag: "NoteRemove", phrase, chan, step: covering.step, note: pitch }],
    }
  }
  const defaults = rollDefaults(seq)
  const nextLane = withMeta(lane, [
    ...seqLaneNotes(lane),
    { step, note: pitch, velocity: defaults.velocity, duration: defaults.duration },
  ])
  return {
    seq: addPending(upsertLane(seq, nextLane), 1),
    requests: [
      {
        _tag: "NoteAdd",
        phrase,
        chan,
        step,
        note: pitch,
        velocity: defaults.velocity,
        duration: defaults.duration,
      },
    ],
  }
}

interface PaintPreview {
  readonly seq: SeqModel
  readonly chan: number | null
  readonly pitch: number
  readonly velocity: number
  readonly duration: number
  readonly painted: boolean
}

/** Add one unpublished paint preview note when the cell is uncovered. */
const paintPreview = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
): PaintPreview => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  const defaults = rollDefaults(seq)
  if (deck === null || !stepInRange(lane, step)) {
    return { seq, chan: null, pitch, ...defaults, painted: false }
  }
  if (noteCovering(lane, step, pitch) !== null) {
    return { seq, chan: null, pitch, ...defaults, painted: false }
  }
  const nextLane = withMeta(lane, [
    ...seqLaneNotes(lane),
    { step, note: pitch, velocity: defaults.velocity, duration: defaults.duration },
  ])
  return { seq: upsertLane(seq, nextLane), chan, pitch, ...defaults, painted: true }
}

/** Paint one note with the current roll defaults when the cell is uncovered. */
export const seqPaintNote = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  phrase = 0,
): SeqTransition => {
  const painted = paintPreview(seq, decks, deckId, step, note)
  if (!painted.painted || painted.chan === null) return { seq, requests: [] }
  return {
    seq: addPending(painted.seq, 1),
    requests: [
      {
        _tag: "NoteAdd",
        phrase,
        chan: painted.chan,
        step,
        note: painted.pitch,
        velocity: painted.velocity,
        duration: painted.duration,
      },
    ],
  }
}

/** Start a roll paint gesture on an empty cell. Notes are moved/resized via
 * their own gestures; the stroke stays a local preview until pointer release,
 * when the whole stroke commits as one atomic Notes batch. */
export const seqRollDragStart = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
  _phrase = 0,
): SeqTransition => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  if (deck === null || !stepInRange(lane, step)) return { seq, requests: [] }
  if (noteCovering(lane, step, pitch) !== null) return { seq, requests: [] }
  const base = seqLaneNotes(lane)
  const baseSelection = seq.rollSelection
  const painted = paintPreview(seq, decks, deckId, step, pitch)
  if (!painted.painted) return { seq, requests: [] }
  const drag: SeqRollDrag = { _tag: "Paint", deckId, pointerId, base, baseSelection }
  return { seq: { ...painted.seq, rollDrag: drag }, requests: [] }
}

/** Pointer-cell move for an active paint drag; idempotent on covered cells. */
export const seqRollDragEnter = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
  _phrase = 0,
): SeqTransition => {
  const drag = seq.rollDrag
  if (drag === null || drag._tag !== "Paint" || drag.pointerId !== pointerId || drag.deckId !== deckId) {
    return { seq, requests: [] }
  }
  const painted = paintPreview(seq, decks, deckId, step, note)
  if (!painted.painted) return { seq, requests: [] }
  return { seq: painted.seq, requests: [] }
}

/** Start a right-click/Erase-tool drag: the touched note is removed from a
 * local preview and committed as one batch on release. */
export const seqRollEraseStart = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
): SeqTransition => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const base = seqLaneNotes(lane)
  const covering = noteCovering(lane, step, clampNote(note))
  const remaining =
    covering === null ? base : base.filter((n) => noteKeyOf(n) !== noteKeyOf(covering))
  const drag: SeqRollDrag = {
    _tag: "Erase",
    deckId,
    pointerId,
    base,
    baseSelection: seq.rollSelection,
  }
  if (covering === null) return { seq: { ...seq, rollDrag: drag }, requests: [] }
  return {
    seq: {
      ...withLaneMeta(seq, lane, remaining),
      rollDrag: drag,
      rollSelection: seq.rollSelection.filter((ref) =>
        remaining.some((n) => noteKeyOf(n) === noteKeyOf(ref)),
      ),
    },
    requests: [],
  }
}

/** Continue an erase drag over cells; notes disappear from the local preview. */
export const seqRollEraseEnter = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
): SeqTransition => {
  const drag = seq.rollDrag
  if (drag === null || drag._tag !== "Erase" || drag.pointerId !== pointerId || drag.deckId !== deckId) {
    return { seq, requests: [] }
  }
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const covering = noteCovering(lane, step, clampNote(note))
  if (covering === null) return { seq, requests: [] }
  const remaining = seqLaneNotes(lane).filter((n) => noteKeyOf(n) !== noteKeyOf(covering))
  return {
    seq: {
      ...withLaneMeta(seq, lane, remaining),
      rollSelection: seq.rollSelection.filter((ref) =>
        remaining.some((n) => noteKeyOf(n) === noteKeyOf(ref)),
      ),
    },
    requests: [],
  }
}

/** Start translating the selection by dragging a note cell (or tail cell). */
export const seqRollMoveStart = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
): SeqTransition => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  if (deck === null) return { seq, requests: [] }
  const covering = noteCovering(lane, step, pitch)
  if (covering === null) return { seq, requests: [] }
  const base = seqLaneNotes(lane)
  const ref = noteRefOf(covering)
  const selected = selectedNotesOf(base, seq.rollSelection).map(noteRefOf)
  const targets = rollSelectionHas(seq.rollSelection, ref)
    ? selected.length > 0
      ? uniqueRefs(selected)
      : [ref]
    : [ref]
  const drag: SeqRollDrag = {
    _tag: "Move",
    deckId,
    pointerId,
    base,
    selection: targets,
    baseSelection: seq.rollSelection,
    anchorStep: step,
    anchorNote: pitch,
    deltaStep: 0,
    deltaNote: 0,
  }
  return { seq: { ...seq, rollDrag: drag, rollSelection: targets }, requests: [] }
}

/** Live translation preview (no request until pointer release). */
export const seqRollMoveEnter = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
): SeqTransition => {
  const drag = seq.rollDrag
  if (drag === null || drag._tag !== "Move" || drag.pointerId !== pointerId || drag.deckId !== deckId) {
    return { seq, requests: [] }
  }
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const steps = laneStepsFor(lane)
  const delta = clampTranslation(
    drag.base,
    drag.selection,
    steps,
    step - drag.anchorStep,
    clampNote(note) - drag.anchorNote,
  )
  if (delta.dStep === drag.deltaStep && delta.dNote === drag.deltaNote) {
    return { seq, requests: [] }
  }
  const moved = translateNotes(drag.base, drag.selection, delta.dStep, delta.dNote)
  const nextSelection = drag.selection.map((ref) => ({
    step: ref.step + delta.dStep,
    note: ref.note + delta.dNote,
  }))
  return {
    seq: {
      ...withLaneMeta(seq, lane, moved),
      rollDrag: { ...drag, deltaStep: delta.dStep, deltaNote: delta.dNote },
      rollSelection: nextSelection,
    },
    requests: [],
  }
}

/** Start resizing a note (or every selected note) from its right edge. */
export const seqRollResizeStart = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
): SeqTransition => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const pitch = clampNote(note)
  const base = seqLaneNotes(lane)
  const target =
    base.find((n) => n.step === step && n.note === pitch) ?? noteCovering(lane, step, pitch)
  if (target === null) return { seq, requests: [] }
  const ref = noteRefOf(target)
  const selected = selectedNotesOf(base, seq.rollSelection).map(noteRefOf)
  const targets = rollSelectionHas(seq.rollSelection, ref)
    ? selected.length > 0
      ? uniqueRefs(selected)
      : [ref]
    : [ref]
  const drag: SeqRollDrag = {
    _tag: "Resize",
    deckId,
    pointerId,
    base,
    selection: targets,
    baseSelection: seq.rollSelection,
    anchorStep: target.step,
    anchorNote: target.note,
    deltaStep: 0,
  }
  return { seq: { ...seq, rollDrag: drag, rollSelection: targets }, requests: [] }
}

/** Live resize preview: drag the right edge over cell `step` to set its end. */
export const seqRollResizeEnter = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  _note: number,
  pointerId: number,
): SeqTransition => {
  const drag = seq.rollDrag
  if (drag === null || drag._tag !== "Resize" || drag.pointerId !== pointerId || drag.deckId !== deckId) {
    return { seq, requests: [] }
  }
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const anchor = drag.base.find((n) => n.step === drag.anchorStep && n.note === drag.anchorNote)
  if (anchor === undefined) return { seq, requests: [] }
  const steps = laneStepsFor(lane)
  const anchorSpan = noteSpan(anchor)
  let lo = 1 - anchorSpan
  let hi = steps - anchor.step - anchorSpan
  if (lo > hi) {
    lo = 0
    hi = 0
  }
  const requested = Math.round(step) + 1 - (anchor.step + anchorSpan)
  const delta = clamp(requested, lo, hi)
  if (delta === drag.deltaStep) return { seq, requests: [] }
  const selected = new Set(drag.selection.map(noteKeyOf))
  const nextNotes = sortMeta(
    drag.base.map((n) => {
      if (!selected.has(noteKeyOf(n)) || delta === 0) return n
      const span = noteSpan(n)
      const maxSpan = Math.max(1, steps - n.step)
      const nextSpan = clamp(span + delta, 1, maxSpan)
      return nextSpan === span
        ? n
        : { ...n, duration: Math.max(0.001, nextSpan - noteOffset(n)) }
    }),
  )
  return {
    seq: {
      ...withLaneMeta(seq, lane, nextNotes),
      rollDrag: { ...drag, deltaStep: delta },
    },
    requests: [],
  }
}

/** Start a rectangular marquee selection (Ctrl+drag or the Select tool). */
export const seqRollMarqueeStart = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
  additive: boolean,
): SeqTransition => {
  const { deck } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const pitch = clampNote(note)
  const drag: SeqRollDrag = {
    _tag: "Marquee",
    deckId,
    pointerId,
    anchorStep: step,
    anchorNote: pitch,
    step,
    note: pitch,
    additive,
    baseSelection: seq.rollSelection,
  }
  return { seq: { ...seq, rollDrag: drag }, requests: [] }
}

export const seqRollMarqueeEnter = (
  seq: SeqModel,
  _decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
): SeqTransition => {
  const drag = seq.rollDrag
  if (drag === null || drag._tag !== "Marquee" || drag.pointerId !== pointerId || drag.deckId !== deckId) {
    return { seq, requests: [] }
  }
  const pitch = clampNote(note)
  if (drag.step === step && drag.note === pitch) return { seq, requests: [] }
  return { seq: { ...seq, rollDrag: { ...drag, step, note: pitch } }, requests: [] }
}

/** Start a time-range selection on the roll ruler (inclusive steps). */
export const seqRollRangeStart = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  pointerId: number,
): SeqTransition => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const clamped = clamp(Math.round(step), 0, laneStepsFor(lane) - 1)
  const range = rangeOfSteps(clamped, clamped)
  const drag: SeqRollDrag = {
    _tag: "Range",
    deckId,
    pointerId,
    anchorStep: clamped,
    step: clamped,
    baseSelection: seq.rollSelection,
    previousRange: seq.rollTimeRange,
  }
  return {
    seq: {
      ...seq,
      rollDrag: drag,
      rollTimeRange: range,
      rollSelection: notesOverlappingRange(seqLaneNotes(lane), range),
    },
    requests: [],
  }
}

export const seqRollRangeEnter = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  pointerId: number,
): SeqTransition => {
  const drag = seq.rollDrag
  if (drag === null || drag._tag !== "Range" || drag.pointerId !== pointerId || drag.deckId !== deckId) {
    return { seq, requests: [] }
  }
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const clamped = clamp(Math.round(step), 0, laneStepsFor(lane) - 1)
  if (clamped === drag.step) return { seq, requests: [] }
  const range = rangeOfSteps(drag.anchorStep, clamped)
  return {
    seq: {
      ...seq,
      rollDrag: { ...drag, step: clamped },
      rollTimeRange: range,
      rollSelection: notesOverlappingRange(seqLaneNotes(lane), range),
    },
    requests: [],
  }
}

/** Finish the active drag: paint/move/resize/erase commit one atomic batch;
 * marquee/range resolves the selection. */
export const seqRollDragEnd = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  pointerId: number,
  phrase = 0,
): SeqTransition => {
  const drag = seq.rollDrag
  if (drag === null || drag.pointerId !== pointerId) return { seq, requests: [] }
  switch (drag._tag) {
    case "Paint":
    case "Move":
    case "Resize":
    case "Erase": {
      const { deck, chan, lane } = laneForDeck(seq, decks, drag.deckId)
      if (deck === null) return { seq: { ...seq, rollDrag: null }, requests: [] }
      const ops = noteEditOpsBetween(drag.base, seqLaneNotes(lane))
      if (ops.length === 0) return { seq: { ...seq, rollDrag: null }, requests: [] }
      return {
        seq: addPending({ ...seq, rollDrag: null }, 1),
        requests: [{ _tag: "Notes", phrase, chan, notes: ops }],
      }
    }
    case "Marquee": {
      const { deck, lane } = laneForDeck(seq, decks, drag.deckId)
      if (deck === null) return { seq: { ...seq, rollDrag: null }, requests: [] }
      const hits = notesInMarquee(
        seqLaneNotes(lane),
        drag.anchorStep,
        drag.step,
        drag.anchorNote,
        drag.note,
      ).map(noteRefOf)
      const selection = drag.additive ? uniqueRefs([...drag.baseSelection, ...hits]) : hits
      return { seq: { ...seq, rollDrag: null, rollSelection: selection }, requests: [] }
    }
    case "Range":
      return { seq: { ...seq, rollDrag: null }, requests: [] }
  }
}

/** Cancel the active drag and restore any local preview. */
export const seqRollDragCancel = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  pointerId?: number,
): SeqModel => {
  const drag = seq.rollDrag
  if (drag === null) return seq
  if (pointerId !== undefined && drag.pointerId !== pointerId) return seq
  if (drag._tag === "Paint" || drag._tag === "Move" || drag._tag === "Resize" || drag._tag === "Erase") {
    const { deck, lane } = laneForDeck(seq, decks, drag.deckId)
    const restored = deck === null ? seq : upsertLane(seq, withMeta(lane, drag.base))
    return { ...restored, rollDrag: null, rollSelection: drag.baseSelection }
  }
  if (drag._tag === "Range") {
    return { ...seq, rollDrag: null, rollTimeRange: drag.previousRange, rollSelection: drag.baseSelection }
  }
  return { ...seq, rollDrag: null }
}

/** Ctrl/Shift-click a note: add/remove it from the selection. */
export const seqRollSelectNote = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  additive: boolean,
): SeqModel => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return seq
  const covering = noteCovering(lane, step, clampNote(note))
  if (covering === null) return seq
  const ref = noteRefOf(covering)
  if (!additive) return { ...seq, rollSelection: [ref] }
  const selection = rollSelectionHas(seq.rollSelection, ref)
    ? seq.rollSelection.filter((s) => s.step !== ref.step || s.note !== ref.note)
    : uniqueRefs([...seq.rollSelection, ref])
  return { ...seq, rollSelection: selection }
}

export const seqRollSelectAll = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
): SeqModel => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return seq
  return { ...seq, rollSelection: seqLaneNotes(lane).map(noteRefOf) }
}

export const seqRollClearSelection = (seq: SeqModel): SeqModel =>
  seq.rollSelection.length === 0 && seq.rollTimeRange === null
    ? seq
    : { ...seq, rollSelection: [], rollTimeRange: null }

export const seqRollSetTool = (seq: SeqModel, tool: "draw" | "select" | "erase"): SeqModel =>
  seq.rollTool === tool ? seq : { ...seq, rollTool: tool }

/** Invert the selection across all notes in the lane (FL Shift+I). */
export const seqRollInvertSelection = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
): SeqModel => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return seq
  const selected = new Set(seq.rollSelection.map(noteKeyOf))
  return {
    ...seq,
    rollSelection: seqLaneNotes(lane)
      .filter((n) => !selected.has(noteKeyOf(n)))
      .map(noteRefOf),
  }
}

/** Copy the selected notes (or the whole lane when nothing is selected). */
export const seqRollCopy = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
): SeqModel => {
  const { deck, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return seq
  const notes = seqLaneNotes(lane)
  const selected = selectedNotesOf(notes, seq.rollSelection)
  const source = selected.length > 0 ? selected : notes
  if (source.length === 0) return seq
  return { ...seq, rollClipboard: sortMeta(source) }
}

/** Cut the selected notes to the internal clipboard. */
export const seqRollCut = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const notes = seqLaneNotes(lane)
  const selected = selectedNotesOf(notes, seq.rollSelection)
  if (selected.length === 0) return { seq, requests: [] }
  const selectedKeys = new Set(selected.map(noteKeyOf))
  const remaining = notes.filter((n) => !selectedKeys.has(noteKeyOf(n)))
  const ops = noteEditOpsBetween(notes, remaining)
  if (ops.length === 0) return { seq, requests: [] }
  const next: SeqModel = {
    ...withLaneMeta(seq, lane, remaining),
    rollClipboard: sortMeta(selected),
    rollSelection: [],
  }
  return {
    seq: addPending(next, 1),
    requests: [{ _tag: "Notes", phrase, chan, notes: ops }],
  }
}

/** Delete the selected notes (selection only; Clear still asks first). */
export const seqRollDeleteSelection = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const notes = seqLaneNotes(lane)
  const selected = selectedNotesOf(notes, seq.rollSelection)
  if (selected.length === 0) return { seq, requests: [] }
  const selectedKeys = new Set(selected.map(noteKeyOf))
  const remaining = notes.filter((n) => !selectedKeys.has(noteKeyOf(n)))
  const ops = noteEditOpsBetween(notes, remaining)
  if (ops.length === 0) return { seq, requests: [] }
  const next: SeqModel = {
    ...withLaneMeta(seq, lane, remaining),
    rollSelection: seq.rollSelection.filter((ref) => remaining.some((n) => noteKeyOf(n) === noteKeyOf(ref))),
  }
  return {
    seq: addPending(next, 1),
    requests: [{ _tag: "Notes", phrase, chan, notes: ops }],
  }
}

/** Right-click delete: a selected note deletes the selection, else just it. */
export const seqRollDeleteNote = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  ownerStep: number,
  ownerNote: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const notes = seqLaneNotes(lane)
  const pitch = clampNote(ownerNote)
  const target =
    notes.find((n) => n.step === ownerStep && n.note === pitch) ?? noteCovering(lane, ownerStep, pitch)
  if (target === null) return { seq, requests: [] }
  const targets = rollSelectionHas(seq.rollSelection, target)
    ? selectedNotesOf(notes, seq.rollSelection)
    : [target]
  const targetKeys = new Set(targets.map(noteKeyOf))
  const remaining = notes.filter((n) => !targetKeys.has(noteKeyOf(n)))
  const ops = noteEditOpsBetween(notes, remaining)
  if (ops.length === 0) return { seq, requests: [] }
  const next: SeqModel = {
    ...withLaneMeta(seq, lane, remaining),
    rollSelection: seq.rollSelection.filter((ref) => remaining.some((n) => noteKeyOf(n) === noteKeyOf(ref))),
  }
  return {
    seq: addPending(next, 1),
    requests: [{ _tag: "Notes", phrase, chan, notes: ops }],
  }
}

/** Paste the internal clipboard at the time-range start (or playhead). */
export const seqRollPaste = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null || seq.rollClipboard.length === 0) return { seq, requests: [] }
  const steps = laneStepsFor(lane)
  const minStart = Math.min(...seq.rollClipboard.map((n) => n.step))
  const anchor = seq.rollTimeRange !== null ? seq.rollTimeRange.start : seq.step
  const shift = anchor - minStart
  const pasted = seq.rollClipboard.flatMap((n): SeqNote[] => {
    const step = n.step + shift
    if (step < 0 || step >= steps) return []
    const room = Math.max(0.001, steps - step - noteOffset(n))
    const duration = Math.max(0.001, Math.min(n.duration, room))
    return [{ ...n, step, duration }]
  })
  if (pasted.length === 0) return { seq, requests: [] }
  const notes = seqLaneNotes(lane)
  const targets = new Set(pasted.map(noteKeyOf))
  const merged = sortMeta([...notes.filter((n) => !targets.has(noteKeyOf(n))), ...pasted])
  const ops = noteEditOpsBetween(notes, merged)
  const selection = pasted.map(noteRefOf)
  if (ops.length === 0) return { seq: { ...seq, rollSelection: selection }, requests: [] }
  return {
    seq: addPending({ ...withLaneMeta(seq, lane, merged), rollSelection: selection }, 1),
    requests: [{ _tag: "Notes", phrase, chan, notes: ops }],
  }
}

/** Duplicate the selection (or whole lane) to the right — FL Ctrl+B. */
export const seqRollDuplicate = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const steps = laneStepsFor(lane)
  const notes = seqLaneNotes(lane)
  const selected = selectedNotesOf(notes, seq.rollSelection)
  const source = selected.length > 0 ? selected : notes
  if (source.length === 0) return { seq, requests: [] }
  const interval =
    seq.rollTimeRange !== null
      ? Math.max(1, seq.rollTimeRange.end - seq.rollTimeRange.start + 1)
      : (() => {
          const minStart = Math.min(...source.map((n) => n.step))
          const maxEnd = Math.max(...source.map((n) => n.step + noteSpan(n)))
          return Math.max(1, maxEnd - minStart)
        })()
  const duplicated = source.flatMap((n): SeqNote[] => {
    const step = n.step + interval
    if (step < 0 || step >= steps) return []
    const room = Math.max(0.001, steps - step - noteOffset(n))
    const duration = Math.max(0.001, Math.min(n.duration, room))
    return [{ ...n, step, duration }]
  })
  if (duplicated.length === 0) return { seq, requests: [] }
  const targets = new Set(duplicated.map(noteKeyOf))
  const merged = sortMeta([...notes.filter((n) => !targets.has(noteKeyOf(n))), ...duplicated])
  const ops = noteEditOpsBetween(notes, merged)
  const selection = duplicated.map(noteRefOf)
  if (ops.length === 0) return { seq: { ...seq, rollSelection: selection }, requests: [] }
  return {
    seq: addPending({ ...withLaneMeta(seq, lane, merged), rollSelection: selection }, 1),
    requests: [{ _tag: "Notes", phrase, chan, notes: ops }],
  }
}

/** Keyboard nudge of the selected notes (arrows translate, Ctrl+Up/Down octaves). */
export const seqRollNudge = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  dStep: number,
  dNote: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null) return { seq, requests: [] }
  const notes = seqLaneNotes(lane)
  if (selectedNotesOf(notes, seq.rollSelection).length === 0) return { seq, requests: [] }
  const delta = clampTranslation(notes, seq.rollSelection, laneStepsFor(lane), dStep, dNote)
  if (delta.dStep === 0 && delta.dNote === 0) return { seq, requests: [] }
  const moved = translateNotes(notes, seq.rollSelection, delta.dStep, delta.dNote)
  const ops = noteEditOpsBetween(notes, moved)
  if (ops.length === 0) return { seq, requests: [] }
  const selection = seq.rollSelection.map((ref) => ({
    step: ref.step + delta.dStep,
    note: ref.note + delta.dNote,
  }))
  return {
    seq: addPending({ ...withLaneMeta(seq, lane, moved), rollSelection: selection }, 1),
    requests: [{ _tag: "Notes", phrase, chan, notes: ops }],
  }
}

/** Capture a played note into the deck pattern at the engine's current step. */
export const seqCapture = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  note: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  if (deck === null) return { seq, requests: [] }
  const step = playStepFor(seq, chan)
  if (!stepInRange(lane, step)) return { seq, requests: [] }
  if (noteCovering(lane, step, pitch) !== null) return { seq, requests: [] }
  const defaults = rollDefaults(seq)
  const nextLane = withMeta(lane, [
    ...seqLaneNotes(lane),
    { step, note: pitch, velocity: defaults.velocity, duration: defaults.duration },
  ])
  return {
    seq: addPending(upsertLane(seq, nextLane), 1),
    requests: [
      {
        _tag: "NoteAdd",
        phrase,
        chan,
        step,
        note: pitch,
        velocity: defaults.velocity,
        duration: defaults.duration,
      },
    ],
  }
}

/** Clear all deck patterns (the clear button clears every lane in steps view). */
export const seqClearAll = (seq: SeqModel, phrase = 0): SeqTransition => {
  const lanes = seq.lanes.map((l) => ({ ...l, notes: [], meta: [] }))
  return {
    seq: addPending({ ...seq, lanes }, 1),
    requests: [{ _tag: "Clear", phrase, chan: null }],
  }
}

/** Clear only the focused deck's lane (roll view clear). */
export const seqClearLane = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  phrase = 0,
): SeqTransition => {
  const deck = decks.find((d) => d.id === deckId) ?? null
  if (deck === null) return { seq, requests: [] }
  const chan = deckChannel(deck)
  const lanes = seq.lanes.map((l) => (l.chan === chan ? { ...l, notes: [], meta: [] } : l))
  return {
    seq: addPending({ ...seq, lanes }, 1),
    requests: [{ _tag: "Clear", phrase, chan }],
  }
}

export const seqSetNotePref = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  raw: number,
): SeqModel => {
  const deck = decks.find((d) => d.id === deckId) ?? null
  if (deck === null) return seq
  const chan = deckChannel(deck)
  const note = clampNote(raw)
  const notePrefs = seq.notePrefs.some((p) => p.chan === chan)
    ? seq.notePrefs.map((p) => (p.chan === chan ? { ...p, note } : p))
    : [...seq.notePrefs, { chan, note }]
  const lane = { ...laneOr(seq, decks, chan), note }
  const next = upsertLane({ ...seq, notePrefs }, lane)
  return next
}

export const seqSetTempo = (seq: SeqModel, raw: number): SeqTransition => {
  if (!Number.isFinite(raw)) return { seq, requests: [] }
  const bpm = Math.max(MIN_TEMPO, Math.min(MAX_TEMPO, Math.round(raw * 100) / 100))
  return {
    seq: addPending({ ...seq, tempo: bpm }, 1),
    requests: [{ _tag: "Tempo", bpm }],
  }
}

export const seqSetLength = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  raw: number,
  phrase = 0,
): SeqTransition => {
  if (!Number.isFinite(raw)) return { seq, requests: [] }
  const deck = decks.find((d) => d.id === deckId) ?? null
  if (deck === null) return { seq, requests: [] }
  const chan = deckChannel(deck)
  const steps = Math.max(1, Math.min(4096, Math.round(raw)))
  const lane = laneOr(seq, decks, chan)
  const pruned: SeqLane = {
    ...withMeta(
      lane,
      seqLaneNotes(lane).filter((n) => n.step < steps),
    ),
    steps,
  }
  const next = addPending(upsertLane(seq, pruned), 1)
  return { seq: next, requests: [{ _tag: "Length", phrase, chan, steps }] }
}

export const seqStart = (seq: SeqModel): SeqTransition => {
  if (seq.playing) return { seq, requests: [] }
  return {
    seq: addPending(
      {
        ...seq,
        playing: true,
        step: 0,
        clock: { ...seq.clock, playing: true, synced: false, anchors: [] },
      },
      1,
    ),
    requests: [{ _tag: "Transport", action: "start" }],
  }
}

export const seqStop = (seq: SeqModel): SeqTransition => {
  if (!seq.playing) return { seq, requests: [] }
  return {
    seq: addPending(
      {
        ...seq,
        playing: false,
        step: 0,
        clock: { ...seq.clock, playing: false, synced: false, anchors: [] },
      },
      1,
    ),
    requests: [{ _tag: "Transport", action: "stop" }],
  }
}

/** Build lanes from a full engine state. */
const lanesFromState = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
): ReadonlyArray<SeqLane> =>
  state.decks.map((d) => {
    const meta = sortMeta(d.notes)
    return {
      chan: d.chan,
      note: defaultSeqNote(decks, seq.notePrefs, d.chan),
      vel: DEFAULT_NOTE_VELOCITY,
      steps: d.steps,
      notes: groupStepNotes(meta),
      meta,
    }
  })

export const applySeqState = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
): SeqModel => {
  const incomingRev = state.rev ?? 0
  // An HTTP action reply and a WebSocket push can race; snapshots carry a
  // monotonic revision so an older one never reverts newer notes/transport.
  if (incomingRev > 0 && (seq.stateRev ?? 0) > incomingRev) return seq
  const stateRev = incomingRev > (seq.stateRev ?? 0) ? incomingRev : (seq.stateRev ?? 0)
  const lanes = lanesFromState(seq, state, decks)
  return {
    ...seq,
    loaded: true,
    phrase: state.phrase,
    stateRev,
    error: null,
    tempo: state.tempo,
    bpb: state.bpb,
    beat: state.beat,
    playing: state.playing,
    step: state.step,
    length: Math.max(DEFAULT_STEPS, ...state.decks.map((d) => d.steps)),
    lanes,
    playSteps: state.decks.map((d) => ({ chan: d.chan, step: d.playStep })),
    ...(!state.playing
      ? {
          clock: { ...seq.clock, playing: false, synced: false, anchors: [] },
        }
      : {}),
  }
}

export const applySeqPlayhead = (
  seq: SeqModel,
  playhead: SeqPlayhead,
  atMs = 0,
  rttMs = 0,
): SeqModel => {
  // A playhead snapshot computed before a newer seq state must not revert
  // transport state (start/stop) or yank the clock backward.
  if ((playhead.rev ?? 0) > 0 && (playhead.rev ?? 0) < (seq.stateRev ?? 0)) return seq
  const playSteps = playhead.decks.map((d) => ({ chan: d.chan, step: d.playStep }))
  const wasPlaying = seq.playing
  const tempo =
    Number.isFinite(playhead.tempo) && playhead.tempo > 0
      ? playhead.tempo
      : seq.tempo > 0
        ? seq.tempo
        : 120
  const spb =
    Number.isFinite(playhead.stepsPerBeat) && playhead.stepsPerBeat > 0
      ? playhead.stepsPerBeat
      : 4
  const stepMs = 60000 / tempo / spb
  if (!playhead.playing) {
    return {
      ...seq,
      error: null,
      beat: playhead.beat,
      playing: false,
      step: 0,
      playSteps,
      clock: {
        ...seq.clock,
        playing: false,
        synced: false,
        atMs,
        stepMs: Number.isFinite(stepMs) && stepMs > 0 ? stepMs : 125,
        anchors: [],
        length: seq.length > 0 ? seq.length : DEFAULT_STEPS,
      },
      ...(wasPlaying ? { step: 0 } : {}),
    }
  }
  const length = seq.length > 0 ? seq.length : DEFAULT_STEPS
  // Half-RTT is only a rough server-sample estimate; a queue/server stall can
  // make one poll's RTT spike. Clamp its correction and treat high-RTT polls
  // as noisy so they never yank the free-running clock.
  const rttMsClamped = Number.isFinite(rttMs) && rttMs > 0 ? Math.min(rttMs, 80) : 0
  const rttSteps = stepMs > 0 ? rttMsClamped / 2 / stepMs : 0
  const noisyRtt = Number.isFinite(rttMs) && rttMs > 120
  const anchors: SeqClockAnchor[] = playhead.decks.map((d) => ({
    chan: d.chan,
    step:
      (Number.isFinite(d.position) && d.position >= 0 ? d.position : d.playStep) + rttSteps,
    len: laneStepsForChan(seq, d.chan),
  }))
  if (anchors.length === 0) {
    anchors.push({
      chan: -1,
      step: (Number.isFinite(playhead.position) ? playhead.position : playhead.step) + rttSteps,
      len: length,
    })
  }
  const observedRoot = Math.max(
    0,
    (Number.isFinite(playhead.position) ? playhead.position : playhead.step) + rttSteps,
  )
  const rootAnchor = anchors[0]!
  const rootStep = Math.floor(positiveMod(observedRoot, rootAnchor.len))
  const prev = seq.clock
  if (prev.synced && prev.playing && prev.anchors.length > 0) {
    const prevRoot = prev.anchors.find((a) => a.chan === rootAnchor.chan) ?? prev.anchors[0]!
    const prevPos = seqClockPosition(prev, prevRoot.chan, atMs)
    const drift = shortestStepDiff(observedRoot, prevPos.raw, rootAnchor.len)
    const tempoSame = Math.abs(prev.stepMs - stepMs) < 0.001
    const sameChannels =
      prev.anchors.length === anchors.length &&
      anchors.every((a) => prev.anchors.some((b) => b.chan === a.chan && b.len === a.len))
    // The local clock free-runs smoothly between polls; only re-anchor on a
    // real seek/tempo/lane change or substantial drift. A single noisy poll
    // (high RTT) gets a wider pass, and the playhead mount slews even the
    // genuine re-anchor corrections instead of snapping the cursor.
    if (tempoSame && sameChannels && (Math.abs(drift) < 0.75 || (noisyRtt && Math.abs(drift) < 2))) {
      return {
        ...seq,
        error: null,
        beat: playhead.beat,
        playing: true,
        step: rootStep,
        playSteps,
        clock: { ...prev, playing: true, synced: true },
      }
    }
  }
  return {
    ...seq,
    error: null,
    beat: playhead.beat,
    playing: true,
    step: rootStep,
    playSteps,
    clock: {
      playing: true,
      synced: true,
      atMs: Number.isFinite(atMs) ? atMs : 0,
      stepMs: Number.isFinite(stepMs) && stepMs > 0 ? stepMs : 125,
      anchors,
      length,
    },
  }
}

/** Apply a polled full state only when no local edit is in flight and the
 * response is for the selected scene (a poll for an old scene must never
 * overwrite the current one). */
export const seqPollState = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
  scene = state.phrase,
): SeqModel => {
  if (seq.pending !== 0 || seq.rollDrag !== null || !state.ok || state.phrase !== scene) return seq
  return applySeqState(seq, state, decks)
}

export const seqPollPlayhead = (
  seq: SeqModel,
  playhead: SeqPlayhead,
  atMs = 0,
  rttMs = 0,
): SeqModel => {
  if (seq.pending !== 0 || !playhead.ok) return seq
  return applySeqPlayhead(seq, playhead, atMs, rttMs)
}

export const seqPollFailed = (seq: SeqModel, message: string): SeqModel => ({ ...seq, error: message })

/** Apply the result of a queued mutation: only the last pending edit reconciles
 * rows. A response carrying another phrase (tempo is global and answers for
 * phrase 0) merges only global fields and never overwrites the selected scene. */
/** Reconcile a `SeqStateView` reply for the selected scene: matching phrases
 * replace the rows; other phrases (tempo is global) merge only global fields. */
export const applySeqEditView = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
  scene = state.phrase,
): SeqModel =>
  state.ok && state.phrase === scene
    ? applySeqState(seq, state, decks)
    : { ...seq, loaded: true, error: null, tempo: state.tempo }

export const seqEditSucceeded = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
  scene = state.phrase,
): SeqModel => {
  const before = seq.pending
  if (before <= 0) return seq
  const nextPending = before - 1
  if (before === 1) {
    const reconciled = applySeqEditView(seq, state, decks, scene)
    return { ...reconciled, pending: 0 }
  }
  return { ...seq, pending: nextPending, error: null }
}

export const seqEditFailed = (seq: SeqModel, message: string): SeqModel => ({
  ...seq,
  pending: Math.max(0, seq.pending - 1),
  error: message,
})

/** Whether the step select should include the current engine length. */
export const seqLengthChoices = (steps: number): ReadonlyArray<number> => {
  const base = [16, 32, 48, 64]
  return base.includes(steps) ? base : [...base, steps].sort((a, b) => a - b)
}

// ---------------------------------------------------------------------------
// Scenes (phrase rows)

/** Resolve a requested scene index against the known scene list (fallback 0). */
export const seqSceneIndex = (
  scenes: ReadonlyArray<SeqSceneSummary>,
  requested: number,
): number => {
  if (!Number.isInteger(requested) || requested < 0) return 0
  return scenes.some((s) => s.index === requested) ? requested : 0
}

/** Selected scene after a row was removed: follow content shifts, fallback 0. */
export const seqSceneAfterRemove = (
  selected: number,
  removed: number,
  remainingCount: number,
): number => {
  let next = selected
  if (next === removed) next = 0
  else if (next > removed) next = Math.max(0, next - 1)
  const maxIndex = Math.max(0, remainingCount - 1)
  if (next < 0 || next > maxIndex) return 0
  return next
}

/** Replace the scene list from a backend reply (always marks it loaded). */
export const applySeqScenes = (
  seq: SeqModel,
  scenes: ReadonlyArray<SeqSceneSummary>,
): SeqModel => ({
  ...seq,
  scenes,
  scenesLoaded: true,
  sceneError: null,
})

/** Optimistically mark the selected scene playing (queued scene launch). */
export const seqSceneStart = (seq: SeqModel): SeqModel =>
  seq.playing ? seq : { ...seq, playing: true, step: 0, pending: seq.pending + 1 }

/** Optimistically mark the selected scene stopped (queued scene stop). */
export const seqSceneStop = (seq: SeqModel): SeqModel =>
  seq.playing ? { ...seq, playing: false, step: 0, pending: seq.pending + 1 } : seq

/** Reconcile a queued scene launch reply. */
export const seqScenePlaySucceeded = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
  scene: number,
): SeqModel => {
  const before = seq.pending
  if (before <= 0) return seq
  const nextPending = before - 1
  if (before === 1) {
    const applied =
      state.ok && state.phrase === scene
        ? applySeqState(seq, state, decks)
        : { ...seq, playing: state.playing, step: state.step, error: null }
    return { ...applied, pending: 0, sceneError: null }
  }
  return { ...seq, pending: nextPending, error: null }
}

/** Reconcile a queued scene stop reply (the server answers for the active scene,
 * which can differ from the selected one; stop always clears playback). */
export const seqSceneStopSucceeded = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
  scene: number,
): SeqModel => {
  const before = seq.pending
  if (before <= 0) return seq
  const nextPending = before - 1
  if (before === 1) {
    const applied =
      state.ok && state.phrase === scene
        ? applySeqState(seq, state, decks)
        : { ...seq, playing: false, step: 0, playSteps: [], error: null }
    return { ...applied, pending: 0, sceneError: null }
  }
  return { ...seq, pending: nextPending, error: null }
}

/** Reconcile a queued undo/redo reply with the focused deck's scene view. */
export const seqHistorySucceeded = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
  scene: number,
  kind: SeqHistoryKind,
  changed: boolean,
): SeqModel => {
  const before = seq.pending
  if (before <= 0) return seq
  const nextPending = before - 1
  const notice = changed
    ? kind === "undo"
      ? "undone"
      : "redone"
    : kind === "undo"
      ? "nothing to undo"
      : "nothing to redo"
  if (before === 1) {
    const applied =
      state.ok && state.phrase === scene ? applySeqState(seq, state, decks) : { ...seq, error: null }
    return { ...applied, pending: 0, sceneError: null, sceneNotice: notice }
  }
  return { ...seq, pending: nextPending, sceneError: null, sceneNotice: notice }
}

/** Failure of a queued scene/history command: release its pending slot. */
export const seqQueueFailed = (seq: SeqModel, message: string): SeqModel => ({
  ...seq,
  pending: Math.max(0, seq.pending - 1),
  sceneError: message,
})

// ---------------------------------------------------------------------------
// Timing controls

export const seqTimingPatchFor = (field: SeqTimingField, value: number): SeqTimingPatch => {
  const patch: SeqTimingPatch = {
    metronomeMode: null,
    metronomeVolume: null,
    swingAmount: null,
    swingDiv: null,
    quantize: null,
  }
  switch (field) {
    case "metronomeMode":
      return { ...patch, metronomeMode: Math.round(value) }
    case "metronomeVolume":
      return { ...patch, metronomeVolume: value }
    case "swingAmount":
      return { ...patch, swingAmount: value }
    case "swingDiv":
      return { ...patch, swingDiv: Math.round(value) }
    case "quantize":
      return { ...patch, quantize: Math.round(value) }
  }
}

/** Validate a timing input string against the backend ranges (null = invalid). */
export const parseSeqTimingInput = (field: SeqTimingField, raw: string): number | null => {
  const text = raw.trim()
  if (text === "") return null
  const value = Number(text)
  if (!Number.isFinite(value)) return null
  switch (field) {
    case "metronomeMode":
      return Number.isInteger(value) && value >= 0 && value <= 5 ? value : null
    case "metronomeVolume":
      return value >= 0 && value <= 1 ? value : null
    case "swingAmount":
      return value >= 0 && value <= 1 ? value : null
    case "swingDiv":
      return Number.isInteger(value) && value >= 1 && value <= 1024 ? value : null
    case "quantize":
      return Number.isInteger(value) && value >= 0 && value <= 16 ? value : null
  }
}

const withTimingValue = (timing: SeqTiming, field: SeqTimingField, value: number): SeqTiming => {
  switch (field) {
    case "metronomeMode":
      return { ...timing, metronomeMode: Math.round(value) }
    case "metronomeVolume":
      return { ...timing, metronomeVolume: value }
    case "swingAmount":
      return { ...timing, swingAmount: value }
    case "swingDiv":
      return { ...timing, swingDiv: Math.round(value) }
    case "quantize":
      return { ...timing, quantize: Math.round(value) }
  }
}

/** Sync committed timing values from the engine; in-progress drafts survive. */
export const applySeqTiming = (seq: SeqModel, timing: SeqTiming): SeqModel => ({
  ...seq,
  timing,
  timingLoaded: true,
})

export const seqTimingDraftUpdated = (
  seq: SeqModel,
  field: SeqTimingField,
  value: string,
): SeqModel => ({
  ...seq,
  timingDrafts: { ...seq.timingDrafts, [field]: value.slice(0, 12) },
})

export const seqTimingDraftCleared = (seq: SeqModel, field: SeqTimingField): SeqModel => ({
  ...seq,
  timingDrafts: { ...seq.timingDrafts, [field]: null },
})

export const seqTimingCommitted = (
  seq: SeqModel,
  field: SeqTimingField,
  value: number,
): SeqModel => ({
  ...seq,
  timing: withTimingValue(seq.timing, field, value),
  timingDrafts: { ...seq.timingDrafts, [field]: null },
  timingLoaded: true,
  sceneError: null,
  sceneNotice: null,
})

const formatTimingNumber = (value: number): string =>
  Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)))

/** Text shown by a timing control: an uncommitted draft wins over engine values. */
export const seqTimingFieldText = (seq: SeqModel, field: SeqTimingField): string => {
  const draft = seq.timingDrafts[field]
  return draft !== null ? draft : formatTimingNumber(seq.timing[field])
}

// ---------------------------------------------------------------------------
// Recording controls (server-side MIDI capture)

export const SEQ_RECORD_COUNTIN_CHOICES: ReadonlyArray<number> = [0, 1, 2, 4]
export const SEQ_RECORD_QUANTIZE_CHOICES: ReadonlyArray<number> = [
  0.25, 0.5, 1, 2, 3, 4, 6, 8, 16,
]
export const SEQ_RECORD_QUANTIZE_ALLOWED: ReadonlyArray<number> = [
  0.25, 0.5, 1, 2, 3, 4, 6, 8, 16,
]

export const parseSeqRecordCountIn = (raw: string): number | null => {
  const text = raw.trim()
  if (text === "") return null
  const n = Number(text)
  return Number.isInteger(n) && n >= 0 && n <= 4 ? n : null
}

export const parseSeqRecordQuantize = (raw: string): number | null => {
  const text = raw.trim()
  if (text === "") return null
  const n = Number(text)
  return Number.isFinite(n) && SEQ_RECORD_QUANTIZE_ALLOWED.some((v) => Math.abs(v - n) < 1e-9)
    ? n
    : null
}

export const applySeqRecordStatus = (
  state: SeqRecordState,
  status: SeqRecordStatus,
): SeqRecordState => ({
  ...state,
  recording: status.recording,
  phrase: status.phrase,
  chan: status.chan,
  countIn: status.countIn,
  quantize: status.quantize,
  replace: status.replace,
  recorded: status.recorded,
  elapsedSecs: status.elapsedSecs,
  notes: status.notes,
  error: null,
})

export const seqRecordFetched = (
  state: SeqRecordState,
  status: SeqRecordStatus,
): SeqRecordState => applySeqRecordStatus(state, status)

export const seqRecordRequested = (state: SeqRecordState): SeqRecordState => ({
  ...state,
  pending: state.pending + 1,
  error: null,
})

const seqRecordCompleted = (
  state: SeqRecordState,
  status: SeqRecordStatus,
): SeqRecordState => ({
  ...applySeqRecordStatus(state, status),
  pending: Math.max(0, state.pending - 1),
})

export const seqRecordStarted = (
  state: SeqRecordState,
  status: SeqRecordStatus,
  atMs = 0,
): SeqRecordState => ({
  ...seqRecordCompleted(state, status),
  clientNotes: [],
  held: [],
  takeStartedAtMs: Number.isFinite(atMs) ? atMs : 0,
})

export const seqRecordStopped = (
  state: SeqRecordState,
  status: SeqRecordStatus,
): SeqRecordState => ({
  ...seqRecordCompleted(state, status),
  clientCapture: false,
  clientNotes: [],
  held: [],
  takeStartedAtMs: 0,
})

export const seqRecordCancelled = (
  state: SeqRecordState,
  status: SeqRecordStatus,
): SeqRecordState => ({
  ...seqRecordCompleted(state, status),
  clientCapture: false,
  clientNotes: [],
  held: [],
  takeStartedAtMs: 0,
})

/** Merge server-reported preview notes with client-recorded notes and
 * held-note previews (client entries win on the same chan/step/pitch). */
export const seqRecordClientPreview = (
  record: SeqRecordState,
): ReadonlyArray<SeqRecordNote> => {
  const map = new Map<string, SeqRecordNote>()
  const put = (n: SeqRecordNote): void => {
    map.set(`${n.chan}:${n.step}:${n.note}`, n)
  }
  for (const n of record.notes) put(n)
  for (const n of record.clientNotes) put(n)
  for (const h of record.held) {
    put({
      chan: h.chan,
      step: h.step,
      note: h.note,
      velocity: h.velocity,
      duration: h.duration,
      ...(h.offset > 0 ? { offset: h.offset } : {}),
    })
  }
  return [...map.values()].sort((a, b) => a.chan - b.chan || a.step - b.step || a.note - b.note)
}

const dedupeRecordNotes = (notes: ReadonlyArray<SeqRecordNote>): ReadonlyArray<SeqRecordNote> => {
  const map = new Map<string, SeqRecordNote>()
  for (const n of notes) map.set(`${n.chan}:${n.step}:${n.note}`, n)
  return [...map.values()].sort((a, b) => a.chan - b.chan || a.step - b.step || a.note - b.note)
}

/** Start a client-tracked note during a browser-captured take. */
export const seqRecordClientNoteOn = (
  seq: SeqModel,
  chan: number,
  note: number,
  velocity: number,
  atMs?: number,
  latencyMs = 0,
): SeqModel => {
  const record = seq.record
  if (!record.recording || !record.clientCapture) return seq
  const at = atMs !== undefined && Number.isFinite(atMs) ? atMs : seq.clock.atMs
  if (record.countIn > 0 && record.takeStartedAtMs > 0) {
    const tempo = seq.tempo > 0 && Number.isFinite(seq.tempo) ? seq.tempo : 120
    const countInMs = record.countIn * Math.max(1, seq.bpb) * 60000 / tempo
    if (at - record.takeStartedAtMs < countInMs) return seq
  }
  const pitch = clampNote(note)
  const clock = seq.clock
  const latency = Number.isFinite(latencyMs) && latencyMs > 0 ? latencyMs : 0
  const rawStart =
    clock.playing && clock.synced ? seqClockPosition(clock, chan, at - latency).raw : seq.step
  const laneSteps = laneStepsForChan(seq, chan)
  const q = quantizeRecordNote(rawStart, rawStart, record.quantize, laneSteps)
  const held: SeqClientHeldNote = {
    chan,
    note: pitch,
    velocity: clamp(Math.round(velocity), 1, 127),
    rawStart,
    step: q.step,
    offset: q.offset,
    duration: q.duration,
    startedAtMs: at,
  }
  return {
    ...seq,
    record: {
      ...record,
      held: [...record.held.filter((h) => !(h.chan === chan && h.note === pitch)), held],
    },
  }
}

/** Finish a client-tracked note: quantize its start/end and add it to the take. */
export const seqRecordClientNoteOff = (
  seq: SeqModel,
  chan: number,
  note: number,
  atMs?: number,
): SeqModel => {
  const record = seq.record
  if (!record.clientCapture || record.held.length === 0) return seq
  const pitch = clampNote(note)
  const idx = record.held.findIndex((h) => h.chan === chan && h.note === pitch)
  if (idx < 0) return seq
  const held = record.held[idx]!
  const at = atMs !== undefined && Number.isFinite(atMs) ? atMs : held.startedAtMs
  const stepMs = seq.clock.stepMs > 0 && Number.isFinite(seq.clock.stepMs) ? seq.clock.stepMs : 125
  const rawEnd = held.rawStart + Math.max(0, at - held.startedAtMs) / stepMs
  const laneSteps = laneStepsForChan(seq, chan)
  const q = quantizeRecordNote(held.rawStart, rawEnd, record.quantize, laneSteps)
  const completed: SeqRecordNote = {
    chan: held.chan,
    step: q.step,
    note: held.note,
    velocity: held.velocity,
    duration: q.duration,
    ...(q.offset > 0 ? { offset: q.offset } : {}),
  }
  return {
    ...seq,
    record: {
      ...record,
      clientNotes: dedupeRecordNotes([...record.clientNotes, completed]),
      held: record.held.filter((_, i) => i !== idx),
    },
  }
}

/** Finalize any still-held browser notes at stop/blur (provisional grid span). */
export const seqRecordClientFinalizeHeld = (seq: SeqModel): SeqModel => {
  const record = seq.record
  if (!record.clientCapture || record.held.length === 0) return seq
  const notes: SeqRecordNote[] = record.held.map((h) => ({
    chan: h.chan,
    step: h.step,
    note: h.note,
    velocity: h.velocity,
    duration: h.duration,
    ...(h.offset > 0 ? { offset: h.offset } : {}),
  }))
  return {
    ...seq,
    record: {
      ...record,
      clientNotes: dedupeRecordNotes([...record.clientNotes, ...notes]),
      held: [],
    },
  }
}

export const seqRecordActionFailed = (
  state: SeqRecordState,
  message: string,
): SeqRecordState => ({
  ...state,
  pending: Math.max(0, state.pending - 1),
  error: message,
})

export const seqRecordFailed = (state: SeqRecordState, message: string): SeqRecordState => ({
  ...state,
  error: message,
})

export const seqRecordCountInUpdated = (
  state: SeqRecordState,
  raw: string,
): SeqRecordState => {
  const value = parseSeqRecordCountIn(raw)
  return value === null
    ? { ...state, error: "count-in must be 0..4 bars" }
    : { ...state, countIn: value, error: null }
}

export const seqRecordQuantizeUpdated = (
  state: SeqRecordState,
  raw: string,
): SeqRecordState => {
  const value = parseSeqRecordQuantize(raw)
  return value === null
    ? { ...state, error: "invalid quantize grid" }
    : { ...state, quantize: value, error: null }
}

export const seqRecordStatusText = (record: SeqRecordState): string => {
  if (record.error !== null) return `error — ${record.error}`
  if (record.recording) {
    const count = Math.max(record.recorded, seqRecordClientPreview(record).length)
    return `rec ${record.elapsedSecs.toFixed(1)}s · ${count} notes`
  }
  if (record.recorded > 0) return `last take: ${record.recorded} notes`
  return "idle"
}

/** Apply a recording stop reply: always update the recorder status; reconcile
 * the returned scene view through the existing seq edit completion path. */
export const seqRecordStoppedApplied = (
  seq: SeqModel,
  status: SeqRecordStatus,
  view: SeqState | null,
  decks: ReadonlyArray<Deck>,
  scene: number,
): SeqModel => {
  const nextSeq = view === null ? seq : applySeqEditView(seq, view, decks, scene)
  return { ...nextSeq, record: seqRecordStopped(seq.record, status) }
}

// ---------------------------------------------------------------------------
// Song arrangement

export const MAX_ARRANGEMENT_ITEMS = 32
export const MAX_ARRANGEMENT_REPEATS = 32

export const parseSeqArrangementRepeats = (raw: string): number | null => {
  const text = raw.trim()
  if (text === "") return null
  const n = Number(text)
  return Number.isInteger(n) && n >= 1 && n <= MAX_ARRANGEMENT_REPEATS ? n : null
}

export const applySeqArrangementView = (
  state: SeqArrangementState,
  view: SeqArrangementView,
): SeqArrangementState => ({
  ...state,
  loaded: true,
  items: view.items.map((item) => ({ phrase: item.phrase, repeats: item.repeats })),
  loop: view.loop,
  playing: view.playing,
  currentIndex: view.currentIndex,
  currentRepeat: view.currentRepeat,
  error: null,
})

export const seqArrangementAdd = (
  state: SeqArrangementState,
  phrase: number,
): SeqArrangementState => {
  if (state.items.length >= MAX_ARRANGEMENT_ITEMS) {
    return { ...state, error: `arrangement is full (max ${MAX_ARRANGEMENT_ITEMS} items)` }
  }
  const normalized = Number.isInteger(phrase) && phrase >= 0 && phrase <= 255 ? phrase : 0
  return {
    ...state,
    items: [...state.items, { phrase: normalized, repeats: 1 }],
    error: null,
  }
}

export const seqArrangementRemove = (
  state: SeqArrangementState,
  index: number,
): SeqArrangementState => {
  if (!Number.isInteger(index) || index < 0 || index >= state.items.length) return state
  return { ...state, items: state.items.filter((_, i) => i !== index), error: null }
}

export const seqArrangementMove = (
  state: SeqArrangementState,
  index: number,
  delta: number,
): SeqArrangementState => {
  if (delta !== -1 && delta !== 1) return state
  if (!Number.isInteger(index) || index < 0 || index >= state.items.length) return state
  const target = index + delta
  if (target < 0 || target >= state.items.length) return state
  const items = state.items.slice()
  const moved = items.splice(index, 1)[0]
  if (moved === undefined) return state
  items.splice(target, 0, moved)
  return { ...state, items, error: null }
}

export const seqArrangementSetPhrase = (
  state: SeqArrangementState,
  index: number,
  phrase: number,
): SeqArrangementState => {
  if (!Number.isInteger(index) || index < 0 || index >= state.items.length) return state
  if (!Number.isInteger(phrase) || phrase < 0 || phrase > 255) {
    return { ...state, error: "scene index out of range" }
  }
  if (state.items[index]?.phrase === phrase) return state
  return {
    ...state,
    items: state.items.map((item, i) => (i === index ? { ...item, phrase } : item)),
    error: null,
  }
}

export const seqArrangementSetRepeats = (
  state: SeqArrangementState,
  index: number,
  repeats: number,
): SeqArrangementState => {
  if (!Number.isInteger(index) || index < 0 || index >= state.items.length) return state
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > MAX_ARRANGEMENT_REPEATS) {
    return { ...state, error: `repeats must be 1..${MAX_ARRANGEMENT_REPEATS}` }
  }
  if (state.items[index]?.repeats === repeats) return state
  return {
    ...state,
    items: state.items.map((item, i) => (i === index ? { ...item, repeats } : item)),
    error: null,
  }
}

export const seqArrangementSetLoop = (
  state: SeqArrangementState,
  loop: boolean,
): SeqArrangementState => (state.loop === loop ? state : { ...state, loop, error: null })

export const seqArrangementSaveRequested = (
  state: SeqArrangementState,
): SeqArrangementState => ({
  ...state,
  pending: state.pending + 1,
  error: null,
})

export const seqArrangementSaveSucceeded = (
  state: SeqArrangementState,
  view: SeqArrangementView,
): SeqArrangementState => {
  const pending = Math.max(0, state.pending - 1)
  if (pending > 0) {
    // Keep newer optimistic edits; the last queued reply reconciles them.
    return {
      ...state,
      pending,
      playing: view.playing,
      currentIndex: view.currentIndex,
      currentRepeat: view.currentRepeat,
      error: null,
    }
  }
  return { ...applySeqArrangementView(state, view), pending }
}

export const seqArrangementPlayRequested = (
  state: SeqArrangementState,
): SeqArrangementState => ({
  ...state,
  pending: state.pending + 1,
  error: null,
})

export const seqArrangementStopRequested = (
  state: SeqArrangementState,
): SeqArrangementState => ({
  ...state,
  pending: state.pending + 1,
  error: null,
})

export const seqArrangementPlayed = (
  state: SeqArrangementState,
  view: SeqArrangementView,
): SeqArrangementState => ({
  ...applySeqArrangementView(state, view),
  pending: Math.max(0, state.pending - 1),
})

export const seqArrangementStopped = (
  state: SeqArrangementState,
  view: SeqArrangementView,
): SeqArrangementState => ({
  ...applySeqArrangementView(state, view),
  pending: Math.max(0, state.pending - 1),
})

export const seqArrangementPolled = (
  state: SeqArrangementState,
  view: SeqArrangementView,
): SeqArrangementState => applySeqArrangementView(state, view)

export const seqArrangementActionFailed = (
  state: SeqArrangementState,
  operation: "fetch" | "save" | "play" | "stop",
  message: string,
): SeqArrangementState =>
  operation === "fetch"
    ? { ...state, error: message }
    : { ...state, pending: Math.max(0, state.pending - 1), error: message }

export const seqArrangementPollFailed = (
  state: SeqArrangementState,
  message: string,
): SeqArrangementState => ({ ...state, error: message })

export const seqArrangementSelectedPhrase = (view: SeqArrangementView): number | null => {
  if (view.currentIndex === null) return null
  return view.items[view.currentIndex]?.phrase ?? null
}

export const seqArrangementStatusText = (state: SeqArrangementState): string => {
  if (state.error !== null) return `error — ${state.error}`
  if (state.playing) {
    const index = state.currentIndex
    const item = index !== null ? state.items[index] : undefined
    if (item !== undefined && index !== null) {
      return `playing ${index + 1}/${state.items.length} · repeat ${state.currentRepeat}/${item.repeats}`
    }
    return "playing"
  }
  if (state.items.length === 0) return state.loaded ? "no items" : "loading…"
  return `${state.items.length} item${state.items.length === 1 ? "" : "s"}${state.loop ? " · loop" : ""}`
}
