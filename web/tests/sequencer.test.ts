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
  noteEditOpsBetween,
  noteSpan,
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
  quantizeRecordNote,
  seqClockPosition,
  seqRollClearSelection,
  seqRollCopy,
  seqRollCut,
  seqRollDeleteNote,
  seqRollDeleteSelection,
  seqRollDragCancel,
  seqRollDragEnd,
  seqRollDragEnter,
  seqRollDragStart,
  seqRollDuplicate,
  seqRollEraseEnter,
  seqRollEraseStart,
  seqRollInvertSelection,
  seqRollMarqueeEnter,
  seqRollMarqueeStart,
  seqRollMoveEnter,
  seqRollMoveStart,
  seqRollNudge,
  seqRollPaste,
  seqRollRangeEnter,
  seqRollRangeStart,
  seqRollResizeEnter,
  seqRollResizeStart,
  seqRollSelectAll,
  seqRollSelectNote,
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
    const paint = seqPaintNote(invalid, decks, 2, 0, 60)
    expect(paint.requests[0]).toMatchObject({ _tag: "NoteAdd", velocity: 1, duration: 1 })
  })

  test("drag start paints empty cells only; covered notes are moved/resized, not erased", () => {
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
    expect(painted.requests).toEqual([])
    expect(painted.seq.pending).toBe(0)
    expect(painted.seq.rollDrag).toEqual({
      _tag: "Paint",
      deckId: 2,
      pointerId: 7,
      base: [],
      baseSelection: [],
    })
    expect(seqLaneNotes(laneOr(painted.seq, decks, 0))).toEqual([
      { step: 3, note: 62, velocity: 110, duration: 4 },
    ])

    const { decks: metaDecks, seq: withNote } = applyMeta({
      0: [{ step: 0, note: 60, velocity: 90, duration: 4 }],
    })
    // Pointer-down on a covered cell is not a paint gesture.
    const covered = seqRollDragStart(withNote, metaDecks, 2, 2, 60, 9)
    expect(covered).toEqual({ seq: withNote, requests: [] })
    expect(seqLaneNotes(laneOr(withNote, metaDecks, 0))).toEqual([
      { step: 0, note: 60, velocity: 90, duration: 4 },
    ])
  })

  test("drag enter paints idempotently without overlapping or duplicating notes", () => {
    const decks = decksOf(baseModel())
    const empty = { ...EMPTY_SEQ, rollVelocity: 110, rollDuration: 4 }
    const started = seqRollDragStart(empty, decks, 2, 3, 62, 7)
    expect(started.seq.rollDrag).toEqual({
      _tag: "Paint",
      deckId: 2,
      pointerId: 7,
      base: [],
      baseSelection: [],
    })

    // Re-entering the same cell (or its own tail) is a no-op.
    const again = seqRollDragEnter(started.seq, decks, 2, 3, 62, 7)
    expect(again.requests).toEqual([])
    expect(again.seq).toBe(started.seq)
    const ownTail = seqRollDragEnter(started.seq, decks, 2, 4, 62, 7)
    expect(ownTail.requests).toEqual([])
    expect(ownTail.seq).toBe(started.seq)

    // Another pitch in a covered step is still a distinct note.
    const next = seqRollDragEnter(started.seq, decks, 2, 4, 63, 7)
    expect(next.requests).toEqual([])
    expect(next.seq.pending).toBe(started.seq.pending)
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

  test("drag end commits one atomic Notes batch for the painted stroke", () => {
    const decks = decksOf(baseModel())
    const started = seqRollDragStart(EMPTY_SEQ, decks, 2, 1, 60, 7)
    expect(seqRollDragEnd(started.seq, decks, 8)).toEqual({ seq: started.seq, requests: [] })
    const extended = seqRollDragEnter(started.seq, decks, 2, 3, 62, 7)
    const ended = seqRollDragEnd(extended.seq, decks, 7)
    expect(ended.seq.rollDrag).toBeNull()
    expect(ended.seq.pending).toBe(1)
    expect(ended.seq.lanes).toEqual(extended.seq.lanes)
    expect(ended.requests).toEqual([
      {
        _tag: "Notes",
        phrase: 0,
        chan: 0,
        notes: [
          { step: 1, note: 60, velocity: 100, duration: 1 },
          { step: 3, note: 62, velocity: 100, duration: 1 },
        ],
      },
    ])
  })

  test("plain click selects without deleting; erase drag removes touched notes atomically", () => {
    const one = { step: 0, note: 60, velocity: 90, duration: 4 }
    const { decks, seq } = applyMeta({ 0: [one] })
    // Plain click (MoveStart + DragEnd on the same cell) keeps and selects the note.
    const clickStart = seqRollMoveStart(seq, decks, 2, 2, 60, 5)
    expect(clickStart.seq.rollSelection).toEqual([{ step: 0, note: 60 }])
    const clickEnd = seqRollDragEnd(clickStart.seq, decks, 5)
    expect(clickEnd.requests).toEqual([])
    expect(seqLaneNotes(laneOr(clickEnd.seq, decks, 0))).toEqual([one])

    // Select tool click behaves the same; dragging out and back is a no-op drag.
    const selectTool = { ...seq, rollTool: "select" as const }
    const selectStart = seqRollMoveStart(selectTool, decks, 2, 2, 60, 6)
    const selectEnd = seqRollDragEnd(selectStart.seq, decks, 6)
    expect(selectEnd.requests).toEqual([])
    expect(seqLaneNotes(laneOr(selectEnd.seq, decks, 0))).toEqual([one])
    expect(selectEnd.seq.rollSelection).toEqual([{ step: 0, note: 60 }])
    const dragStart = seqRollMoveStart(seq, decks, 2, 2, 60, 7)
    const dragOut = seqRollMoveEnter(dragStart.seq, decks, 2, 3, 60, 7)
    const dragBack = seqRollMoveEnter(dragOut.seq, decks, 2, 2, 60, 7)
    const dragEnd = seqRollDragEnd(dragBack.seq, decks, 7)
    expect(dragEnd.requests).toEqual([])
    expect(seqLaneNotes(laneOr(dragEnd.seq, decks, 0))).toEqual([one])

    // Right-click/erase drag previews removals locally, then commits one batch.
    const two = { step: 6, note: 64, velocity: 110, duration: 2 }
    const multi = applyMeta({ 0: [one, two] })
    const eraseStart = seqRollEraseStart(multi.seq, multi.decks, 2, 2, 60, 7)
    expect(eraseStart.requests).toEqual([])
    expect(eraseStart.seq.pending).toBe(multi.seq.pending)
    expect(seqLaneNotes(laneOr(eraseStart.seq, multi.decks, 0))).toEqual([two])
    const eraseEnter = seqRollEraseEnter(eraseStart.seq, multi.decks, 2, 6, 64, 7)
    expect(eraseEnter.requests).toEqual([])
    expect(seqLaneNotes(laneOr(eraseEnter.seq, multi.decks, 0))).toEqual([])
    const eraseEnd = seqRollDragEnd(eraseEnter.seq, multi.decks, 7)
    expect(eraseEnd.requests).toEqual([
      {
        _tag: "Notes",
        phrase: 0,
        chan: 0,
        notes: [
          { step: 0, note: 60, remove: true },
          { step: 6, note: 64, remove: true },
        ],
      },
    ])
    expect(eraseEnd.seq.pending).toBe(multi.seq.pending + 1)

    // Canceling an erase restores the preview and prior selection.
    const selected = { ...multi.seq, rollSelection: [{ step: 0, note: 60 }, { step: 6, note: 64 }] }
    const cancelStart = seqRollEraseStart(selected, multi.decks, 2, 2, 60, 8)
    const canceled = seqRollDragCancel(cancelStart.seq, multi.decks, 8)
    expect(seqLaneNotes(laneOr(canceled, multi.decks, 0))).toEqual([one, two])
    expect(canceled.rollSelection).toEqual([{ step: 0, note: 60 }, { step: 6, note: 64 }])
    expect(canceled.rollDrag).toBeNull()

    // Erase tool dragging from an empty cell into a note also removes it.
    const emptyStart = seqRollEraseStart(multi.seq, multi.decks, 2, 10, 60, 9)
    const hovered = seqRollEraseEnter(emptyStart.seq, multi.decks, 2, 6, 64, 9)
    expect(seqLaneNotes(laneOr(hovered.seq, multi.decks, 0))).toEqual([one])

    // Invert selection flips the selected notes across the lane.
    const inverted = seqRollInvertSelection(
      { ...multi.seq, rollSelection: [{ step: 0, note: 60 }] },
      multi.decks,
      2,
    )
    expect(inverted.rollSelection).toEqual([{ step: 6, note: 64 }])
  })

  test("client clock evaluates fractional steps and quantizes start/duration to grid", () => {
    const clock = {
      playing: true,
      synced: true,
      atMs: 1000,
      stepMs: 125,
      anchors: [{ chan: 2, step: 3.5, len: 16 }],
      length: 16,
    }
    const pos = seqClockPosition(clock, 2, 1250)
    expect(pos.raw).toBeCloseTo(5.5, 6)
    expect(pos.wrapped).toBeCloseTo(5.5, 6)
    expect(pos.step).toBe(5)
    expect(pos.len).toBe(16)
    const wrapped = seqClockPosition({ ...clock, anchors: [{ chan: 2, step: 15.5, len: 16 }] }, 2, 1125)
    expect(wrapped.wrapped).toBeCloseTo(0.5, 6)
    expect(wrapped.step).toBe(0)
    expect(seqClockPosition({ ...clock, playing: false }, 2, 1250)).toEqual({
      raw: 0,
      wrapped: 0,
      step: 0,
      len: 16,
    })

    expect(quantizeRecordNote(2.4, 6.2, 4, 16)).toEqual({ step: 4, offset: 0, duration: 4 })
    expect(quantizeRecordNote(1.0, 7.0, 4, 16)).toEqual({ step: 0, offset: 0, duration: 8 })
    expect(quantizeRecordNote(2.0, 2.1, 4, 16)).toEqual({ step: 4, offset: 0, duration: 4 })
    expect(quantizeRecordNote(0.4, 1.8, 1, 16)).toEqual({ step: 0, offset: 0, duration: 2 })
    expect(quantizeRecordNote(15.5, 16.2, 1, 16)).toEqual({ step: 0, offset: 0, duration: 1 })
    expect(quantizeRecordNote(0.0, 100.0, 4, 16)).toEqual({ step: 0, offset: 0, duration: 16 })
    expect(quantizeRecordNote(31.0, 34.0, 4, 32)).toEqual({ step: 0, offset: 0, duration: 4 })
    // Sub-step grids: half-step and quarter-step quantization keep offset + span.
    expect(quantizeRecordNote(0.3, 1.8, 0.5, 16)).toEqual({ step: 0, offset: 0.5, duration: 1.5 })
    expect(quantizeRecordNote(1.1, 1.3, 0.25, 16)).toEqual({ step: 1, offset: 0, duration: 0.25 })
    expect(quantizeRecordNote(15.8, 16.3, 0.5, 16)).toEqual({ step: 0, offset: 0, duration: 0.5 })
  })

  test("playhead poll jitter does not yank the free-running clock", () => {
    const model = baseModel()
    const decks = decksOf(model)
    let seq = applySeqState(EMPTY_SEQ, seqStateFixture(), decks)
    const playhead = (position: number, step: number, extra: Partial<Record<string, unknown>> = {}) => ({
      ok: true,
      beat: 0,
      playing: true,
      playingSequences: 1,
      step,
      position,
      tempo: 120,
      bpb: 4,
      stepsPerBeat: 4,
      decks: [{ chan: 0, playState: 1, playStep: step, position }],
      ...extra,
    })
    seq = applySeqPlayhead(seq, playhead(1, 1) as never, 1000, 20)
    const anchored = seq.clock
    expect(anchored.synced).toBe(true)
    expect(anchored.anchors[0]?.step).toBeCloseTo(1.08, 6)

    // 1 s later the local clock predicts raw 9.08 (wrapped 9.08), but a slow
    // 166 ms poll reports 9.2 (wrapped 9.2). Its noisy half-RTT correction
    // would jump the anchor; the high-RTT guard keeps the free-running clock.
    const noisy = applySeqPlayhead(seq, playhead(9.2, 9) as never, 2000, 166)
    expect(noisy.clock).toEqual(anchored)
    // Even a clean poll with sub-threshold drift leaves the anchor alone.
    const small = applySeqPlayhead(seq, playhead(9.2, 9) as never, 2000, 20)
    expect(small.clock).toEqual(anchored)

    // A genuine seek re-anchors; RTT correction is clamped to avoid spikes.
    const seek = applySeqPlayhead(seq, playhead(5, 5) as never, 2000, 166)
    expect(seek.clock.atMs).toBe(2000)
    expect(seek.clock.anchors[0]?.step).toBeCloseTo(5.32, 6)
    // Initial high-RTT anchor also clamps the half-RTT correction.
    const fresh = applySeqPlayhead(
      applySeqState(EMPTY_SEQ, seqStateFixture(), decks),
      playhead(4, 4) as never,
      3000,
      400,
    )
    expect(fresh.clock.anchors[0]?.step).toBeCloseTo(4.32, 6)
  })

  test("sub-step offset notes keep offsets through coverage and edit diffs", () => {
    const note = { step: 2, note: 60, velocity: 100, duration: 0.5, offset: 0.75 }
    expect(noteSpan(note)).toBe(2)
    const lane: SeqLane = {
      chan: 0,
      note: 60,
      vel: 100,
      steps: 16,
      notes: [{ step: 2, notes: [60] }],
      meta: [note],
    }
    expect(noteCovering(lane, 2, 60)?.offset).toBe(0.75)
    expect(noteCovering(lane, 3, 60)?.step).toBe(2)
    expect(noteEditOpsBetween([], [note])).toEqual([
      { step: 2, note: 60, velocity: 100, duration: 0.5, offset: 0.75 },
    ])
    expect(noteEditOpsBetween([note], [{ ...note, step: 4 }])).toEqual([
      { step: 2, note: 60, remove: true },
      { step: 4, note: 60, velocity: 100, duration: 0.5, offset: 0.75 },
    ])
    const copied: SeqModel = { ...EMPTY_SEQ, rollClipboard: [note], rollTimeRange: { start: 4, end: 4 } }
    const pasted = seqRollPaste(copied, decksOf(baseModel()), 2)
    expect(pasted.requests[0]).toMatchObject({
      _tag: "Notes",
      notes: [{ step: 4, note: 60, velocity: 100, duration: 0.5, offset: 0.75 }],
    })
  })

  test("move drag previews locally then commits one atomic Notes batch", () => {
    const { decks, seq } = applyMeta({
      0: [
        { step: 4, note: 60, velocity: 90, duration: 2 },
        { step: 8, note: 64, velocity: 100, duration: 1 },
      ],
    })
    const started = seqRollMoveStart(seq, decks, 2, 4, 60, 7)
    expect(started.requests).toEqual([])
    expect(started.seq.pending).toBe(seq.pending)
    expect(started.seq.rollDrag?._tag).toBe("Move")
    expect(started.seq.rollSelection).toEqual([{ step: 4, note: 60 }])

    // Dragging two steps right and one semitone up previews without a request.
    const moved = seqRollMoveEnter(started.seq, decks, 2, 6, 61, 7)
    expect(moved.requests).toEqual([])
    expect(moved.seq.pending).toBe(seq.pending)
    expect(seqLaneNotes(laneOr(moved.seq, decks, 0))).toEqual([
      { step: 6, note: 61, velocity: 90, duration: 2 },
      { step: 8, note: 64, velocity: 100, duration: 1 },
    ])
    expect(moved.seq.rollSelection).toEqual([{ step: 6, note: 61 }])

    // Stale pointer/deck updates are ignored.
    expect(seqRollMoveEnter(moved.seq, decks, 2, 7, 61, 99).seq).toBe(moved.seq)
    expect(seqRollMoveEnter(moved.seq, decks, 3, 7, 61, 7).seq).toBe(moved.seq)

    const ended = seqRollDragEnd(moved.seq, decks, 7)
    expect(ended.seq.rollDrag).toBeNull()
    expect(ended.seq.pending).toBe(seq.pending + 1)
    expect(ended.requests).toEqual([
      {
        _tag: "Notes",
        phrase: 0,
        chan: 0,
        notes: [
          { step: 4, note: 60, remove: true },
          { step: 6, note: 61, velocity: 90, duration: 2 },
        ],
      },
    ])
    // Note: started.seq had selection [] and delta 0, but this test moved
    // before release; the drag-out-and-back case above covers the click guard.

    // Cancel restores the pre-drag lane and selection.
    const canceled = seqRollDragCancel(moved.seq, decks, 7)
    expect(canceled.rollDrag).toBeNull()
    expect(canceled.rollSelection).toEqual([])
    expect(seqLaneNotes(laneOr(canceled, decks, 0))).toEqual(seqLaneNotes(laneOr(seq, decks, 0)))
  })

  test("move drag translates the whole selection and clamps to the lane and MIDI range", () => {
    const { decks, seq } = applyMeta({
      0: [
        { step: 0, note: 60, velocity: 90, duration: 1 },
        { step: 4, note: 64, velocity: 100, duration: 2 },
      ],
    })
    let s = seqRollSelectAll(seq, decks, 2)
    const started = seqRollMoveStart(s, decks, 2, 4, 64, 3)
    expect(started.seq.rollSelection).toEqual([
      { step: 0, note: 60 },
      { step: 4, note: 64 },
    ])
    // Moving left by 4 would push the first note below step 0: clamp to -0? (it is already 0 => delta 0).
    const blocked = seqRollMoveEnter(started.seq, decks, 2, 0, 64, 3)
    expect(seqLaneNotes(laneOr(blocked.seq, decks, 0))).toEqual(seqLaneNotes(laneOr(seq, decks, 0)))
    // Drag up 100 semitones clamps at 127 for the higher note (64 + 63).
    const up = seqRollMoveEnter(started.seq, decks, 2, 4, 127, 3)
    expect(seqLaneNotes(laneOr(up.seq, decks, 0)).map((n) => n.note)).toEqual([123, 127])
    // Down to the right edge clamps so durations stay inside the 16-step lane.
    const right = seqRollMoveEnter(started.seq, decks, 2, 14, 64, 3)
    const notes = seqLaneNotes(laneOr(right.seq, decks, 0))
    expect(notes.map((n) => n.step)).toEqual([10, 14])
    expect(notes.every((n) => n.step + noteSpan(n) <= 16)).toBe(true)
  })

  test("resize drag changes the note end (and all selected notes) with one batch", () => {
    const { decks, seq } = applyMeta({
      0: [
        { step: 0, note: 60, velocity: 90, duration: 2 },
        { step: 6, note: 64, velocity: 100, duration: 2 },
      ],
    })
    const started = seqRollResizeStart(seq, decks, 2, 0, 60, 11)
    expect(started.requests).toEqual([])
    expect(started.seq.rollSelection).toEqual([{ step: 0, note: 60 }])
    // Drag the right edge from step 1 to step 4 => duration 5.
    const resized = seqRollResizeEnter(started.seq, decks, 2, 4, 60, 11)
    expect(resized.requests).toEqual([])
    expect(seqLaneNotes(laneOr(resized.seq, decks, 0))[0]).toEqual({
      step: 0,
      note: 60,
      velocity: 90,
      duration: 5,
    })
    const ended = seqRollDragEnd(resized.seq, decks, 11)
    expect(ended.requests).toEqual([
      {
        _tag: "Notes",
        phrase: 0,
        chan: 0,
        notes: [
          { step: 0, note: 60, remove: true },
          { step: 0, note: 60, velocity: 90, duration: 5 },
        ],
      },
    ])
    expect(ended.seq.pending).toBe(seq.pending + 1)

    // Multi-selection resize applies the same delta to every selected note.
    const all = seqRollSelectAll(seq, decks, 2)
    const multiStart = seqRollResizeStart(all, decks, 2, 0, 60, 12)
    const multi = seqRollResizeEnter(multiStart.seq, decks, 2, 2, 60, 12)
    expect(seqLaneNotes(laneOr(multi.seq, decks, 0)).map((n) => n.duration)).toEqual([3, 3])
    // Shrinking never goes below one step.
    const shrunk = seqRollResizeEnter(multiStart.seq, decks, 2, 0, 60, 12)
    expect(seqLaneNotes(laneOr(shrunk.seq, decks, 0)).map((n) => n.duration)).toEqual([1, 1])
    // Max clamp stops at the lane length.
    const maxed = seqRollResizeEnter(multiStart.seq, decks, 2, 15, 60, 12)
    const notes = seqLaneNotes(laneOr(maxed.seq, decks, 0))
    expect(notes.every((n) => n.step + noteSpan(n) <= 16)).toBe(true)
  })

  test("marquee and ruler range select intersecting notes; additive marquee unions", () => {
    const { decks, seq } = applyMeta({
      0: [
        { step: 0, note: 60, velocity: 90, duration: 4 },
        { step: 6, note: 64, velocity: 100, duration: 2 },
        { step: 8, note: 67, velocity: 100, duration: 1 },
      ],
    })
    // Marquee covers steps 3..7 at pitch 60: the first note's tail intersects.
    const mStart = seqRollMarqueeStart(seq, decks, 2, 3, 60, 5, false)
    const mEnter = seqRollMarqueeEnter(mStart.seq, decks, 2, 7, 60, 5)
    const mEnd = seqRollDragEnd(mEnter.seq, decks, 5)
    expect(mEnd.seq.rollSelection).toEqual([{ step: 0, note: 60 }])
    expect(mEnd.seq.rollDrag).toBeNull()

    // Additive marquee keeps the previous selection.
    const addStart = seqRollMarqueeStart(mEnd.seq, decks, 2, 8, 67, 6, true)
    const addEnd = seqRollDragEnd(addStart.seq, decks, 6)
    expect(addEnd.seq.rollSelection).toEqual([
      { step: 0, note: 60 },
      { step: 8, note: 67 },
    ])

    // Ruler drag over steps 5..7 selects notes overlapping that range.
    const rStart = seqRollRangeStart(seq, decks, 2, 5, 8)
    const rEnter = seqRollRangeEnter(rStart.seq, decks, 2, 7, 8)
    expect(rEnter.seq.rollTimeRange).toEqual({ start: 5, end: 7 })
    expect(rEnter.seq.rollSelection).toEqual([{ step: 6, note: 64 }])
    const rEnd = seqRollDragEnd(rEnter.seq, decks, 8)
    expect(rEnd.seq.rollTimeRange).toEqual({ start: 5, end: 7 })
    expect(rEnd.seq.rollDrag).toBeNull()

    // Cancel restores the previous range and selection.
    const canceled = seqRollDragCancel(rEnter.seq, decks, 8)
    expect(canceled.rollTimeRange).toBeNull()
    expect(canceled.rollSelection).toEqual([])
  })

  test("select note/all/clear, copy, cut, paste, duplicate, delete and nudge", () => {
    const { decks, seq } = applyMeta({
      0: [
        { step: 0, note: 60, velocity: 90, duration: 2 },
        { step: 6, note: 64, velocity: 100, duration: 2 },
      ],
    })
    const one = seqRollSelectNote(seq, decks, 2, 1, 60, false)
    expect(one.rollSelection).toEqual([{ step: 0, note: 60 }])
    const toggled = seqRollSelectNote(one, decks, 2, 0, 60, true)
    expect(toggled.rollSelection).toEqual([])
    expect(seqRollSelectAll(seq, decks, 2).rollSelection).toHaveLength(2)
    expect(seqRollClearSelection(one).rollSelection).toEqual([])

    // Copy stores the selected note; paste anchors at the time-range start.
    const copied = seqRollCopy(one, decks, 2)
    expect(copied.rollClipboard).toEqual([{ step: 0, note: 60, velocity: 90, duration: 2 }])
    const range = { ...copied, rollTimeRange: { start: 4, end: 6 } }
    const pasted = seqRollPaste(range, decks, 2)
    expect(pasted.requests).toEqual([
      {
        _tag: "Notes",
        phrase: 0,
        chan: 0,
        notes: [{ step: 4, note: 60, velocity: 90, duration: 2 }],
      },
    ])
    expect(pasted.seq.rollSelection).toEqual([{ step: 4, note: 60 }])
    expect(pasted.seq.pending).toBe(seq.pending + 1)

    // Duplicate moves the selection right by the time-range width (2 -> +3).
    const ranged = { ...one, rollTimeRange: { start: 0, end: 2 } }
    const dup = seqRollDuplicate(ranged, decks, 2)
    expect(dup.requests[0]).toMatchObject({
      _tag: "Notes",
      notes: [{ step: 3, note: 60, velocity: 90, duration: 2 }],
    })
    expect(dup.seq.rollSelection).toEqual([{ step: 3, note: 60 }])

    // Cut copies and removes the selection in one batch.
    const cut = seqRollCut(one, decks, 2)
    expect(cut.seq.rollClipboard).toEqual([{ step: 0, note: 60, velocity: 90, duration: 2 }])
    expect(cut.requests[0]).toMatchObject({
      _tag: "Notes",
      notes: [{ step: 0, note: 60, remove: true }],
    })
    expect(cut.seq.rollSelection).toEqual([])

    // Delete selection / right-click delete one note.
    const del = seqRollDeleteSelection(one, decks, 2)
    expect(del.requests[0]).toMatchObject({
      _tag: "Notes",
      notes: [{ step: 0, note: 60, remove: true }],
    })
    const delOne = seqRollDeleteNote(seq, decks, 2, 6, 64)
    expect(delOne.requests[0]).toMatchObject({
      _tag: "Notes",
      notes: [{ step: 6, note: 64, remove: true }],
    })
    expect(seqRollDeleteSelection(seq, decks, 2).requests).toEqual([])

    // Nudge moves the selection one step/semitone (clamped) and does not mutate without selection.
    expect(seqRollNudge(seq, decks, 2, 1, 0).requests).toEqual([])
    const nudged = seqRollNudge(one, decks, 2, 1, 1)
    expect(nudged.requests[0]).toMatchObject({
      _tag: "Notes",
      notes: [
        { step: 0, note: 60, remove: true },
        { step: 1, note: 61, velocity: 90, duration: 2 },
      ],
    })
  })

  test("noteEditOpsBetween diffs keys and changed velocity/duration; overlapping noteCovering prefers starts", () => {
    expect(
      noteEditOpsBetween(
        [
          { step: 0, note: 60, velocity: 90, duration: 4 },
          { step: 1, note: 62, velocity: 80, duration: 1 },
        ],
        [
          { step: 0, note: 60, velocity: 90, duration: 5 },
          { step: 2, note: 62, velocity: 80, duration: 1 },
        ],
      ),
    ).toEqual([
      { step: 0, note: 60, remove: true },
      { step: 1, note: 62, remove: true },
      { step: 0, note: 60, velocity: 90, duration: 5 },
      { step: 2, note: 62, velocity: 80, duration: 1 },
    ])
    const { decks, seq } = applyMeta({
      0: [
        { step: 0, note: 60, velocity: 90, duration: 8 },
        { step: 5, note: 60, velocity: 100, duration: 2 },
      ],
    })
    const lane = laneOr(seq, decks, 0)
    expect(noteCovering(lane, 4, 60)?.step).toBe(0)
    expect(noteCovering(lane, 5, 60)?.step).toBe(5)
    expect(noteCovering(lane, 6, 60)?.step).toBe(5)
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
