import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { DEFAULT_PROPS, EMPTY_MODEL, type AppModel } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd } from "../domain/commands.js"
import { update } from "../core/update.js"
import { keyDownMessage } from "../core/shortcuts.js"
import {
  RawSeqArrangementReply,
  RawSeqRecordReply,
  normalizeSeqArrangementReply,
  normalizeSeqArrangementView,
  normalizeSeqRecordReply,
  normalizeSeqRecordStatus,
} from "../core/normalize.js"
import {
  applySeqArrangementView,
  applySeqEditView,
  applySeqPlayhead,
  applySeqRecordStatus,
  applySeqState,
  parseSeqArrangementRepeats,
  parseSeqRecordCountIn,
  parseSeqRecordQuantize,
  seqArrangementActionFailed,
  seqArrangementAdd,
  seqArrangementMove,
  seqArrangementPlayRequested,
  seqArrangementPlayed,
  seqArrangementPollFailed,
  seqArrangementPolled,
  seqArrangementRemove,
  seqArrangementSaveRequested,
  seqArrangementSaveSucceeded,
  seqArrangementSelectedPhrase,
  seqArrangementSetLoop,
  seqArrangementSetPhrase,
  seqArrangementSetRepeats,
  seqArrangementStatusText,
  seqArrangementStopRequested,
  seqArrangementStopped,
  seqRecordActionFailed,
  seqRecordCancelled,
  seqRecordCountInUpdated,
  seqRecordFailed,
  seqRecordFetched,
  seqRecordClientPreview,
  seqRecordQuantizeUpdated,
  seqRecordStatusText,
  seqRecordRequested,
  seqRecordStarted,
  seqRecordStatusText,
  seqRecordStopped,
  seqRecordStoppedApplied,
} from "../core/sequencer.js"
import { decksOf } from "../core/decks.js"
import {
  baseModel,
  seqArrangementViewFixture,
  seqRecordStatusFixture,
  seqScenesFixture,
  seqStateFixture,
  seqTimingFixture,
} from "./fixtures.js"

const step = (m: AppModel, msg: AppMessage) => update(m, msg)

const loadedModel = (): AppModel => {
  const m = baseModel()
  return {
    ...m,
    seqScene: 0,
    seq: {
      ...m.seq,
      loaded: true,
      scenes: seqScenesFixture(),
      scenesLoaded: true,
      timing: seqTimingFixture(),
      timingLoaded: true,
      record: { ...m.seq.record },
      arrangement: { ...m.seq.arrangement, loaded: true },
    },
  }
}

const withArrangement = (
  items: ReadonlyArray<{ readonly phrase: number; readonly repeats: number }>,
  extra: { readonly loop?: boolean; readonly playing?: boolean; readonly pending?: number } = {},
): AppModel => {
  const m = loadedModel()
  return {
    ...m,
    seq: {
      ...m.seq,
      arrangement: {
        ...m.seq.arrangement,
        loaded: true,
        items: items.map((item) => ({ phrase: item.phrase, repeats: item.repeats })),
        loop: extra.loop ?? false,
        playing: extra.playing ?? false,
        pending: extra.pending ?? 0,
      },
    },
  }
}

const tags = (cmds: ReadonlyArray<CoreCmd>) => cmds.map((c) => c._tag)

describe("record normalizers", () => {
  test("status tolerates camelCase and snake_case, clamps ranges and defaults", () => {
    const raw = Schema.decodeUnknownSync(RawSeqRecordReply)({
      ok: true,
      recording: true,
      phrase: 2,
      chan: 3,
      countIn: 1,
      quantize: 4,
      replace: true,
      recorded: 5,
      elapsedSecs: 1.5,
      extra: "ignored",
    })
    const normalized = normalizeSeqRecordReply(raw)
    expect(normalized.ok).toBe(true)
    expect(normalized.status).toEqual({
      recording: true,
      phrase: 2,
      chan: 3,
      countIn: 1,
      quantize: 4,
      replace: true,
      recorded: 5,
      elapsedSecs: 1.5,
      notes: [],
    })
    expect(normalized.recorded).toBe(5)
    expect(normalized.channels).toEqual([])
    expect(normalized.view).toBeNull()

    const snake = normalizeSeqRecordStatus({
      count_in: 2,
      elapsed_secs: 0.25,
      quantize: 16,
      chan: null,
    })
    expect(snake.countIn).toBe(2)
    expect(snake.elapsedSecs).toBe(0.25)
    expect(snake.quantize).toBe(16)
    expect(snake.chan).toBeNull()

    const defaults = normalizeSeqRecordReply({})
    expect(defaults.ok).toBe(true)
    expect(defaults.error).toBeNull()
    expect(defaults.status).toEqual({
      recording: false,
      phrase: 0,
      chan: null,
      countIn: 0,
      quantize: 1,
      replace: false,
      recorded: 0,
      elapsedSecs: 0,
      notes: [],
    })

    const clamped = normalizeSeqRecordReply({
      phrase: 300,
      chan: 99,
      countIn: 9,
      quantize: 5,
      recorded: -4,
      elapsedSecs: -1,
    })
    expect(clamped.status.phrase).toBe(255)
    expect(clamped.status.chan).toBe(15)
    expect(clamped.status.countIn).toBe(4)
    expect(clamped.status.quantize).toBe(1)
    expect(clamped.status.recorded).toBe(0)
    expect(clamped.status.elapsedSecs).toBe(0)

    const failed = normalizeSeqRecordReply({ ok: false, error: "already recording" })
    expect(failed.ok).toBe(false)
    expect(failed.error).toBe("already recording")
  })

  test("record status normalizes live preview notes and skips invalid entries", () => {
    const normalized = normalizeSeqRecordReply({
      recording: true,
      phrase: 2,
      quantize: 4,
      recorded: 2,
      notes: [
        { chan: 1, step: 4, note: 60, velocity: 100, duration: 4 },
        { chan: 99, step: -3, note: 200, velocity: 0, duration: 0.25 },
        { chan: 0, step: 1, note: 60, velocity: 100, duration: 0 },
        { chan: 0, step: "bad" },
      ],
    })
    expect(normalized.status.notes).toEqual([
      { chan: 1, step: 4, note: 60, velocity: 100, duration: 4 },
      { chan: 15, step: 0, note: 127, velocity: 1, duration: 0.25 },
    ])
    const fine = normalizeSeqRecordReply({
      recording: true,
      phrase: 2,
      quantize: 0.5,
      notes: [{ chan: 0, step: 2, note: 60, velocity: 100, duration: 0.5, offset: 0.5 }],
    })
    expect(fine.status.quantize).toBe(0.5)
    expect(fine.status.notes).toEqual([
      { chan: 0, step: 2, note: 60, velocity: 100, duration: 0.5, offset: 0.5 },
    ])
  })

  test("stop replies normalize channels and the returned scene view", () => {
    const normalized = normalizeSeqRecordReply({
      ok: true,
      recorded: 3,
      phrase: 1,
      channels: [1, 0, 1, 99],
      view: { phrase: 1, tempo: 98, decks: [] },
    })
    expect(normalized.recorded).toBe(3)
    expect(normalized.channels).toEqual([0, 1, 15])
    expect(normalized.view?.phrase).toBe(1)
    expect(normalized.view?.tempo).toBe(98)
  })
})

describe("record pure transitions", () => {
  test("status application and pending lifecycle", () => {
    const base = EMPTY_MODEL(DEFAULT_PROPS).seq.record
    const requested = seqRecordRequested(base)
    expect(requested.pending).toBe(1)
    expect(requested.error).toBeNull()

    const started = seqRecordStarted(
      requested,
      seqRecordStatusFixture({ recording: true, phrase: 1, countIn: 2, quantize: 4 }),
    )
    expect(started.pending).toBe(0)
    expect(started.recording).toBe(true)
    expect(started.phrase).toBe(1)
    expect(started.countIn).toBe(2)
    expect(started.quantize).toBe(4)
    expect(seqRecordStatusText(started)).toContain("rec")
    expect(seqRecordStatusText(started)).toContain("notes")

    const cancelled = seqRecordCancelled(
      seqRecordRequested(started),
      seqRecordStatusFixture({ recorded: 0 }),
    )
    expect(cancelled.recording).toBe(false)
    expect(cancelled.pending).toBe(0)

    const stopped = seqRecordStopped(
      seqRecordRequested(started),
      seqRecordStatusFixture({ recorded: 2, elapsedSecs: 3.5 }),
    )
    expect(stopped.recording).toBe(false)
    expect(stopped.recorded).toBe(2)
    expect(seqRecordStatusText(stopped)).toContain("2 notes")

    const failed = seqRecordActionFailed(seqRecordRequested(base), "no live decks")
    expect(failed.pending).toBe(0)
    expect(failed.error).toBe("no live decks")
    expect(seqRecordStatusText(failed)).toContain("no live decks")

    const pollFailed = seqRecordFailed(started, "bridge down")
    expect(pollFailed.pending).toBe(0)
    expect(pollFailed.error).toBe("bridge down")

    const fetched = seqRecordFetched({ ...base, pending: 1 }, seqRecordStatusFixture({ phrase: 2 }))
    expect(fetched.phrase).toBe(2)
    expect(fetched.pending).toBe(1)
  })

  test("count-in and quantize edits validate backend ranges", () => {
    const base = EMPTY_MODEL(DEFAULT_PROPS).seq.record
    expect(parseSeqRecordCountIn("0")).toBe(0)
    expect(parseSeqRecordCountIn("4")).toBe(4)
    expect(parseSeqRecordCountIn("3")).toBe(3)
    expect(parseSeqRecordCountIn("5")).toBeNull()
    expect(parseSeqRecordCountIn("")).toBeNull()
    expect(parseSeqRecordQuantize("1")).toBe(1)
    expect(parseSeqRecordQuantize("16")).toBe(16)
    expect(parseSeqRecordQuantize("3")).toBe(3)
    expect(parseSeqRecordQuantize("5")).toBeNull()
    expect(parseSeqRecordQuantize("0")).toBeNull()

    expect(seqRecordCountInUpdated(base, "2").countIn).toBe(2)
    expect(seqRecordCountInUpdated(base, "9").error).toContain("count-in")
    expect(seqRecordQuantizeUpdated(base, "8").quantize).toBe(8)
    expect(seqRecordQuantizeUpdated(base, "0.5").quantize).toBe(0.5)
    expect(seqRecordQuantizeUpdated(base, "0.25").quantize).toBe(0.25)
    expect(seqRecordQuantizeUpdated(base, "7").error).toContain("quantize")
  })

  test("stop reply reconciles the selected scene through the seq edit path", () => {
    const model = loadedModel()
    const decks = decksOf(model)
    const seq = {
      ...applySeqEditView(
        { ...model.seq, phrase: 1, tempo: 120 },
        seqStateFixture({ phrase: 1, tempo: 96 }),
        decks,
        1,
      ),
    }
    expect(seq.phrase).toBe(1)
    expect(seq.tempo).toBe(96)

    const state = seqRecordStoppedApplied(
      { ...model.seq, pending: 1 },
      seqRecordStatusFixture({ recorded: 2, phrase: 1 }),
      seqStateFixture({ phrase: 1, tempo: 104 }),
      decks,
      1,
    )
    expect(state.record.recording).toBe(false)
    expect(state.record.recorded).toBe(2)
    expect(state.record.pending).toBe(0)
    expect(state.phrase).toBe(1)
    expect(state.tempo).toBe(104)

    // a reply for another phrase merges only global tempo
    const other = seqRecordStoppedApplied(
      { ...model.seq, phrase: 1, tempo: 120 },
      seqRecordStatusFixture({ recorded: 2, phrase: 0 }),
      seqStateFixture({ phrase: 0, tempo: 140, playing: false }),
      decks,
      1,
    )
    expect(other.phrase).toBe(1)
    expect(other.tempo).toBe(140)
    expect(other.playing).toBe(model.seq.playing)

    // no view still updates recorder status
    const noView = seqRecordStoppedApplied(
      model.seq,
      seqRecordStatusFixture({ recorded: 0 }),
      null,
      decks,
      0,
    )
    expect(noView.record.recorded).toBe(0)
  })
})

describe("arrangement normalizers", () => {
  test("view parsing clamps items and tolerates snake/camel fields", () => {
    const raw = Schema.decodeUnknownSync(RawSeqArrangementReply)({
      ok: true,
      items: [
        { phrase: 0, repeats: 2 },
        { phrase: 1, repeats: 0 },
        { phrase: 2, repeats: 99 },
        { phrase: 3 },
      ],
      loop: true,
      playing: true,
      currentIndex: 1,
      currentRepeat: 2,
      extra: true,
    })
    const normalized = normalizeSeqArrangementReply(raw)
    expect(normalized.ok).toBe(true)
    expect(normalized.view).toEqual({
      items: [
        { phrase: 0, repeats: 2 },
        { phrase: 1, repeats: 1 },
        { phrase: 2, repeats: 32 },
        { phrase: 3, repeats: 1 },
      ],
      loop: true,
      playing: true,
      currentIndex: 1,
      currentRepeat: 2,
    })
    // malformed entries are dropped by the tolerant normalizer
    const tolerant = normalizeSeqArrangementView({
      items: [{ phrase: 0, repeats: 2 }, { phrase: "bad", repeats: 1 }, { repeats: 3 }],
    } as never)
    expect(tolerant.items).toEqual([{ phrase: 0, repeats: 2 }])

    const snake = normalizeSeqArrangementView({ current_index: 2, current_repeat: 3 })
    expect(snake.currentIndex).toBe(2)
    expect(snake.currentRepeat).toBe(3)
    expect(snake.items).toEqual([])
    expect(snake.loop).toBe(false)
    expect(snake.playing).toBe(false)

    const defaults = normalizeSeqArrangementReply({})
    expect(defaults.view).toEqual({
      items: [],
      loop: false,
      playing: false,
      currentIndex: null,
      currentRepeat: 0,
    })

    const many = normalizeSeqArrangementView({
      items: Array.from({ length: 40 }, (_, i) => ({ phrase: i, repeats: 1 })),
    })
    expect(many.items).toHaveLength(32)

    const failed = normalizeSeqArrangementReply({ ok: false, error: "bad item" })
    expect(failed.ok).toBe(false)
    expect(failed.view).toBeNull()
    expect(failed.error).toBe("bad item")
  })
})

describe("arrangement pure transitions", () => {
  test("add/remove/move/flags edit items and respect bounds", () => {
    const empty = EMPTY_MODEL(DEFAULT_PROPS).seq.arrangement
    let state = seqArrangementAdd(empty, 2)
    expect(state.items).toEqual([{ phrase: 2, repeats: 1 }])
    expect(state.error).toBeNull()

    state = seqArrangementAdd(seqArrangementAdd(state, 0), 1)
    expect(state.items.map((i) => i.phrase)).toEqual([2, 0, 1])
    expect(seqArrangementMove(state, 0, -1)).toBe(state)
    expect(seqArrangementMove(state, 2, 1)).toBe(state)
    const moved = seqArrangementMove(state, 2, -1)
    expect(moved.items.map((i) => i.phrase)).toEqual([2, 1, 0])
    expect(seqArrangementMove(moved, 0, 1).items.map((i) => i.phrase)).toEqual([1, 2, 0])

    const removed = seqArrangementRemove(moved, 1)
    expect(removed.items.map((i) => i.phrase)).toEqual([2, 0])
    expect(seqArrangementRemove(removed, 9)).toBe(removed)

    const phrase = seqArrangementSetPhrase(removed, 0, 1)
    expect(phrase.items[0]?.phrase).toBe(1)
    expect(seqArrangementSetPhrase(phrase, 0, 1)).toBe(phrase)
    expect(seqArrangementSetPhrase(phrase, 0, -1).error).toBe("scene index out of range")

    const repeats = seqArrangementSetRepeats(phrase, 1, 4)
    expect(repeats.items[1]?.repeats).toBe(4)
    expect(seqArrangementSetRepeats(repeats, 1, 4)).toBe(repeats)
    expect(seqArrangementSetRepeats(repeats, 1, 0).error).toBe("repeats must be 1..32")
    expect(seqArrangementSetRepeats(repeats, 1, 33).items).toBe(repeats.items)

    expect(parseSeqArrangementRepeats("1")).toBe(1)
    expect(parseSeqArrangementRepeats("32")).toBe(32)
    for (const bad of ["", "0", "33", "1.5", "abc"]) {
      expect(parseSeqArrangementRepeats(bad)).toBeNull()
    }

    const looped = seqArrangementSetLoop(repeats, true)
    expect(looped.loop).toBe(true)
    expect(seqArrangementSetLoop(looped, true)).toBe(looped)
  })

  test("add refuses more than 32 items and keeps the optimistic list intact", () => {
    const items = Array.from({ length: 32 }, (_, i) => ({ phrase: i % 2, repeats: 1 }))
    const state = {
      ...EMPTY_MODEL(DEFAULT_PROPS).seq.arrangement,
      items,
    }
    const next = seqArrangementAdd(state, 0)
    expect(next.items).toBe(state.items)
    expect(next.items).toHaveLength(32)
    expect(next.error).toContain("max 32")
  })

  test("view application and save/play/stop status transitions", () => {
    const base = EMPTY_MODEL(DEFAULT_PROPS).seq.arrangement
    const view = seqArrangementViewFixture({
      items: [
        { phrase: 0, repeats: 2 },
        { phrase: 1, repeats: 1 },
      ],
      loop: true,
      playing: true,
      currentIndex: 1,
      currentRepeat: 1,
    })
    const applied = applySeqArrangementView(base, view)
    expect(applied.loaded).toBe(true)
    expect(applied.items).toEqual(view.items)
    expect(applied.loop).toBe(true)
    expect(applied.playing).toBe(true)

    const saving = seqArrangementSaveRequested({ ...base, loaded: true })
    expect(saving.pending).toBe(1)
    const saved = seqArrangementSaveSucceeded(saving, view)
    expect(saved.pending).toBe(0)
    expect(saved.items).toEqual(view.items)

    // newer optimistic edits survive an older queued reply
    const doublePending = seqArrangementSaveRequested(seqArrangementSaveRequested({ ...base, loaded: true }))
    const optimistic = {
      ...doublePending,
      items: [{ phrase: 5, repeats: 1 }],
    }
    const partial = seqArrangementSaveSucceeded(optimistic, view)
    expect(partial.pending).toBe(1)
    expect(partial.items).toEqual([{ phrase: 5, repeats: 1 }])
    const final = seqArrangementSaveSucceeded(partial, view)
    expect(final.pending).toBe(0)
    expect(final.items).toEqual(view.items)

    const failed = seqArrangementActionFailed(seqArrangementSaveRequested(applied), "save", "limit")
    expect(failed.pending).toBe(0)
    expect(failed.error).toBe("limit")
    const fetchFailed = seqArrangementActionFailed(applied, "fetch", "down")
    expect(fetchFailed.pending).toBe(0)
    expect(fetchFailed.error).toBe("down")
    expect(seqArrangementActionFailed(seqArrangementPlayRequested(applied), "play", "no scenes").pending).toBe(0)

    const playing = seqArrangementPlayed(seqArrangementPlayRequested(applied), view)
    expect(playing.pending).toBe(0)
    expect(playing.playing).toBe(true)
    expect(playing.currentIndex).toBe(1)
    expect(seqArrangementSelectedPhrase(view)).toBe(1)
    expect(seqArrangementSelectedPhrase(seqArrangementViewFixture())).toBeNull()
    expect(seqArrangementSelectedPhrase(seqArrangementViewFixture({ currentIndex: 0 }))).toBe(0)

    const polled = seqArrangementPolled(playing, seqArrangementViewFixture({ currentIndex: 0, currentRepeat: 2 }))
    expect(polled.currentIndex).toBe(0)
    expect(polled.currentRepeat).toBe(2)
    expect(seqArrangementPollFailed(polled, "poll down").error).toBe("poll down")

    const stopped = seqArrangementStopped(
      seqArrangementStopRequested(playing),
      seqArrangementViewFixture({ playing: false, currentIndex: null, currentRepeat: 0 }),
    )
    expect(stopped.pending).toBe(0)
    expect(stopped.playing).toBe(false)
    expect(stopped.currentIndex).toBeNull()
    expect(seqArrangementStatusText({ ...stopped, loaded: true, items: [] })).toBe("no items")
    expect(
      seqArrangementStatusText({ ...applied, currentIndex: 0, currentRepeat: 1 }),
    ).toContain("repeat 1/2")
  })
})

describe("record update transitions", () => {
  test("record button starts/stops/cancels with selected scene and settings", () => {
    const m = {
      ...loadedModel(),
      seqScene: 1,
      seq: {
        ...loadedModel().seq,
        record: { ...loadedModel().seq.record, countIn: 2, quantize: 8 },
      },
    }
    const [starting, startCmds] = step(m, AppMessage.ClickedSeqRecord())
    expect(starting.seq.record.pending).toBe(1)
    expect(starting.seq.record.clientCapture).toBe(true)
    expect(starting.seq.record.clientNotes).toEqual([])
    expect(starting.seq.record.held).toEqual([])
    expect(startCmds).toEqual([
      {
        _tag: "SeqRecordStart",
        phrase: 1,
        chan: null,
        countIn: 2,
        quantize: 8,
        replace: false,
        clientCapture: true,
      },
    ])

    const startedStatus = seqRecordStatusFixture({
      recording: true,
      phrase: 1,
      countIn: 2,
      quantize: 8,
      elapsedSecs: 0.5,
      recorded: 3,
    })
    const [started] = step(starting, AppMessage.SeqRecordStarted({ status: startedStatus }))
    expect(started.seq.record.recording).toBe(true)
    expect(started.seq.record.pending).toBe(0)
    expect(started.seq.playing).toBe(true)
    expect(started.seq.scenes.find((s) => s.index === 1)?.playing).toBe(true)

    const [stopping, stopCmds] = step(started, AppMessage.ClickedSeqRecord())
    expect(stopping.seq.record.pending).toBe(1)
    expect(stopCmds).toEqual([{ _tag: "SeqRecordStop" }])

    const view = seqStateFixture({ phrase: 1, tempo: 99 })
    const [stopped] = step(
      stopping,
      AppMessage.SeqRecordStopped({
        status: seqRecordStatusFixture({ recorded: 2, phrase: 1 }),
        recorded: 2,
        channels: [0],
        view,
      }),
    )
    expect(stopped.seq.record.recording).toBe(false)
    expect(stopped.seq.record.pending).toBe(0)
    expect(stopped.seq.record.recorded).toBe(2)
    expect(stopped.seq.tempo).toBe(99)
    expect(stopped.seq.phrase).toBe(1)

    // recording start is refused while the scene workspace is busy
    const busy = { ...loadedModel(), seq: { ...loadedModel().seq, scenesBusy: true } }
    expect(step(busy, AppMessage.ClickedSeqRecord())).toEqual([busy, []])

    // cancel is only available while recording
    expect(step(loadedModel(), AppMessage.ClickedSeqRecordCancel())).toEqual([
      loadedModel(),
      [],
    ])
    const recording = {
      ...loadedModel(),
      seq: {
        ...loadedModel().seq,
        record: { ...loadedModel().seq.record, recording: true },
      },
    }
    const [cancelling, cancelCmds] = step(recording, AppMessage.ClickedSeqRecordCancel())
    expect(cancelling.seq.record.pending).toBe(1)
    expect(cancelCmds).toEqual([{ _tag: "SeqRecordCancel" }])
    const [cancelled] = step(
      cancelling,
      AppMessage.SeqRecordCancelled({ status: seqRecordStatusFixture({ recording: false }) }),
    )
    expect(cancelled.seq.record.recording).toBe(false)
    expect(cancelled.seq.record.pending).toBe(0)
  })

  test("client-tracked recording quantizes browser keys and sends notes on stop", () => {
    const base = loadedModel()
    const decks = decksOf(base)
    const playing = applySeqPlayhead(
      applySeqState(base.seq, seqStateFixture(), decks),
      {
        ok: true,
        beat: 0,
        playing: true,
        playingSequences: 1,
        step: 0,
        position: 0,
        tempo: 120,
        bpb: 4,
        stepsPerBeat: 4,
        decks: [{ chan: 0, playState: 1, playStep: 0, position: 0 }],
      },
      1000,
      0,
    )
    const recording: AppModel = {
      ...base,
      seqView: "roll",
      location: { hash: "#/seq", historySheet: null, from: null },
      seq: {
        ...playing,
        record: {
          ...playing.record,
          recording: true,
          phrase: 0,
          quantize: 4,
          clientCapture: true,
          takeStartedAtMs: 1000,
        },
      },
    }
    // Key down at +300 ms = raw step 2.4 -> quantized grid 4 => step 4.
    const [down, downCmds] = step(
      recording,
      AppMessage.ShortcutKeyDown({ key: "a", semitone: 0, atMs: 1300 }),
    )
    expect(downCmds[0]?._tag).toBe("MidiSynth")
    expect(down.seq.record.held).toHaveLength(1)
    expect(down.seq.record.held[0]).toMatchObject({
      chan: 0,
      note: 48,
      velocity: 100,
      step: 4,
      duration: 4,
    })
    expect(seqRecordClientPreview(down.seq.record)).toEqual([
      { chan: 0, step: 4, note: 48, velocity: 100, duration: 4 },
    ])
    expect(seqRecordStatusText(down.seq.record)).toContain("1 notes")
    // Release at +1300 ms: raw end 10.4 -> quantized end 12 => duration 8.
    const [up] = step(down, AppMessage.ShortcutKeyUp({ key: "a", atMs: 2300 }))
    expect(up.seq.record.held).toEqual([])
    expect(up.seq.record.clientNotes).toEqual([
      { chan: 0, step: 4, note: 48, velocity: 100, duration: 8 },
    ])
    expect(seqRecordClientPreview(up.seq.record)).toEqual([
      { chan: 0, step: 4, note: 48, velocity: 100, duration: 8 },
    ])

    // Space saves the recorded take while recording (same as ■ stop).
    expect(keyDownMessage(up, { key: " ", code: "Space", editable: false, repeat: false })).toEqual(
      AppMessage.ClickedSeqRecord(),
    )
    // Stopping sends the client notes with the stop command.
    const [stopping, stopCmds] = step(up, AppMessage.ClickedSeqRecord())
    expect(stopCmds).toEqual([
      {
        _tag: "SeqRecordStop",
        notes: [{ chan: 0, step: 4, note: 48, velocity: 100, duration: 8 }],
      },
    ])
    expect(stopping.seq.record.pending).toBe(1)
    // A held key is finalized as a provisional grid-length note at stop.
    const [heldDown] = step(
      recording,
      AppMessage.ShortcutKeyDown({ key: "s", semitone: 2, atMs: 1300 }),
    )
    const [, heldStopCmds] = step(heldDown, AppMessage.ClickedSeqRecord())
    expect(heldStopCmds).toEqual([
      {
        _tag: "SeqRecordStop",
        notes: [{ chan: 0, step: 4, note: 50, velocity: 100, duration: 4 }],
      },
    ])
    // Stopped/cancelled responses clear the client take.
    const [stopped] = step(
      stopping,
      AppMessage.SeqRecordStopped({
        status: seqRecordStatusFixture({ recorded: 1 }),
        recorded: 1,
        channels: [0],
        view: seqStateFixture(),
      }),
    )
    expect(stopped.seq.record.clientCapture).toBe(false)
    expect(stopped.seq.record.clientNotes).toEqual([])
    expect(stopped.seq.record.held).toEqual([])
  })

  test("sub-step record quantization stores half/quarter-step offsets", () => {
    const base = loadedModel()
    const decks = decksOf(base)
    const playing = applySeqPlayhead(
      applySeqState(base.seq, seqStateFixture(), decks),
      {
        ok: true,
        beat: 0,
        playing: true,
        playingSequences: 1,
        step: 0,
        position: 0,
        tempo: 120,
        bpb: 4,
        stepsPerBeat: 4,
        decks: [{ chan: 0, playState: 1, playStep: 0, position: 0 }],
      },
      1000,
      0,
    )
    const recording: AppModel = {
      ...base,
      seqView: "roll",
      location: { hash: "#/seq", historySheet: null, from: null },
      seq: {
        ...playing,
        record: {
          ...playing.record,
          recording: true,
          phrase: 0,
          quantize: 0.5,
          clientCapture: true,
          takeStartedAtMs: 1000,
        },
      },
    }
    // +300 ms = raw 2.4 steps; grid 0.5 snaps start to 2.5 (step 2, offset .5),
    // release +1000 ms = raw 10.4 snaps end to 10.5 -> duration 8.
    const [down] = step(
      recording,
      AppMessage.ShortcutKeyDown({ key: "a", semitone: 0, atMs: 1300 }),
    )
    expect(down.seq.record.held[0]).toMatchObject({
      step: 2,
      offset: 0.5,
      duration: 0.5,
    })
    expect(seqRecordClientPreview(down.seq.record)).toEqual([
      { chan: 0, step: 2, note: 48, velocity: 100, duration: 0.5, offset: 0.5 },
    ])
    const [up] = step(down, AppMessage.ShortcutKeyUp({ key: "a", atMs: 2300 }))
    expect(up.seq.record.clientNotes).toEqual([
      { chan: 0, step: 2, note: 48, velocity: 100, duration: 8, offset: 0.5 },
    ])
    const [stopping, stopCmds] = step(up, AppMessage.ClickedSeqRecord())
    expect(stopping.seq.record.pending).toBe(1)
    expect(stopCmds).toEqual([
      {
        _tag: "SeqRecordStop",
        notes: [{ chan: 0, step: 2, note: 48, velocity: 100, duration: 8, offset: 0.5 }],
      },
    ])
  })

  test("monitor output latency shifts client-recorded key timestamps back to the heard beat", () => {
    const base = loadedModel()
    const decks = decksOf(base)
    const playing = applySeqPlayhead(
      applySeqState(base.seq, seqStateFixture(), decks),
      {
        ok: true,
        beat: 0,
        playing: true,
        playingSequences: 1,
        step: 0,
        position: 0,
        tempo: 120,
        bpb: 4,
        stepsPerBeat: 4,
        decks: [{ chan: 0, playState: 1, playStep: 0, position: 0 }],
      },
      1000,
      0,
    )
    const recording: AppModel = {
      ...base,
      seqView: "roll",
      location: { hash: "#/seq", historySheet: null, from: null },
      monitorState: {
        _tag: "On",
        stats: { bufferMs: 35, targetMs: 35, underruns: 0, dropped: 0, peak: 0 },
        baseLatencyMs: 10,
        deviceLatencyMs: 15,
      },
      seq: {
        ...playing,
        record: {
          ...playing.record,
          recording: true,
          phrase: 0,
          quantize: 4,
          clientCapture: true,
          takeStartedAtMs: 1000,
        },
      },
    }
    // At +300 ms the heard clock is 60 ms earlier: raw 1.92 instead of 2.4,
    // so the quantized start snaps to step 0 rather than step 4.
    const [down] = step(
      recording,
      AppMessage.ShortcutKeyDown({ key: "a", semitone: 0, atMs: 1300 }),
    )
    expect(down.seq.record.held[0]).toMatchObject({ step: 0, duration: 4 })
    expect(down.seq.record.held[0]?.rawStart).toBeCloseTo(1.92, 6)
    const [up] = step(down, AppMessage.ShortcutKeyUp({ key: "a", atMs: 2300 }))
    expect(up.seq.record.clientNotes).toEqual([
      { chan: 0, step: 0, note: 48, velocity: 100, duration: 8 },
    ])
  })

  test("count-in/quantize selects guard recording and surface failures", () => {
    const m = loadedModel()
    const [countIn] = step(m, AppMessage.UpdatedSeqRecordCountIn({ value: "4" }))
    expect(countIn.seq.record.countIn).toBe(4)
    const [quantize] = step(m, AppMessage.UpdatedSeqRecordQuantize({ value: "16" }))
    expect(quantize.seq.record.quantize).toBe(16)
    const [invalid] = step(m, AppMessage.UpdatedSeqRecordQuantize({ value: "5" }))
    expect(invalid.seq.record.quantize).toBe(1)
    expect(invalid.seq.record.error).toContain("quantize")

    const recording = {
      ...m,
      seq: { ...m.seq, record: { ...m.seq.record, recording: true, countIn: 1 } },
    }
    expect(step(recording, AppMessage.UpdatedSeqRecordCountIn({ value: "4" }))).toEqual([
      recording,
      [],
    ])

    const [failed] = step(
      { ...m, seq: { ...m.seq, record: seqRecordRequested(m.seq.record) } },
      AppMessage.SeqRecordActionFailed({ message: "no live decks" }),
    )
    expect(failed.seq.record.pending).toBe(0)
    expect(failed.seq.record.error).toBe("no live decks")

    const [fetched] = step(m, AppMessage.SeqRecordFetched({ status: seqRecordStatusFixture({ phrase: 2 }) }))
    expect(fetched.seq.record.phrase).toBe(2)
    const [pollFailed] = step(fetched, AppMessage.SeqRecordFailed({ message: "bridge down" }))
    expect(pollFailed.seq.record.error).toBe("bridge down")
    expect(pollFailed.seq.record.pending).toBe(0)
  })
})

describe("arrangement update transitions", () => {
  test("edits emit full save commands and preserve optimistic state", () => {
    const m = { ...loadedModel(), seqScene: 1 }
    const [adding, addCmds] = step(m, AppMessage.ClickedSeqArrAdd())
    expect(adding.seq.arrangement.pending).toBe(1)
    expect(adding.seq.arrangement.items).toEqual([{ phrase: 1, repeats: 1 }])
    expect(addCmds).toEqual([
      { _tag: "SeqArrangementSave", items: [{ phrase: 1, repeats: 1 }], loop: false },
    ])

    const saved = step(
      adding,
      AppMessage.SeqArrangementSaved({
        view: seqArrangementViewFixture({ items: [{ phrase: 1, repeats: 1 }] }),
      }),
    )[0]
    expect(saved.seq.arrangement.pending).toBe(0)
    expect(saved.seq.arrangement.items).toEqual([{ phrase: 1, repeats: 1 }])

    const two = withArrangement([
      { phrase: 0, repeats: 1 },
      { phrase: 1, repeats: 2 },
    ])
    const [moved, moveCmds] = step(two, AppMessage.ClickedSeqArrMove({ index: 1, delta: -1 }))
    expect(moved.seq.arrangement.items).toEqual([
      { phrase: 1, repeats: 2 },
      { phrase: 0, repeats: 1 },
    ])
    expect(moveCmds).toEqual([
      {
        _tag: "SeqArrangementSave",
        items: [
          { phrase: 1, repeats: 2 },
          { phrase: 0, repeats: 1 },
        ],
        loop: false,
      },
    ])
    // moves at the bounds are no-ops
    expect(step(two, AppMessage.ClickedSeqArrMove({ index: 0, delta: -1 }))).toEqual([two, []])

    const [sceneChanged, sceneCmds] = step(two, AppMessage.UpdatedSeqArrScene({ index: 0, value: "1" }))
    expect(sceneChanged.seq.arrangement.items[0]?.phrase).toBe(1)
    expect(tags(sceneCmds)).toEqual(["SeqArrangementSave"])
    expect(step(two, AppMessage.UpdatedSeqArrScene({ index: 0, value: "0" }))).toEqual([two, []])

    const [repeats, repeatCmds] = step(two, AppMessage.UpdatedSeqArrRepeats({ index: 0, value: "4" }))
    expect(repeats.seq.arrangement.items[0]?.repeats).toBe(4)
    expect(repeatCmds[0]).toEqual({
      _tag: "SeqArrangementSave",
      items: [
        { phrase: 0, repeats: 4 },
        { phrase: 1, repeats: 2 },
      ],
      loop: false,
    })
    const [badRepeats, badCmds] = step(two, AppMessage.UpdatedSeqArrRepeats({ index: 0, value: "33" }))
    expect(badCmds).toEqual([])
    expect(badRepeats.seq.arrangement.error).toBe("repeats must be 1..32")

    const [looped, loopCmds] = step(two, AppMessage.UpdatedSeqArrLoop({ loop: true }))
    expect(looped.seq.arrangement.loop).toBe(true)
    expect(loopCmds).toEqual([
      {
        _tag: "SeqArrangementSave",
        items: [
          { phrase: 0, repeats: 1 },
          { phrase: 1, repeats: 2 },
        ],
        loop: true,
      },
    ])
    expect(step(looped, AppMessage.UpdatedSeqArrLoop({ loop: true }))).toEqual([looped, []])

    const [removed, removeCmds] = step(two, AppMessage.ClickedSeqArrRemove({ index: 0 }))
    expect(removed.seq.arrangement.items).toEqual([{ phrase: 1, repeats: 2 }])
    expect(removeCmds[0]).toEqual({
      _tag: "SeqArrangementSave",
      items: [{ phrase: 1, repeats: 2 }],
      loop: false,
    })
  })

  test("rapid loop toggles before replies keep the final value through queued saves", () => {
    const start = withArrangement([{ phrase: 0, repeats: 1 }], { loop: false })
    const [on, onCmds] = step(start, AppMessage.UpdatedSeqArrLoop({ loop: true }))
    expect(on.seq.arrangement.loop).toBe(true)
    expect(on.seq.arrangement.pending).toBe(1)
    expect(onCmds).toEqual([
      { _tag: "SeqArrangementSave", items: [{ phrase: 0, repeats: 1 }], loop: true },
    ])

    // The second click lands while the first save is still pending.
    const [off, offCmds] = step(on, AppMessage.UpdatedSeqArrLoop({ loop: false }))
    expect(off.seq.arrangement.loop).toBe(false)
    expect(off.seq.arrangement.pending).toBe(2)
    expect(offCmds).toEqual([
      { _tag: "SeqArrangementSave", items: [{ phrase: 0, repeats: 1 }], loop: false },
    ])

    // The older reply keeps the newer optimistic state; the final reply applies it.
    const [afterFirst] = step(
      off,
      AppMessage.SeqArrangementSaved({
        view: seqArrangementViewFixture({ items: [{ phrase: 0, repeats: 1 }], loop: true }),
      }),
    )
    expect(afterFirst.seq.arrangement.pending).toBe(1)
    expect(afterFirst.seq.arrangement.loop).toBe(false)
    const [afterSecond] = step(
      afterFirst,
      AppMessage.SeqArrangementSaved({
        view: seqArrangementViewFixture({ items: [{ phrase: 0, repeats: 1 }], loop: false }),
      }),
    )
    expect(afterSecond.seq.arrangement.pending).toBe(0)
    expect(afterSecond.seq.arrangement.loop).toBe(false)

    // A pending save failure leaves the queued final save to reconcile the value.
    const [failedFirst, failCmds] = step(
      off,
      AppMessage.SeqArrangementActionFailed({ operation: "save", message: "timeout" }),
    )
    expect(failedFirst.seq.arrangement.pending).toBe(1)
    expect(failedFirst.seq.arrangement.error).toBe("timeout")
    expect(failCmds).toEqual([])
    const [recovered] = step(
      failedFirst,
      AppMessage.SeqArrangementSaved({
        view: seqArrangementViewFixture({ items: [{ phrase: 0, repeats: 1 }], loop: false }),
      }),
    )
    expect(recovered.seq.arrangement.pending).toBe(0)
    expect(recovered.seq.arrangement.loop).toBe(false)
    expect(recovered.seq.arrangement.error).toBeNull()

    // Starting from on, two rapid toggles end off, then a third ends on again.
    const onStart = withArrangement([{ phrase: 0, repeats: 1 }], { loop: true })
    const [paused] = step(onStart, AppMessage.UpdatedSeqArrLoop({ loop: false }))
    const [resumed] = step(paused, AppMessage.UpdatedSeqArrLoop({ loop: true }))
    expect(resumed.seq.arrangement.loop).toBe(true)
    expect(resumed.seq.arrangement.pending).toBe(2)
    const [resumedFirst] = step(
      resumed,
      AppMessage.SeqArrangementSaved({
        view: seqArrangementViewFixture({ items: [{ phrase: 0, repeats: 1 }], loop: false }),
      }),
    )
    expect(resumedFirst.seq.arrangement.loop).toBe(true)
    const [resumedFinal] = step(
      resumedFirst,
      AppMessage.SeqArrangementSaved({
        view: seqArrangementViewFixture({ items: [{ phrase: 0, repeats: 1 }], loop: true }),
      }),
    )
    expect(resumedFinal.seq.arrangement.loop).toBe(true)
    expect(resumedFinal.seq.arrangement.pending).toBe(0)
  })

  test("editing is disabled while arrangement plays and add stops at 32 items", () => {
    const playing = withArrangement([{ phrase: 0, repeats: 1 }], { playing: true, loop: true })
    for (const msg of [
      AppMessage.ClickedSeqArrAdd(),
      AppMessage.ClickedSeqArrRemove({ index: 0 }),
      AppMessage.ClickedSeqArrMove({ index: 0, delta: 1 }),
      AppMessage.UpdatedSeqArrScene({ index: 0, value: "1" }),
      AppMessage.UpdatedSeqArrRepeats({ index: 0, value: "2" }),
      AppMessage.UpdatedSeqArrLoop({ loop: false }),
    ]) {
      expect(step(playing, msg)).toEqual([playing, []])
    }

    const full = withArrangement(
      Array.from({ length: 32 }, (_, i) => ({ phrase: i % 2, repeats: 1 })),
    )
    const [blocked, cmds] = step(full, AppMessage.ClickedSeqArrAdd())
    expect(cmds).toEqual([])
    expect(blocked.seq.arrangement.items).toHaveLength(32)
    expect(blocked.seq.arrangement.error).toContain("max 32")
  })

  test("fetch/save failures surface errors and resync only when idle", () => {
    const m = loadedModel()
    const [fetched] = step(
      m,
      AppMessage.SeqArrangementFetched({
        view: seqArrangementViewFixture({
          items: [{ phrase: 0, repeats: 2 }],
          loop: true,
        }),
      }),
    )
    expect(fetched.seq.arrangement.loaded).toBe(true)
    expect(fetched.seq.arrangement.items).toEqual([{ phrase: 0, repeats: 2 }])
    expect(fetched.seq.arrangement.loop).toBe(true)

    const [fetchFailed, fetchCmds] = step(
      m,
      AppMessage.SeqArrangementActionFailed({ operation: "fetch", message: "down" }),
    )
    expect(fetchFailed.seq.arrangement.error).toBe("down")
    expect(fetchCmds).toEqual([])

    const pending = withArrangement([{ phrase: 0, repeats: 1 }], { pending: 1 })
    const [saveFailed, saveCmds] = step(
      pending,
      AppMessage.SeqArrangementActionFailed({ operation: "save", message: "bad item" }),
    )
    expect(saveFailed.seq.arrangement.pending).toBe(0)
    expect(saveFailed.seq.arrangement.error).toBe("bad item")
    expect(tags(saveCmds)).toEqual(["FetchSeqArrangement"])

    const [pollFailed] = step(
      fetched,
      AppMessage.SeqArrangementPollFailed({ message: "poll down" }),
    )
    expect(pollFailed.seq.arrangement.error).toBe("poll down")
  })

  test("play/stop update selected scene when arrangement items change", () => {
    const m = withArrangement(
      [
        { phrase: 1, repeats: 2 },
        { phrase: 0, repeats: 1 },
      ],
      { loop: false },
    )
    const [playing, playCmds] = step(m, AppMessage.ClickedSeqArrPlay())
    expect(playing.seq.arrangement.pending).toBe(1)
    expect(playCmds).toEqual([{ _tag: "SeqArrangementPlay" }])

    const [played, playedCmds] = step(
      playing,
      AppMessage.SeqArrangementPlayed({
        view: seqArrangementViewFixture({
          items: [
            { phrase: 1, repeats: 2 },
            { phrase: 0, repeats: 1 },
          ],
          playing: true,
          currentIndex: 0,
          currentRepeat: 1,
        }),
      }),
    )
    expect(played.seq.arrangement.pending).toBe(0)
    expect(played.seq.arrangement.playing).toBe(true)
    expect(played.seq.playing).toBe(true)
    expect(played.seqScene).toBe(1)
    expect(played.seq.scenesBusy).toBe(true)
    expect(playedCmds).toEqual([{ _tag: "SeqSceneLoad", index: 1 }])

    // polling advances the selected scene when the current item changes
    const [advanced, advanceCmds] = step(
      played,
      AppMessage.SeqArrangementPolled({
        view: seqArrangementViewFixture({
          items: [
            { phrase: 1, repeats: 2 },
            { phrase: 0, repeats: 1 },
          ],
          playing: true,
          currentIndex: 1,
          currentRepeat: 1,
        }),
      }),
    )
    expect(advanced.seq.arrangement.currentIndex).toBe(1)
    expect(advanced.seqScene).toBe(0)
    expect(advanceCmds).toEqual([{ _tag: "SeqSceneLoad", index: 0 }])

    // the runner ending naturally stops the transport and refreshes scenes
    const [ended, endCmds] = step(
      advanced,
      AppMessage.SeqArrangementPolled({
        view: seqArrangementViewFixture({
          items: [
            { phrase: 1, repeats: 2 },
            { phrase: 0, repeats: 1 },
          ],
          playing: false,
          currentIndex: null,
          currentRepeat: 0,
        }),
      }),
    )
    expect(ended.seq.arrangement.playing).toBe(false)
    expect(ended.seq.playing).toBe(false)
    expect(tags(endCmds)).toEqual(["FetchSeqScenes"])

    const [stopping, stopCmds] = step(played, AppMessage.ClickedSeqArrStop())
    expect(stopping.seq.arrangement.pending).toBe(1)
    expect(stopCmds).toEqual([{ _tag: "SeqArrangementStop" }])
    const [stopped, stoppedCmds] = step(
      stopping,
      AppMessage.SeqArrangementStopped({
        view: seqArrangementViewFixture({
          items: [
            { phrase: 1, repeats: 2 },
            { phrase: 0, repeats: 1 },
          ],
          playing: false,
          currentIndex: null,
          currentRepeat: 0,
        }),
      }),
    )
    expect(stopped.seq.arrangement.playing).toBe(false)
    expect(stopped.seq.arrangement.pending).toBe(0)
    expect(stopped.seq.playing).toBe(false)
    expect(tags(stoppedCmds)).toEqual(["FetchSeqScenes"])
  })

  test("play is guarded for empty arrangements, recording, and in-flight actions", () => {
    const empty = withArrangement([])
    expect(step(empty, AppMessage.ClickedSeqArrPlay())).toEqual([empty, []])
    const recording = loadedModel()
    const withRecording = {
      ...withArrangement([{ phrase: 0, repeats: 1 }]),
      seq: { ...recording.seq, record: { ...recording.seq.record, recording: true } },
    }
    expect(step(withRecording, AppMessage.ClickedSeqArrPlay())).toEqual([withRecording, []])
    const pending = withArrangement([{ phrase: 0, repeats: 1 }], { pending: 1 })
    expect(step(pending, AppMessage.ClickedSeqArrPlay())).toEqual([pending, []])
    const notPlaying = withArrangement([{ phrase: 0, repeats: 1 }])
    expect(step(notPlaying, AppMessage.ClickedSeqArrStop())).toEqual([notPlaying, []])
  })
})

describe("record/arrangement route entry", () => {
  test("entering the seq route fetches record status and arrangement once loaded", () => {
    const m = baseModel()
    const [entered, cmds] = step(m, AppMessage.ClickedNavTab({ tab: "seq" }))
    expect(tags(cmds)).toContain("FetchSeqRecord")
    expect(tags(cmds)).toContain("FetchSeqArrangement")
    expect(tags(cmds)).toContain("FetchSeqScenes")
    expect(tags(cmds)).toContain("FetchSeqTiming")

    // once loaded, leaving and re-entering only refreshes the recorder status
    const loaded = {
      ...entered,
      seq: {
        ...entered.seq,
        scenesLoaded: true,
        timingLoaded: true,
        arrangement: { ...entered.seq.arrangement, loaded: true },
      },
    }
    const [left] = step(loaded, AppMessage.ClickedNavTab({ tab: "play" }))
    const [, reenterCmds] = step(left, AppMessage.ClickedNavTab({ tab: "seq" }))
    expect(tags(reenterCmds)).toEqual(["HistoryPush", "FetchSeqRecord"])
  })
})
