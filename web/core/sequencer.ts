// Pure functional core for the engine-backed sequencer UI. Optimistic edits,
// pending-command reconciliation, row derivation and playhead application are
// all pure transitions returning [nextSeq, requests].

import type {
  Deck,
  SeqArrangementState,
  SeqArrangementView,
  SeqLane,
  SeqModel,
  SeqPlayhead,
  SeqSceneSummary,
  SeqState,
  SeqStepNotes,
  SeqNote,
  SeqRollDrag,
  SeqRecordState,
  SeqRecordStatus,
  SeqTiming,
  SeqTimingField,
} from "../domain/model.js"
import type { SeqHistoryKind } from "../domain/messages.js"
import type { SeqRequest, SeqTimingPatch } from "../domain/commands.js"
import {
  DEFAULT_NOTE_DURATION,
  DEFAULT_NOTE_VELOCITY,
  MAX_TEMPO,
  MIN_TEMPO,
  clampNote,
  deckChannel,
  defaultSeqNote,
} from "./pitch.js"
import { clampRollVelocity, sanitizeRollDuration } from "./prefs.js"

export const SEQ_HINT = "one row per deck — tap steps to build a pattern"
export const SEQ_ROLL_HINT =
  "drag to paint / erase notes · gate + velocity set new notes · ± oct moves pitch window"
export const DEFAULT_STEPS = 16

export const notesAt = (lane: SeqLane, step: number): ReadonlyArray<number> =>
  lane.notes.find((n) => n.step === step)?.notes ?? []

const sortMeta = (meta: ReadonlyArray<SeqNote>): ReadonlyArray<SeqNote> =>
  [...meta].sort((a, b) => a.step - b.step || a.note - b.note)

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

const noteSpan = (n: SeqNote): number =>
  Math.max(1, Number.isFinite(n.duration) ? Math.ceil(n.duration) : 1)

/** The note whose start/pitch matches the cell and whose duration covers `step`. */
export const noteCovering = (lane: SeqLane, step: number, note: number): SeqNote | null =>
  seqLaneNotes(lane).find(
    (n) => n.note === note && n.step <= step && step < n.step + noteSpan(n),
  ) ?? null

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

/** Paint one note with the current roll defaults when the cell is uncovered. */
export const seqPaintNote = (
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

/** Start a roll pointer gesture: paints empty cells, erases notes (incl. tails). */
export const seqRollDragStart = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
  phrase = 0,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  if (deck === null || !stepInRange(lane, step)) return { seq, requests: [] }
  const covering = noteCovering(lane, step, pitch)
  if (covering !== null) {
    const drag: SeqRollDrag = { deckId, pointerId, mode: "erase" }
    const nextLane = withMeta(
      lane,
      seqLaneNotes(lane).filter((n) => !(n.step === covering.step && n.note === pitch)),
    )
    return {
      seq: addPending(upsertLane({ ...seq, rollDrag: drag }, nextLane), 1),
      requests: [{ _tag: "NoteRemove", phrase, chan, step: covering.step, note: pitch }],
    }
  }
  const painted = seqPaintNote(seq, decks, deckId, step, pitch, phrase)
  if (painted.requests.length === 0) return { seq, requests: [] }
  const drag: SeqRollDrag = { deckId, pointerId, mode: "paint" }
  return { seq: { ...painted.seq, rollDrag: drag }, requests: painted.requests }
}

/** Continue the active roll gesture; idempotent on covered/empty cells. */
export const seqRollDragEnter = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
  pointerId: number,
  phrase = 0,
): SeqTransition => {
  const drag = seq.rollDrag
  if (drag === null || drag.pointerId !== pointerId || drag.deckId !== deckId) {
    return { seq, requests: [] }
  }
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  if (deck === null || !stepInRange(lane, step)) return { seq, requests: [] }
  const covering = noteCovering(lane, step, pitch)
  if (drag.mode === "paint") {
    if (covering !== null) return { seq, requests: [] }
    return seqPaintNote(seq, decks, deckId, step, pitch, phrase)
  }
  if (covering === null) return { seq, requests: [] }
  const nextLane = withMeta(
    lane,
    seqLaneNotes(lane).filter((n) => !(n.step === covering.step && n.note === pitch)),
  )
  return {
    seq: addPending(upsertLane(seq, nextLane), 1),
    requests: [{ _tag: "NoteRemove", phrase, chan, step: covering.step, note: pitch }],
  }
}

export const seqRollDragEnd = (seq: SeqModel, pointerId: number): SeqModel =>
  seq.rollDrag !== null && seq.rollDrag.pointerId === pointerId
    ? { ...seq, rollDrag: null }
    : seq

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
    seq: addPending({ ...seq, playing: true, step: 0 }, 1),
    requests: [{ _tag: "Transport", action: "start" }],
  }
}

export const seqStop = (seq: SeqModel): SeqTransition => {
  if (!seq.playing) return { seq, requests: [] }
  return {
    seq: addPending({ ...seq, playing: false, step: 0 }, 1),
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
  const lanes = lanesFromState(seq, state, decks)
  return {
    ...seq,
    loaded: true,
    phrase: state.phrase,
    error: null,
    tempo: state.tempo,
    bpb: state.bpb,
    beat: state.beat,
    playing: state.playing,
    step: state.step,
    length: Math.max(DEFAULT_STEPS, ...state.decks.map((d) => d.steps)),
    lanes,
    playSteps: state.decks.map((d) => ({ chan: d.chan, step: d.playStep })),
  }
}

export const applySeqPlayhead = (seq: SeqModel, playhead: SeqPlayhead): SeqModel => {
  const playSteps = playhead.decks.map((d) => ({ chan: d.chan, step: d.playStep }))
  const wasPlaying = seq.playing
  return {
    ...seq,
    error: null,
    beat: playhead.beat,
    playing: playhead.playing,
    step: playhead.playing ? playhead.step : 0,
    playSteps,
    // On stop the old UI reset the displayed playhead to none; view derives
    // playing/step from this model, so keeping step 0 is equivalent.
    ...(wasPlaying && !playhead.playing ? { step: 0 } : {}),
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
  if (seq.pending !== 0 || !state.ok || state.phrase !== scene) return seq
  return applySeqState(seq, state, decks)
}

export const seqPollPlayhead = (seq: SeqModel, playhead: SeqPlayhead): SeqModel => {
  if (seq.pending !== 0 || !playhead.ok) return seq
  return applySeqPlayhead(seq, playhead)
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
export const SEQ_RECORD_QUANTIZE_CHOICES: ReadonlyArray<number> = [1, 2, 4, 8, 16]
export const SEQ_RECORD_QUANTIZE_ALLOWED: ReadonlyArray<number> = [1, 2, 3, 4, 6, 8, 16]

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
  return Number.isInteger(n) && SEQ_RECORD_QUANTIZE_ALLOWED.includes(n) ? n : null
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
): SeqRecordState => seqRecordCompleted(state, status)

export const seqRecordStopped = (
  state: SeqRecordState,
  status: SeqRecordStatus,
): SeqRecordState => seqRecordCompleted(state, status)

export const seqRecordCancelled = (
  state: SeqRecordState,
  status: SeqRecordStatus,
): SeqRecordState => seqRecordCompleted(state, status)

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
  if (record.recording) return `rec ${record.elapsedSecs.toFixed(1)}s · ${record.recorded} notes`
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
