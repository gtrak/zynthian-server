import { describe, expect, test } from "bun:test"
import { EMPTY_SEQ } from "../domain/model.js"
import { decksOf } from "../core/decks.js"
import {
  applySeqPlayhead,
  applySeqState,
  DEFAULT_STEPS,
  laneForDeck,
  laneOr,
  notesAt,
  playStepFor,
  seqCapture,
  seqClearAll,
  seqEditFailed,
  seqEditSucceeded,
  seqLaneNotes,
  seqLengthChoices,
  seqPollFailed,
  seqPollPlayhead,
  seqPollState,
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
      { step: 2, note: 67, velocity: 100, duration: 1 },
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

type SeqState = ReturnType<typeof seqStateFixture>
