import { describe, expect, test } from "bun:test"
import { EMPTY_SEQ, type SeqLane, type SeqNote } from "../domain/model.js"
import { decksOf } from "../core/decks.js"
import {
  applySeqPlayhead,
  applySeqState,
  DEFAULT_STEPS,
  laneForDeck,
  laneOr,
  noteAt,
  noteCovering,
  notesAt,
  playStepFor,
  seqPaintNote,
  seqCapture,
  seqClearAll,
  seqClearLane,
  seqEditFailed,
  seqEditSucceeded,
  seqLaneNotes,
  seqLengthChoices,
  seqPollFailed,
  seqPollPlayhead,
  seqPollState,
  seqRollDragEnd,
  seqRollDragEnter,
  seqRollDragStart,
  seqSetLength,
  seqSetNotePref,
  seqSetTempo,
  seqStart,
  seqStop,
  seqToggle,
  seqToggleRoll,
  stepsFor,
  upsertLane,
} from "../core/sequencer.js"
import { baseModel, seqStateFixture } from "./fixtures.js"

const setup = () => {
  const model = baseModel()
  return { decks: decksOf(model), seq: { ...EMPTY_SEQ } }
}

describe("sequencer pure core", () => {
  test("toggle adds default note and emits NoteAdd, then removes with NoteRemove", () => {
    const { decks, seq } = setup()
    const added = seqToggle(seq, decks, 2, 0)
    expect(added.requests).toEqual([{ _tag: "NoteAdd", phrase: 0, chan: 0, step: 0, note: 60, velocity: 100, duration: 1 }])
    expect(added.seq.pending).toBe(1)
    expect(notesAt(laneOr(added.seq, decks, 0), 0)).toEqual([60])
    expect(stepsFor(added.seq, decks, 2)).toBe(DEFAULT_STEPS)

    const removed = seqToggle(added.seq, decks, 2, 0)
    expect(removed.requests).toEqual([{ _tag: "NoteRemove", phrase: 0, chan: 0, step: 0, note: 60 }])
    expect(removed.seq.pending).toBe(2)
    expect(notesAt(laneOr(removed.seq, decks, 0), 0)).toEqual([])
  })

  test("toggle on existing multi-note step removes every note and counts pending per request", () => {
    const { decks, seq } = setup()
    let s = seq
    s = seqToggleRoll(s, decks, 2, 3, 64).seq
    s = seqToggleRoll(s, decks, 2, 3, 67).seq
    expect(s.pending).toBe(2)
    const tr = seqToggle(s, decks, 2, 3)
    expect(tr.requests).toEqual([
      { _tag: "NoteRemove", phrase: 0, chan: 0, step: 3, note: 64 },
      { _tag: "NoteRemove", phrase: 0, chan: 0, step: 3, note: 67 },
    ])
    expect(tr.seq.pending).toBe(4)
    expect(notesAt(laneOr(tr.seq, decks, 0), 3)).toEqual([])
  })

  test("roll toggles one pitch and keeps sorted unique notes", () => {
    const { decks, seq } = setup()
    let r = seqToggleRoll(seq, decks, 2, 4, 70)
    expect(r.requests).toEqual([{ _tag: "NoteAdd", phrase: 0, chan: 0, step: 4, note: 70, velocity: 100, duration: 1 }])
    r = seqToggleRoll(r.seq, decks, 2, 4, 62)
    expect(notesAt(laneOr(r.seq, decks, 0), 4)).toEqual([62, 70])
    r = seqToggleRoll(r.seq, decks, 2, 4, 70)
    expect(r.requests).toEqual([{ _tag: "NoteRemove", phrase: 0, chan: 0, step: 4, note: 70 }])
    expect(notesAt(laneOr(r.seq, decks, 0), 4)).toEqual([62])
  })

  test("capture writes at the deck's playhead step only while playing / dedupes", () => {
    const { decks, seq } = setup()
    const idle = seqCapture(seq, decks, 2, 64)
    // idle capture still works at step 0 in old API when transport stopped (playStep returns 0)
    expect(idle.requests).toEqual([{ _tag: "NoteAdd", phrase: 0, chan: 0, step: 0, note: 64, velocity: 100, duration: 1 }])
    const playing = {
      ...seq,
      playing: true,
      step: 7,
      playSteps: [{ chan: 0, step: 5 }],
    }
    expect(playStepFor(playing, 0)).toBe(5)
    const cap = seqCapture(playing, decks, 2, 64)
    expect(cap.requests).toEqual([{ _tag: "NoteAdd", phrase: 0, chan: 0, step: 5, note: 64, velocity: 100, duration: 1 }])
    expect(seqCapture(cap.seq, decks, 2, 64).requests).toEqual([])
  })

  test("clear all clears lane notes and emits one global clear", () => {
    const { decks, seq } = setup()
    const withNotes = seqToggle(seqToggleRoll(seq, decks, 2, 1, 60).seq, decks, 3, 2).seq
    const cl = seqClearAll(withNotes)
    expect(cl.requests).toEqual([{ _tag: "Clear", phrase: 0, chan: null }])
    expect(cl.seq.pending).toBe(withNotes.pending + 1)
    expect(laneOr(cl.seq, decks, 0).notes).toEqual([])
    expect(laneOr(cl.seq, decks, 1).notes).toEqual([])
  })

  test("tempo validates, clamps and rounds", () => {
    const { seq } = setup()
    expect(seqSetTempo(seq, Number.NaN)).toEqual({ seq, requests: [] })
    const fast = seqSetTempo(seq, 9999)
    expect(fast.seq.tempo).toBe(300)
    expect(fast.requests).toEqual([{ _tag: "Tempo", bpm: 300 }])
    const low = seqSetTempo(seq, 1.234)
    expect(low.seq.tempo).toBe(30)
    expect(seqSetTempo(seq, 132.555).seq.tempo).toBe(132.56)
  })

  test("length sets steps, prunes out-of-range notes and updates max length", () => {
    const { decks, seq } = setup()
    let s = seqToggle(seq, decks, 2, 0).seq
    s = seqToggle(s, decks, 2, 15).seq
    const tr = seqSetLength(s, decks, 2, 8)
    expect(tr.requests).toEqual([{ _tag: "Length", phrase: 0, chan: 0, steps: 8 }])
    const lane = laneOr(tr.seq, decks, 0)
    expect(lane.steps).toBe(8)
    expect(notesAt(lane, 15)).toEqual([])
    expect(notesAt(lane, 0)).toEqual([60])
    expect(tr.seq.length).toBe(16)
    const big = seqSetLength(tr.seq, decks, 2, 64)
    expect(big.seq.length).toBe(64)
    expect(seqSetLength(seq, decks, 999, 16).requests).toEqual([])
  })

  test("note preference updates lane note without issuing an API request", () => {
    const { decks, seq } = setup()
    const s = seqSetNotePref(seq, decks, 2, 75)
    expect(laneOr(s, decks, 0).note).toBe(75)
    expect(s.notePrefs).toEqual([{ chan: 0, note: 75 }])
    expect(seqToggle(s, decks, 2, 0).requests[0]).toMatchObject({ _tag: "NoteAdd", note: 75 })
    expect(seqSetNotePref(s, decks, 2, 999).notePrefs).toEqual([{ chan: 0, note: 127 }])
  })

  test("start/stop are guarded and emit transport", () => {
    const { seq } = setup()
    const started = seqStart(seq)
    expect(started.requests).toEqual([{ _tag: "Transport", action: "start" }])
    expect(started.seq).toMatchObject({ playing: true, step: 0, pending: 1 })
    expect(seqStart(started.seq)).toEqual({ seq: started.seq, requests: [] })
    const stopped = seqStop(started.seq)
    expect(stopped.requests).toEqual([{ _tag: "Transport", action: "stop" }])
    expect(stopped.seq).toMatchObject({ playing: false, step: 0, pending: 2 })
    expect(seqStop(stopped.seq)).toEqual({ seq: stopped.seq, requests: [] })
  })

  test("applySeqState rebuilds lanes and prefs survive", () => {
    const model = baseModel()
    const decks = decksOf(model)
    let seq = seqSetNotePref({ ...EMPTY_SEQ }, decks, 2, 66)
    seq = applySeqState(seq, seqStateFixture(), decks)
    expect(seq.loaded).toBe(true)
    expect(seq.length).toBe(16)
    expect(seq.tempo).toBe(120)
    expect(seq.lanes.map((l) => l.chan)).toEqual([0, 1])
    expect(laneOr(seq, decks, 0).note).toBe(66)
    expect(seqLaneNotes(laneOr(seq, decks, 0))).toEqual([
      { step: 0, note: 60, velocity: 100, duration: 1 },
      { step: 2, note: 67, velocity: 90, duration: 1 },
    ])
    expect(laneOr(seq, decks, 2).note).toBe(55)
  })

  test("polled state/playhead only apply when no local edit is pending", () => {
    const model = baseModel()
    const decks = decksOf(model)
    const seq = { ...EMPTY_SEQ, pending: 1 }
    const state = seqStateFixture() as SeqState
    expect(seqPollState(seq, state, decks)).toBe(seq)
    const applied = seqPollState({ ...seq, pending: 0 }, state, decks)
    expect(applied.loaded).toBe(true)
    expect(seqPollPlayhead({ ...seq, pending: 1 }, { ok: true, beat: 1, playing: true, playingSequences: 1, step: 4, decks: [] })).toEqual(seq)
    const ph = seqPollPlayhead(applied, { ok: true, beat: 1, playing: true, playingSequences: 1, step: 4, decks: [{ chan: 0, playState: 1, playStep: 4 }] })
    expect(ph.playing).toBe(true)
    expect(ph.step).toBe(4)
    expect(ph.playSteps).toEqual([{ chan: 0, step: 4 }])
    expect(applySeqPlayhead(ph, { ok: true, beat: 2, playing: false, playingSequences: 0, step: 0, decks: [] })).toMatchObject({ playing: false, step: 0 })
    expect(seqPollFailed(ph, "boom").error).toBe("boom")
  })

  test("queued mutation results only reconcile the last pending edit", () => {
    const model = baseModel()
    const decks = decksOf(model)
    let seq = seqToggle(EMPTY_SEQ, decks, 2, 0).seq
    seq = seqToggle(seq, decks, 2, 1).seq
    expect(seq.pending).toBe(2)
    // first completion carries a server state that lacks the second optimistic edit
    const mid = seqEditSucceeded(seq, seqStateFixture(), decks)
    expect(mid.pending).toBe(1)
    expect(notesAt(laneOr(mid, decks, 0), 1)).toEqual([60]) // optimistic kept
    const done = seqEditSucceeded(mid, seqStateFixture(), decks)
    expect(done.pending).toBe(0)
    expect(notesAt(laneOr(done, decks, 0), 1)).toEqual([]) // last response applied atomically
    const failed = seqEditFailed({ ...seq, pending: 1 }, "nope")
    expect(failed.pending).toBe(0)
    expect(failed.error).toBe("nope")
    expect(seqEditFailed({ ...seq, pending: 0 }, "x").pending).toBe(0)
  })

  test("helpers", () => {
    const model = baseModel()
    const decks = decksOf(model)
    expect(laneForDeck(EMPTY_SEQ, decks, 999).chan).toBe(0)
    expect(upsertLane(EMPTY_SEQ, { chan: 2, note: 55, vel: 100, steps: 32, notes: [] }).length).toBe(32)
    expect(seqLengthChoices(16)).toEqual([16, 32, 48, 64])
    expect(seqLengthChoices(24)).toEqual([16, 24, 32, 48, 64])
  })
})

const applyMeta = (notesByChan: Readonly<Record<number, ReadonlyArray<SeqNote>>>) => {
  const model = baseModel()
  const decks = decksOf(model)
  const state = seqStateFixture()
  const stateWith = {
    ...state,
    decks: state.decks.map((d) => {
      const notes = notesByChan[d.chan]
      return notes === undefined ? d : { ...d, notes: [...notes] }
    }),
  }
  return { decks, seq: applySeqState({ ...EMPTY_SEQ }, stateWith, decks) }
}

describe("drag piano roll pure core", () => {
  test("lanes from state preserve note meta and legacy lanes derive starts", () => {
    const notes: ReadonlyArray<SeqNote> = [
      { step: 0, note: 60, velocity: 90, duration: 4 },
      { step: 4, note: 64, velocity: 110, duration: 2.5 },
    ]
    const { decks, seq } = applyMeta({ 0: notes })
    const lane = laneOr(seq, decks, 0)
    expect(lane.meta).toEqual(notes)
    expect(seqLaneNotes(lane)).toEqual(notes)
    expect(notesAt(lane, 0)).toEqual([60])
    expect(notesAt(lane, 4)).toEqual([64])
    expect(seqLaneNotes(laneOr(seq, decks, 1))).toEqual([])

    const legacy: SeqLane = {
      chan: 0,
      note: 60,
      vel: 88,
      steps: 16,
      notes: [{ step: 2, notes: [60, 64] }],
    }
    expect(seqLaneNotes(legacy)).toEqual([
      { step: 2, note: 60, velocity: 88, duration: 1 },
      { step: 2, note: 64, velocity: 88, duration: 1 },
    ])
    expect(noteCovering(legacy, 2, 60)).toEqual({ step: 2, note: 60, velocity: 88, duration: 1 })
    expect(noteCovering(legacy, 3, 60)).toBeNull()
  })

  test("noteCovering spans ceil(duration) steps and clicking a tail erases the owner", () => {
    const { decks, seq } = applyMeta({
      0: [
        { step: 0, note: 60, velocity: 90, duration: 4 },
        { step: 5, note: 64, velocity: 110, duration: 2.5 },
      ],
    })
    const lane = laneOr(seq, decks, 0)
    const owner = { step: 0, note: 60, velocity: 90, duration: 4 }
    expect(noteCovering(lane, 0, 60)).toEqual(owner)
    expect(noteCovering(lane, 3, 60)).toEqual(owner)
    expect(noteCovering(lane, 4, 60)).toBeNull()
    expect(noteCovering(lane, 2, 61)).toBeNull()
    expect(noteAt(lane, 0, 60)).toEqual(owner)
    expect(noteAt(lane, 2, 60)).toBeNull()
    // 2.5 steps rounds up to 3 covered steps (5, 6, 7).
    expect(noteCovering(lane, 6, 64)).toEqual({ step: 5, note: 64, velocity: 110, duration: 2.5 })
    expect(noteCovering(lane, 7, 64)).toEqual({ step: 5, note: 64, velocity: 110, duration: 2.5 })
    expect(noteCovering(lane, 8, 64)).toBeNull()

    const erased = seqToggleRoll(seq, decks, 2, 2, 60)
    expect(erased.requests).toEqual([{ _tag: "NoteRemove", phrase: 0, chan: 0, step: 0, note: 60 }])
    expect(erased.seq.pending).toBe(seq.pending + 1)
    const after = laneOr(erased.seq, decks, 0)
    expect(noteCovering(after, 0, 60)).toBeNull()
    expect(seqLaneNotes(after)).toEqual([{ step: 5, note: 64, velocity: 110, duration: 2.5 }])

    // Clicking a start cell toggles the same owning note off.
    const toggled = seqToggleRoll(seq, decks, 2, 0, 60)
    expect(toggled.requests).toEqual([{ _tag: "NoteRemove", phrase: 0, chan: 0, step: 0, note: 60 }])
  })

  test("new notes use roll velocity and duration defaults with sanitization", () => {
    const decks = decksOf(baseModel())
    const seq = { ...EMPTY_SEQ, rollVelocity: 140, rollDuration: 8 }
    const roll = seqToggleRoll(seq, decks, 2, 3, 62)
    expect(roll.requests).toEqual([
      { _tag: "NoteAdd", phrase: 0, chan: 0, step: 3, note: 62, velocity: 127, duration: 8 },
    ])
    expect(seqLaneNotes(laneOr(roll.seq, decks, 0))).toEqual([
      { step: 3, note: 62, velocity: 127, duration: 8 },
    ])
    const stepToggle = seqToggle(seq, decks, 2, 1)
    expect(stepToggle.requests[0]).toMatchObject({ _tag: "NoteAdd", velocity: 127, duration: 8 })
    const invalid = { ...EMPTY_SEQ, rollVelocity: 0, rollDuration: 3 }
    const paint = seqRollDragStart(invalid, decks, 2, 0, 60, 1)
    expect(paint.requests[0]).toMatchObject({ _tag: "NoteAdd", velocity: 1, duration: 1 })
  })

  test("drag start paints empty cells and starts erase mode on notes or tails", () => {
    const decks = decksOf(baseModel())
    const empty = { ...EMPTY_SEQ, rollVelocity: 110, rollDuration: 4 }
    const single = seqPaintNote(empty, decks, 2, 3, 62)
    expect(single.requests).toEqual([
      { _tag: "NoteAdd", phrase: 0, chan: 0, step: 3, note: 62, velocity: 110, duration: 4 },
    ])
    expect(single.seq.pending).toBe(1)
    // A cell covered by the painted note's duration is not repainted.
    expect(seqPaintNote(single.seq, decks, 2, 4, 62)).toEqual({
      seq: single.seq,
      requests: [],
    })
    const painted = seqRollDragStart(empty, decks, 2, 3, 62, 7)
    expect(painted.requests).toEqual([
      { _tag: "NoteAdd", phrase: 0, chan: 0, step: 3, note: 62, velocity: 110, duration: 4 },
    ])
    expect(painted.seq.pending).toBe(1)
    expect(painted.seq.rollDrag).toEqual({ deckId: 2, pointerId: 7, mode: "paint" })
    expect(seqLaneNotes(laneOr(painted.seq, decks, 0))).toEqual([
      { step: 3, note: 62, velocity: 110, duration: 4 },
    ])

    const { decks: metaDecks, seq: withNote } = applyMeta({
      0: [{ step: 0, note: 60, velocity: 90, duration: 4 }],
    })
    const erased = seqRollDragStart(withNote, metaDecks, 2, 2, 60, 9)
    expect(erased.requests).toEqual([
      { _tag: "NoteRemove", phrase: 0, chan: 0, step: 0, note: 60 },
    ])
    expect(erased.seq.pending).toBe(withNote.pending + 1)
    expect(erased.seq.rollDrag).toEqual({ deckId: 2, pointerId: 9, mode: "erase" })
    expect(seqLaneNotes(laneOr(erased.seq, metaDecks, 0))).toEqual([])
  })

  test("drag enter paints idempotently without overlapping or duplicating notes", () => {
    const decks = decksOf(baseModel())
    const empty = { ...EMPTY_SEQ, rollVelocity: 110, rollDuration: 4 }
    const started = seqRollDragStart(empty, decks, 2, 3, 62, 7)
    expect(started.seq.rollDrag).toEqual({ deckId: 2, pointerId: 7, mode: "paint" })

    // Re-entering the same cell (or its own tail) is a no-op.
    const again = seqRollDragEnter(started.seq, decks, 2, 3, 62, 7)
    expect(again.requests).toEqual([])
    expect(again.seq).toBe(started.seq)
    const ownTail = seqRollDragEnter(started.seq, decks, 2, 4, 62, 7)
    expect(ownTail.requests).toEqual([])
    expect(ownTail.seq).toBe(started.seq)

    // Another pitch in a covered step is still a distinct note.
    const next = seqRollDragEnter(started.seq, decks, 2, 4, 63, 7)
    expect(next.requests).toEqual([
      { _tag: "NoteAdd", phrase: 0, chan: 0, step: 4, note: 63, velocity: 110, duration: 4 },
    ])
    expect(next.seq.pending).toBe(started.seq.pending + 1)
    expect(seqLaneNotes(laneOr(next.seq, decks, 0)).map((n) => [n.step, n.note])).toEqual([
      [3, 62],
      [4, 63],
    ])

    // Wrong pointer or deck, or no active drag, is ignored.
    expect(seqRollDragEnter(started.seq, decks, 2, 5, 64, 8).requests).toEqual([])
    expect(seqRollDragEnter(started.seq, decks, 2, 5, 64, 8).seq).toBe(started.seq)
    expect(seqRollDragEnter(started.seq, decks, 3, 5, 64, 7).seq).toBe(started.seq)
    expect(seqRollDragEnter(empty, decks, 2, 5, 64, 7).seq).toBe(empty)
  })

  test("erase drag removes the owning note of a tail and is idempotent", () => {
    const { decks, seq } = applyMeta({
      0: [
        { step: 0, note: 60, velocity: 90, duration: 4 },
        { step: 5, note: 64, velocity: 110, duration: 2 },
      ],
    })
    // Start erase on the first note's start cell, then sweep across the tail of the second.
    const started = seqRollDragStart(seq, decks, 2, 0, 60, 5)
    expect(started.seq.rollDrag).toEqual({ deckId: 2, pointerId: 5, mode: "erase" })
    expect(started.requests).toEqual([
      { _tag: "NoteRemove", phrase: 0, chan: 0, step: 0, note: 60 },
    ])
    const swept = seqRollDragEnter(started.seq, decks, 2, 6, 64, 5)
    expect(swept.requests).toEqual([
      { _tag: "NoteRemove", phrase: 0, chan: 0, step: 5, note: 64 },
    ])
    expect(swept.seq.pending).toBe(started.seq.pending + 1)
    expect(seqLaneNotes(laneOr(swept.seq, decks, 0))).toEqual([])
    const again = seqRollDragEnter(swept.seq, decks, 2, 6, 64, 5)
    expect(again.requests).toEqual([])
    expect(again.seq).toBe(swept.seq)
  })

  test("drag end clears only the matching pointer", () => {
    const decks = decksOf(baseModel())
    const started = seqRollDragStart(EMPTY_SEQ, decks, 2, 1, 60, 7)
    expect(seqRollDragEnd(started.seq, 8)).toBe(started.seq)
    const ended = seqRollDragEnd(started.seq, 7)
    expect(ended.rollDrag).toBeNull()
    expect(ended.pending).toBe(started.seq.pending)
    expect(ended.lanes).toEqual(started.seq.lanes)
  })

  test("clear lane clears only the target lane and emits Clear with chan", () => {
    const { decks, seq } = applyMeta({
      0: [{ step: 0, note: 60, velocity: 90, duration: 4 }],
      1: [{ step: 2, note: 65, velocity: 80, duration: 2 }],
    })
    const cleared = seqClearLane(seq, decks, 2, 3)
    expect(cleared.requests).toEqual([{ _tag: "Clear", phrase: 3, chan: 0 }])
    expect(cleared.seq.pending).toBe(seq.pending + 1)
    expect(laneOr(cleared.seq, decks, 0).notes).toEqual([])
    expect(laneOr(cleared.seq, decks, 0).meta).toEqual([])
    expect(laneOr(cleared.seq, decks, 1).notes).toEqual([{ step: 2, notes: [65] }])
    expect(laneOr(cleared.seq, decks, 1).meta).toEqual([
      { step: 2, note: 65, velocity: 80, duration: 2 },
    ])
    expect(seqClearLane(seq, decks, 999, 0)).toEqual({ seq, requests: [] })
  })

  test("clear all clears note meta on every lane", () => {
    const { decks, seq } = applyMeta({
      0: [{ step: 0, note: 60, velocity: 90, duration: 4 }],
      1: [{ step: 2, note: 65, velocity: 80, duration: 2 }],
    })
    const cleared = seqClearAll(seq)
    expect(cleared.requests).toEqual([{ _tag: "Clear", phrase: 0, chan: null }])
    expect(laneOr(cleared.seq, decks, 0).meta).toEqual([])
    expect(laneOr(cleared.seq, decks, 1).meta).toEqual([])
    expect(laneOr(cleared.seq, decks, 0).notes).toEqual([])
  })

  test("length changes prune meta for steps at or beyond the new length", () => {
    const { decks, seq } = applyMeta({
      0: [
        { step: 0, note: 60, velocity: 90, duration: 4 },
        { step: 4, note: 64, velocity: 100, duration: 1 },
      ],
    })
    const shortened = seqSetLength(seq, decks, 2, 2)
    expect(shortened.requests).toEqual([
      { _tag: "Length", phrase: 0, chan: 0, steps: 2 },
    ])
    const lane = laneOr(shortened.seq, decks, 0)
    expect(lane.meta).toEqual([{ step: 0, note: 60, velocity: 90, duration: 4 }])
    expect(notesAt(lane, 4)).toEqual([])
    expect(notesAt(lane, 0)).toEqual([60])
  })
})

type SeqState = ReturnType<typeof seqStateFixture>
