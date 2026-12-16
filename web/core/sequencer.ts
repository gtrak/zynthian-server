// Pure functional core for the engine-backed sequencer UI. Optimistic edits,
// pending-command reconciliation, row derivation and playhead application are
// all pure transitions returning [nextSeq, requests].

import type { Deck, SeqLane, SeqModel, SeqPlayhead, SeqState, SeqStepNotes, SeqNote } from "../domain/model.js"
import type { SeqRequest } from "../domain/commands.js"
import {
  DEFAULT_NOTE_DURATION,
  DEFAULT_NOTE_VELOCITY,
  MAX_TEMPO,
  MIN_TEMPO,
  clampNote,
  deckChannel,
  defaultSeqNote,
} from "./pitch.js"

export const SEQ_HINT = "one row per deck — tap steps to build a pattern"
export const DEFAULT_STEPS = 16

export const notesAt = (lane: SeqLane, step: number): ReadonlyArray<number> =>
  lane.notes.find((n) => n.step === step)?.notes ?? []

const sortStepNotes = (notes: ReadonlyArray<SeqStepNotes>): ReadonlyArray<SeqStepNotes> =>
  notes
    .filter((n) => n.notes.length > 0)
    .map((n) => ({ step: n.step, notes: Array.from(new Set(n.notes)).sort((a, b) => a - b) }))
    .sort((a, b) => a.step - b.step)

const withNotes = (lane: SeqLane, step: number, notes: ReadonlyArray<number>): SeqLane => {
  const next: SeqStepNotes[] = lane.notes
    .filter((n) => n.step !== step)
    .map((n) => ({ step: n.step, notes: [...n.notes] }))
  if (notes.length > 0) {
    next.push({ step, notes: Array.from(new Set(notes)).sort((a, b) => a - b) })
  }
  return { ...lane, notes: sortStepNotes(next) }
}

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
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  if (deck === null || !stepInRange(lane, step)) return { seq, requests: [] }
  const existing = notesAt(lane, step)
  if (existing.length > 0) {
    const nextLane = withNotes(lane, step, [])
    return {
      seq: addPending(upsertLane(seq, nextLane), existing.length),
      requests: existing.map((note) => ({ _tag: "NoteRemove", chan, step, note })),
    }
  }
  const note = lane.note
  return {
    seq: addPending(upsertLane(seq, withNotes(lane, step, [note])), 1),
    requests: [
      { _tag: "NoteAdd", chan, step, note, velocity: lane.vel, duration: DEFAULT_NOTE_DURATION },
    ],
  }
}

export const seqToggleRoll = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  step: number,
  note: number,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  if (deck === null || !stepInRange(lane, step)) return { seq, requests: [] }
  const cur = notesAt(lane, step)
  if (cur.includes(pitch)) {
    const next = cur.filter((n) => n !== pitch)
    return {
      seq: addPending(upsertLane(seq, withNotes(lane, step, next)), 1),
      requests: [{ _tag: "NoteRemove", chan, step, note: pitch }],
    }
  }
  return {
    seq: addPending(upsertLane(seq, withNotes(lane, step, [...cur, pitch])), 1),
    requests: [
      { _tag: "NoteAdd", chan, step, note: pitch, velocity: lane.vel, duration: DEFAULT_NOTE_DURATION },
    ],
  }
}

/** Capture a played note into the deck pattern at the engine's current step. */
export const seqCapture = (
  seq: SeqModel,
  decks: ReadonlyArray<Deck>,
  deckId: number,
  note: number,
): SeqTransition => {
  const { deck, chan, lane } = laneForDeck(seq, decks, deckId)
  const pitch = clampNote(note)
  if (deck === null) return { seq, requests: [] }
  const step = playStepFor(seq, chan)
  if (!stepInRange(lane, step)) return { seq, requests: [] }
  const cur = notesAt(lane, step)
  if (cur.includes(pitch)) return { seq, requests: [] }
  return {
    seq: addPending(upsertLane(seq, withNotes(lane, step, [...cur, pitch])), 1),
    requests: [
      { _tag: "NoteAdd", chan, step, note: pitch, velocity: lane.vel, duration: DEFAULT_NOTE_DURATION },
    ],
  }
}

/** Clear all deck patterns (the clear button clears every lane). */
export const seqClearAll = (seq: SeqModel): SeqTransition => {
  const lanes = seq.lanes.map((l) => ({ ...l, notes: [] }))
  return {
    seq: addPending({ ...seq, lanes }, 1),
    requests: [{ _tag: "Clear", chan: null }],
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
): SeqTransition => {
  if (!Number.isFinite(raw)) return { seq, requests: [] }
  const deck = decks.find((d) => d.id === deckId) ?? null
  if (deck === null) return { seq, requests: [] }
  const chan = deckChannel(deck)
  const steps = Math.max(1, Math.min(4096, Math.round(raw)))
  const lane = laneOr(seq, decks, chan)
  const pruned: SeqLane = {
    ...lane,
    steps,
    notes: lane.notes.filter((n) => n.step < steps),
  }
  const next = addPending(upsertLane(seq, pruned), 1)
  return { seq: next, requests: [{ _tag: "Length", chan, steps }] }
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
    const byStep = new Map<number, number[]>()
    for (const n of d.notes) {
      const cur = byStep.get(n.step)
      if (cur === undefined) byStep.set(n.step, [n.note])
      else if (!cur.includes(n.note)) cur.push(n.note)
    }
    const notes: SeqStepNotes[] = []
    for (const [step, pitches] of byStep) {
      notes.push({ step, notes: pitches.slice().sort((a, b) => a - b) })
    }
    notes.sort((a, b) => a.step - b.step)
    return {
      chan: d.chan,
      note: defaultSeqNote(decks, seq.notePrefs, d.chan),
      vel: DEFAULT_NOTE_VELOCITY,
      steps: d.steps,
      notes,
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

/** Apply a polled full state only when no local edit is in flight. */
export const seqPollState = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
): SeqModel => {
  if (seq.pending !== 0 || !state.ok) return seq
  return applySeqState(seq, state, decks)
}

export const seqPollPlayhead = (seq: SeqModel, playhead: SeqPlayhead): SeqModel => {
  if (seq.pending !== 0 || !playhead.ok) return seq
  return applySeqPlayhead(seq, playhead)
}

export const seqPollFailed = (seq: SeqModel, message: string): SeqModel => ({ ...seq, error: message })

/** Apply the result of a queued mutation: only the last pending edit reconciles rows. */
export const seqEditSucceeded = (
  seq: SeqModel,
  state: SeqState,
  decks: ReadonlyArray<Deck>,
): SeqModel => {
  const before = seq.pending
  if (before <= 0) return seq
  const nextPending = before - 1
  if (before === 1) {
    return { ...applySeqState(seq, state, decks), pending: 0 }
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

/** Sorted notes for display; old render used all notes including duplicates deduped. */
export const seqLaneNotes = (lane: SeqLane): ReadonlyArray<SeqNote> =>
  lane.notes.flatMap((n) =>
    n.notes.map((note) => ({ step: n.step, note, velocity: lane.vel, duration: DEFAULT_NOTE_DURATION })),
  )
