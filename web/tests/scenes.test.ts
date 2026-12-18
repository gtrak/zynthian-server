import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Schema } from "effect"
import {
  DEFAULT_PROPS,
  EMPTY_MODEL,
  EMPTY_SEQ,
  type AppModel,
  type SeqSceneSummary,
} from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd } from "../domain/commands.js"
import { update } from "../core/update.js"
import {
  RawSeqScenesReply,
  RawSeqTiming,
  normalizeSeqHistoryReply,
  normalizeSeqSceneMutationReply,
  normalizeSeqSceneStopReply,
  normalizeSeqScenesReply,
  normalizeSeqTiming,
  normalizeSeqTimingReply,
} from "../core/normalize.js"
import {
  applySeqScenes,
  applySeqState,
  applySeqTiming,
  parseSeqTimingInput,
  seqClearAll,
  seqEditSucceeded,
  seqHistorySucceeded,
  seqPollState,
  seqSceneAfterRemove,
  seqSceneIndex,
  seqScenePlaySucceeded,
  seqSceneStart,
  seqSceneStop,
  seqSceneStopSucceeded,
  seqSetLength,
  seqTimingCommitted,
  seqTimingDraftUpdated,
  seqTimingFieldText,
  seqTimingPatchFor,
  seqToggle,
} from "../core/sequencer.js"
import { decksOf } from "../core/decks.js"
import { baseModel, seqScenesFixture, seqStateFixture, seqTimingFixture } from "./fixtures.js"

const step = (m: AppModel, msg: AppMessage) => update(m, msg)

const scenes = (): SeqSceneSummary[] => seqScenesFixture()

const loadedModel = (): AppModel => {
  const m = baseModel()
  return {
    ...m,
    seqScene: 0,
    seq: applySeqTiming(applySeqScenes(m.seq, scenes()), seqTimingFixture()),
  }
}

const sceneModel = (scene: number): AppModel => ({ ...loadedModel(), seqScene: scene })

describe("sequencer v2 normalizers", () => {
  test("scene list replies tolerate absent and extra fields and default names", () => {
    const raw = Schema.decodeUnknownSync(RawSeqScenesReply)({
      ok: true,
      active: 2,
      extra: "ignored",
      scenes: [
        { index: 0, bogus: 9 },
        { index: 1, name: "  Verse  ", playing: true, extra: true },
        { name: "No index" },
      ],
    })
    const normalized = normalizeSeqScenesReply(raw)
    expect(normalized.ok).toBe(true)
    expect(normalized.active).toBe(2)
    expect(normalized.scenes).toEqual([
      { index: 0, name: "Scene 1", playing: false },
      { index: 1, name: "Verse", playing: true },
      { index: 2, name: "No index", playing: false },
    ])
    const bare = normalizeSeqScenesReply({})
    expect(bare).toEqual({ ok: true, error: null, scenes: [], active: 0 })
    const failed = normalizeSeqScenesReply({ ok: false, error: "bridge down" })
    expect(failed).toEqual({ ok: false, error: "bridge down", scenes: [], active: 0 })
  })

  test("scene mutation replies normalize the scenes list and optional new scene index", () => {
    const added = normalizeSeqSceneMutationReply({
      ok: true,
      scenes: [
        { index: 0, name: "Scene 1", playing: false },
        { index: 1, name: "Scene 2", playing: false },
      ],
      scene: 1,
    })
    expect(added.ok).toBe(true)
    expect(added.error).toBeNull()
    expect(added.scene).toBe(1)
    expect(added.scenes.map((s) => s.name)).toEqual(["Scene 1", "Scene 2"])

    const renamed = normalizeSeqSceneMutationReply({ ok: true, scenes: [] })
    expect(renamed.scene).toBeNull()

    const failed = normalizeSeqSceneMutationReply({ ok: false, error: "scene 0 cannot be removed" })
    expect(failed.ok).toBe(false)
    expect(failed.error).toBe("scene 0 cannot be removed")
  })

  test("history and stop replies normalize their SeqStateView", () => {
    const history = normalizeSeqHistoryReply({
      ok: true,
      changed: true,
      view: { phrase: 2, tempo: 96, decks: [] },
    })
    expect(history.ok).toBe(true)
    expect(history.changed).toBe(true)
    expect(history.view?.phrase).toBe(2)
    expect(history.view?.tempo).toBe(96)

    const untouched = normalizeSeqHistoryReply({ ok: true })
    expect(untouched.changed).toBe(false)
    expect(untouched.view).toBeNull()

    const stopped = normalizeSeqSceneStopReply({
      ok: true,
      view: { phrase: 1, playing: false, decks: [] },
    })
    expect(stopped.view?.phrase).toBe(1)
    expect(normalizeSeqSceneStopReply({ ok: true }).view).toBeNull()
    expect(normalizeSeqSceneStopReply({ ok: false, error: "stop failed" }).error).toBe("stop failed")
  })

  test("timing normalizes camelCase values, clamps ranges and falls back on absent fields", () => {
    const raw = Schema.decodeUnknownSync(RawSeqTiming)({
      ok: true,
      metronomeMode: 2,
      metronomeVolume: 0.5,
      swingAmount: 0.25,
      swingDiv: 3,
      quantize: 4,
      extra: "ignored",
    })
    expect(normalizeSeqTiming(raw)).toEqual({
      metronomeMode: 2,
      metronomeVolume: 0.5,
      swingAmount: 0.25,
      swingDiv: 3,
      quantize: 4,
    })
    expect(normalizeSeqTiming({})).toEqual({
      metronomeMode: 0,
      metronomeVolume: 1,
      swingAmount: 0,
      swingDiv: 4,
      quantize: 0,
    })
    expect(
      normalizeSeqTiming({
        metronomeMode: 99,
        metronomeVolume: -2,
        swingAmount: 3,
        swingDiv: 0,
        quantize: 42,
      }),
    ).toEqual({
      metronomeMode: 5,
      metronomeVolume: 0,
      swingAmount: 1,
      swingDiv: 1,
      quantize: 16,
    })
    expect(normalizeSeqTimingReply({ ok: false, error: "bad timing" })).toMatchObject({
      ok: false,
      error: "bad timing",
    })
    expect(normalizeSeqTimingReply({ ok: true, swingAmount: 0.5 }).timing.swingAmount).toBe(0.5)
  })
})

describe("sequencer v2 pure transitions", () => {
  test("scene index validation falls back to scene 0", () => {
    const list = scenes()
    expect(seqSceneIndex(list, 0)).toBe(0)
    expect(seqSceneIndex(list, 1)).toBe(1)
    expect(seqSceneIndex(list, 7)).toBe(0)
    expect(seqSceneIndex(list, -1)).toBe(0)
    expect(seqSceneIndex(list, 1.5)).toBe(0)
    expect(seqSceneIndex([], 0)).toBe(0)
    expect(seqSceneIndex([], 2)).toBe(0)
  })

  test("removing a scene follows shifts and falls back to scene 0", () => {
    expect(seqSceneAfterRemove(1, 1, 2)).toBe(0)
    expect(seqSceneAfterRemove(2, 1, 3)).toBe(1)
    expect(seqSceneAfterRemove(0, 1, 2)).toBe(0)
    expect(seqSceneAfterRemove(1, 0, 2)).toBe(0)
    expect(seqSceneAfterRemove(3, 1, 2)).toBe(0)
  })

  test("selected scene edits carry the phrase in requests", () => {
    const decks = decksOf(baseModel())
    const toggle = seqToggle(EMPTY_SEQ, decks, 2, 4, 3)
    expect(toggle.requests).toEqual([
      { _tag: "NoteAdd", phrase: 3, chan: 0, step: 4, note: 60, velocity: 100, duration: 1 },
    ])
    const removed = seqToggle(toggle.seq, decks, 2, 4, 3)
    expect(removed.requests).toEqual([
      { _tag: "NoteRemove", phrase: 3, chan: 0, step: 4, note: 60 },
    ])
    expect(seqSetLength(EMPTY_SEQ, decks, 2, 8, 3).requests).toEqual([
      { _tag: "Length", phrase: 3, chan: 0, steps: 8 },
    ])
    expect(seqClearAll(EMPTY_SEQ, 3).requests).toEqual([
      { _tag: "Clear", phrase: 3, chan: null },
    ])
  })

  test("polled state for another phrase never overwrites the selected scene", () => {
    const decks = decksOf(baseModel())
    const seq = applySeqScenes(EMPTY_SEQ, scenes())
    const other = seqStateFixture({ phrase: 0 })
    const selected = seqStateFixture({ phrase: 1, tempo: 96 })
    expect(seqPollState(seq, other, decks, 1)).toBe(seq)
    const applied = seqPollState(seq, selected, decks, 1)
    expect(applied.phrase).toBe(1)
    expect(applied.tempo).toBe(96)
    expect(applied.loaded).toBe(true)
    // default scene check also guards on the state's own phrase
    expect(seqPollState(seq, other, decks, 0).phrase).toBe(0)
  })

  test("edit completion for another phrase merges only global tempo", () => {
    const decks = decksOf(baseModel())
    const seq = {
      ...applySeqState({ ...EMPTY_SEQ, pending: 1 }, seqStateFixture({ phrase: 1 }), decks),
      tempo: 120,
      playing: true,
      pending: 1,
    }
    const tempoReply = { ...seqStateFixture({ phrase: 0, tempo: 140 }), playing: false }
    const reconciled = seqEditSucceeded(seq, tempoReply, decks, 1)
    expect(reconciled.pending).toBe(0)
    expect(reconciled.tempo).toBe(140)
    expect(reconciled.playing).toBe(true)
    expect(reconciled.phrase).toBe(1)
    // the phrase-0 note rows must not replace scene 1's lanes
    expect(reconciled.lanes.find((l) => l.chan === 0)?.notes).toEqual(
      seq.lanes.find((l) => l.chan === 0)?.notes ?? [],
    )
  })

  test("scene play/stop and history completions reconcile pending and notice", () => {
    const decks = decksOf(baseModel())
    const seq = applySeqScenes(EMPTY_SEQ, scenes())
    const started = seqSceneStart(seq)
    expect(started.playing).toBe(true)
    expect(started.pending).toBe(1)
    expect(seqSceneStart(started)).toBe(started)
    const played = seqScenePlaySucceeded(started, seqStateFixture({ phrase: 1, playing: true }), decks, 1)
    expect(played.pending).toBe(0)
    expect(played.playing).toBe(true)
    expect(played.phrase).toBe(1)

    const stopping = seqSceneStop(played)
    expect(stopping.playing).toBe(false)
    expect(stopping.pending).toBe(1)
    expect(seqSceneStop(stopping)).toBe(stopping)
    // stop answers for the server active phrase (0) while scene 1 is selected
    const stopped = seqSceneStopSucceeded(stopping, seqStateFixture({ phrase: 0, playing: false }), decks, 1)
    expect(stopped.pending).toBe(0)
    expect(stopped.playing).toBe(false)

    const history = seqHistorySucceeded(
      { ...seq, pending: 1 },
      seqStateFixture({ phrase: 1 }),
      decks,
      1,
      "undo",
      true,
    )
    expect(history.pending).toBe(0)
    expect(history.sceneNotice).toBe("undone")
    const nothing = seqHistorySucceeded(
      { ...seq, pending: 1 },
      seqStateFixture({ phrase: 1 }),
      decks,
      1,
      "redo",
      false,
    )
    expect(nothing.sceneNotice).toBe("nothing to redo")
  })

  test("timing drafts guard in-progress edits from engine sync", () => {
    const seq = applySeqTiming({ ...EMPTY_SEQ }, seqTimingFixture())
    const drafted = seqTimingDraftUpdated(seq, "swingAmount", "0.5")
    expect(drafted.timingDrafts.swingAmount).toBe("0.5")
    expect(seqTimingFieldText(drafted, "swingAmount")).toBe("0.5")
    // an engine refresh updates committed values but leaves the draft visible
    const synced = applySeqTiming(drafted, { ...seqTimingFixture(), swingAmount: 0.1 })
    expect(synced.timing.swingAmount).toBe(0.1)
    expect(synced.timingDrafts.swingAmount).toBe("0.5")
    expect(seqTimingFieldText(synced, "swingAmount")).toBe("0.5")
    // committing clears the draft and optimistically sets the value
    const committed = seqTimingCommitted(synced, "swingAmount", 0.25)
    expect(committed.timingDrafts.swingAmount).toBeNull()
    expect(committed.timing.swingAmount).toBe(0.25)
    expect(seqTimingFieldText(committed, "swingAmount")).toBe("0.25")
  })

  test("timing input validation and patches follow backend ranges", () => {
    expect(parseSeqTimingInput("metronomeMode", "5")).toBe(5)
    expect(parseSeqTimingInput("metronomeMode", "6")).toBeNull()
    expect(parseSeqTimingInput("metronomeVolume", "0.5")).toBe(0.5)
    expect(parseSeqTimingInput("metronomeVolume", "1.1")).toBeNull()
    expect(parseSeqTimingInput("swingAmount", "")).toBeNull()
    expect(parseSeqTimingInput("swingAmount", "abc")).toBeNull()
    expect(parseSeqTimingInput("swingDiv", "4")).toBe(4)
    expect(parseSeqTimingInput("swingDiv", "0")).toBeNull()
    expect(parseSeqTimingInput("quantize", "16")).toBe(16)
    expect(parseSeqTimingInput("quantize", "17")).toBeNull()
    expect(seqTimingPatchFor("swingAmount", 0.25)).toEqual({
      metronomeMode: null,
      metronomeVolume: null,
      swingAmount: 0.25,
      swingDiv: null,
      quantize: null,
    })
    expect(seqTimingPatchFor("metronomeMode", 2)).toEqual({
      metronomeMode: 2,
      metronomeVolume: null,
      swingAmount: null,
      swingDiv: null,
      quantize: null,
    })
  })
})

describe("sequencer v2 update transitions", () => {
  test("bootstrap applies scene list and timing and defaults to scene 0", () => {
    const empty = EMPTY_MODEL(DEFAULT_PROPS)
    const [model, cmds] = step(
      { ...empty, seqScene: 2 },
      AppMessage.Bootstrapped({
        state: null,
        stateError: "box down",
        lp: null,
        lpError: null,
        seq: seqStateFixture(),
        seqError: null,
        seqScenes: { scenes: scenes(), active: 1 },
        seqScenesError: null,
        seqTiming: seqTimingFixture(),
        seqTimingError: null,
        health: null,
        healthError: null,
        audioOutputs: { _tag: "Hidden" },
      }),
    )
    expect(model.seq.loaded).toBe(true)
    expect(model.seq.scenes).toEqual(scenes())
    expect(model.seq.scenesLoaded).toBe(true)
    expect(model.seq.timing).toEqual(seqTimingFixture())
    expect(model.seq.timingLoaded).toBe(true)
    expect(model.seqScene).toBe(0)
    expect(model.seqSceneDialog).toEqual({ _tag: "None" })
    expect(cmds.map((c) => c._tag)).toContain("ControlFollow")

    const [failed, failedCmds] = step(empty, AppMessage.Bootstrapped({
      state: null,
      stateError: null,
      lp: null,
      lpError: null,
      seq: null,
      seqError: null,
      seqScenes: null,
      seqScenesError: "scenes down",
      seqTiming: null,
      seqTimingError: "timing down",
      health: null,
      healthError: null,
      audioOutputs: { _tag: "Hidden" },
    }))
    expect(failed.seqScene).toBe(0)
    expect(failed.seq.sceneError).toBe("timing down")
    expect(failedCmds.map((c) => c._tag)).toContain("ControlFollow")
  })

  test("scene selection loads the phrase and invalid indexes fall back to 0", () => {
    const m = loadedModel()
    const [selected, cmds] = step(m, AppMessage.ClickedSeqScene({ index: 1 }))
    expect(selected.seqScene).toBe(1)
    expect(selected.seq.scenesBusy).toBe(true)
    expect(cmds).toEqual([{ _tag: "SeqSceneLoad", index: 1 }])

    const [fallback, fallbackCmds] = step(m, AppMessage.ClickedSeqScene({ index: 9 }))
    expect(fallback.seqScene).toBe(0)
    expect(fallbackCmds).toEqual([{ _tag: "SeqSceneLoad", index: 0 }])

    const [fromOther, fromOtherCmds] = step(sceneModel(1), AppMessage.ClickedSeqScene({ index: 9 }))
    expect(fromOther.seqScene).toBe(0)
    expect(fromOtherCmds).toEqual([{ _tag: "SeqSceneLoad", index: 0 }])
  })

  test("scene load applies matching phrase state, clears busy and ignores stale replies", () => {
    const [pending] = step(loadedModel(), AppMessage.ClickedSeqScene({ index: 1 }))
    const state = seqStateFixture({ phrase: 1, tempo: 98 })
    const stale = seqStateFixture({ phrase: 0, tempo: 150 })
    expect(step(pending, AppMessage.SeqSceneLoaded({ state: stale }))[0].seq.scenesBusy).toBe(true)
    const [loaded] = step(pending, AppMessage.SeqSceneLoaded({ state }))
    expect(loaded.seq.scenesBusy).toBe(false)
    expect(loaded.seq.phrase).toBe(1)
    expect(loaded.seq.tempo).toBe(98)
    expect(loaded.seq.sceneError).toBeNull()

    const [failed] = step(pending, AppMessage.SeqSceneLoadFailed({ index: 1, message: "no such scene" }))
    expect(failed.seq.scenesBusy).toBe(false)
    expect(failed.seq.sceneError).toBe("no such scene")
  })

  test("rapid scene selections queue the latest request and drain after the load settles", () => {
    const eight: SeqSceneSummary[] = Array.from({ length: 8 }, (_, index) => ({
      index,
      name: `Scene ${index + 1}`,
      playing: false,
    }))
    const m: AppModel = {
      ...loadedModel(),
      seqScene: 0,
      seq: applySeqScenes(loadedModel().seq, eight),
    }
    const [at7, cmds7] = step(m, AppMessage.ClickedSeqScene({ index: 7 }))
    expect(at7.seqScene).toBe(7)
    expect(at7.seq.scenesBusy).toBe(true)
    expect(at7.seq.sceneLoading).toBe(true)
    expect(at7.seq.queuedScene).toBeNull()
    expect(cmds7).toEqual([{ _tag: "SeqSceneLoad", index: 7 }])

    const [at3, cmds3] = step(at7, AppMessage.ClickedSeqScene({ index: 3 }))
    expect(at3.seqScene).toBe(7)
    expect(at3.seq.queuedScene).toBe(3)
    expect(cmds3).toEqual([])
    const [at5, cmds5] = step(at3, AppMessage.ClickedSeqScene({ index: 5 }))
    expect(at5.seq.queuedScene).toBe(5)
    expect(cmds5).toEqual([])
    const [at1, cmds1] = step(at5, AppMessage.ClickedSeqScene({ index: 1 }))
    expect(at1.seq.queuedScene).toBe(1)
    expect(at1.seqScene).toBe(7)
    expect(cmds1).toEqual([])

    // Scene 7 settles; the queued Scene 1 is requested next.
    const [after7, cmdsAfter7] = step(
      at1,
      AppMessage.SeqSceneLoaded({ state: seqStateFixture({ phrase: 7 }) }),
    )
    expect(after7.seqScene).toBe(1)
    expect(after7.seq.scenesBusy).toBe(true)
    expect(after7.seq.sceneLoading).toBe(true)
    expect(after7.seq.queuedScene).toBeNull()
    expect(cmdsAfter7).toEqual([{ _tag: "SeqSceneLoad", index: 1 }])

    // Scene 1 settles: final selection is the last requested scene.
    const [after1, cmdsAfter1] = step(
      after7,
      AppMessage.SeqSceneLoaded({ state: seqStateFixture({ phrase: 1 }) }),
    )
    expect(after1.seqScene).toBe(1)
    expect(after1.seq.phrase).toBe(1)
    expect(after1.seq.scenesBusy).toBe(false)
    expect(after1.seq.sceneLoading).toBe(false)
    expect(after1.seq.queuedScene).toBeNull()
    expect(cmdsAfter1).toEqual([])
  })

  test("queued scene request clears on load failure and when other scene flows take over", () => {
    const eight: SeqSceneSummary[] = Array.from({ length: 8 }, (_, index) => ({
      index,
      name: `Scene ${index + 1}`,
      playing: false,
    }))
    const m: AppModel = {
      ...loadedModel(),
      seqScene: 0,
      seq: applySeqScenes(loadedModel().seq, eight),
    }
    const [at7] = step(m, AppMessage.ClickedSeqScene({ index: 7 }))
    const [queued] = step(at7, AppMessage.ClickedSeqScene({ index: 1 }))
    expect(queued.seq.queuedScene).toBe(1)

    // A failed load clears busy and drops the queued request.
    const [failed] = step(
      queued,
      AppMessage.SeqSceneLoadFailed({ index: 7, message: "scene unavailable" }),
    )
    expect(failed.seq.scenesBusy).toBe(false)
    expect(failed.seq.sceneLoading).toBe(false)
    expect(failed.seq.queuedScene).toBeNull()
    expect(failed.seq.sceneError).toBe("scene unavailable")
    expect(failed.seqScene).toBe(7)

    // Scene play cancels a queued switch.
    const [played, playedCmds] = step(queued, AppMessage.ClickedSeqScenePlay())
    expect(played.seq.queuedScene).toBeNull()
    expect(playedCmds).toEqual([{ _tag: "SeqScenePlay", index: 7 }])

    // Add/duplicate/remove results issue their own load and keep the queue empty.
    const [added, addedCmds] = step(
      queued,
      AppMessage.SeqSceneAdded({ scenes: eight, index: 8 }),
    )
    expect(added.seq.queuedScene).toBeNull()
    expect(added.seq.sceneLoading).toBe(true)
    expect(addedCmds).toEqual([{ _tag: "SeqSceneLoad", index: 8 }])
    const [removed, removedCmds] = step(
      { ...queued, seqScene: 1 },
      AppMessage.SeqSceneRemoved({ scenes: [eight[0]!], index: 1 }),
    )
    expect(removed.seq.queuedScene).toBeNull()
    expect(removed.seq.sceneLoading).toBe(true)
    expect(removedCmds).toEqual([{ _tag: "SeqSceneLoad", index: 0 }])
  })

  test("stale scene poll failures are ignored while busy or for another scene", () => {
    const m = sceneModel(1)
    const [stale] = step(m, AppMessage.SeqPollFailed({ message: "400 bad request", phrase: 0 }))
    expect(stale.seq.error).toBeNull()

    const [loading] = step(m, AppMessage.ClickedSeqScene({ index: 0 }))
    expect(loading.seq.scenesBusy).toBe(true)
    const [duringLoad] = step(
      loading,
      AppMessage.SeqPollFailed({ message: "400 bad request", phrase: 0 }),
    )
    expect(duringLoad.seq.error).toBeNull()

    // A real failure for the selected idle scene stays visible.
    const [real] = step(m, AppMessage.SeqPollFailed({ message: "engine down", phrase: 1 }))
    expect(real.seq.error).toBe("engine down")
  })

  test("sequencer updates arrive through the push channel, not polling subscriptions", () => {
    const app = readFileSync(new URL("../app.ts", import.meta.url), "utf8")
    expect(app).toContain('Subscription.make("server-events", serverEventsStream)')
    expect(app).toContain('Subscription.make("watch-seq", model.seqScene')
    expect(app).not.toContain("pollStream")
    expect(app).not.toContain("poll-seq")
    expect(app).not.toContain("poll-state")
    expect(app).not.toContain("poll-lp")
    expect(app).not.toContain("poll-mpk")
  })

  test("edits on a selected scene carry phrase and polling uses the selected scene", () => {
    const m = sceneModel(1)
    const [cell, cellCmds] = step(m, AppMessage.ClickedSeqCell({ deckId: 2, step: 0 }))
    expect(cellCmds).toEqual([
      { _tag: "SeqEdit", request: { _tag: "NoteAdd", phrase: 1, chan: 0, step: 0, note: 60, velocity: 100, duration: 1 } },
    ])
    expect(cell.seq.pending).toBe(1)
    const [len, lenCmds] = step(m, AppMessage.UpdatedSeqLength({ steps: 8 }))
    expect(lenCmds[0]).toEqual({
      _tag: "SeqEdit",
      request: { _tag: "Length", phrase: 1, chan: 0, steps: 8 },
    })
    // clear confirms on every viewport: the first click only arms it
    const [armed, armCmds] = step(m, AppMessage.ClickedSeqClear())
    expect(armCmds).toEqual([])
    expect(armed.seqClearArmed).toBe(true)
    const [cleared, clearCmds] = step(armed, AppMessage.ClickedSeqClear())
    expect(clearCmds).toEqual([
      { _tag: "SeqEdit", request: { _tag: "Clear", phrase: 1, chan: null } },
    ])
    expect(cleared.seqClearArmed).toBe(false)

    // scene 0 state must not overwrite selected scene 1
    const before = { ...m, seq: { ...m.seq, loaded: false, phrase: 0, tempo: 111 } }
    const [ignored] = step(before, AppMessage.SeqStatePolled({ state: seqStateFixture({ phrase: 0, tempo: 120 }) }))
    expect(ignored.seq.loaded).toBe(false)
    expect(ignored.seq.tempo).toBe(111)
    const [applied] = step(before, AppMessage.SeqStatePolled({ state: seqStateFixture({ phrase: 1, tempo: 99 }) }))
    expect(applied.seq.loaded).toBe(true)
    expect(applied.seq.phrase).toBe(1)
    expect(applied.seq.tempo).toBe(99)

    const [wrongPh] = step(m, AppMessage.SeqPlayheadPolled({
      phrase: 0,
      playhead: { ok: true, beat: 2, playing: true, playingSequences: 1, step: 4, decks: [] },
    }))
    expect(wrongPh.seq.playing).toBe(false)
    const [rightPh] = step(m, AppMessage.SeqPlayheadPolled({
      phrase: 1,
      playhead: { ok: true, beat: 2, playing: true, playingSequences: 1, step: 4, decks: [] },
    }))
    expect(rightPh.seq.playing).toBe(true)
    expect(rightPh.seq.step).toBe(4)
  })

  test("scene add/duplicate select the new row and load it; refresh reconciles the list", () => {
    const m = loadedModel()
    const [adding, addCmds] = step(m, AppMessage.ClickedSeqSceneAdd())
    expect(adding.seq.scenesBusy).toBe(true)
    expect(addCmds).toEqual([{ _tag: "SeqSceneAdd", name: null }])
    const grown = [...scenes(), { index: 2, name: "Scene 3", playing: false }]
    const [added, addedCmds] = step(adding, AppMessage.SeqSceneAdded({ scenes: grown, index: 2 }))
    expect(added.seqScene).toBe(2)
    expect(added.seq.scenes).toEqual(grown)
    expect(added.seq.scenesBusy).toBe(true)
    expect(added.seq.sceneNotice).toBe("scene added")
    expect(addedCmds).toEqual([{ _tag: "SeqSceneLoad", index: 2 }])
    const [loaded] = step(added, AppMessage.SeqSceneLoaded({ state: seqStateFixture({ phrase: 2 }) }))
    expect(loaded.seq.scenesBusy).toBe(false)

    const m1 = sceneModel(1)
    const [duping, dupCmds] = step(m1, AppMessage.ClickedSeqSceneDuplicate())
    expect(dupCmds).toEqual([{ _tag: "SeqSceneDuplicate", index: 1, name: null }])
    const [duped, dupedCmds] = step(duping, AppMessage.SeqSceneDuplicated({ scenes: grown, index: 1 }))
    expect(duped.seqScene).toBe(1)
    expect(duped.seq.sceneNotice).toBe("scene duplicated")
    expect(dupedCmds).toEqual([{ _tag: "SeqSceneLoad", index: 1 }])

    const [refreshing, refreshCmds] = step(m, AppMessage.ClickedSeqSceneRefresh())
    expect(refreshCmds).toEqual([{ _tag: "FetchSeqScenes" }, { _tag: "FetchSeqTiming" }])
    expect(refreshing.seq.sceneError).toBeNull()
    const [fetched, fetchedCmds] = step(refreshing, AppMessage.SeqScenesFetched({ scenes: grown }))
    expect(fetched.seq.scenes).toEqual(grown)
    expect(fetchedCmds).toEqual([])
    const [failed] = step(refreshing, AppMessage.SeqScenesFailed({ message: "scenes unavailable" }))
    expect(failed.seq.sceneError).toBe("scenes unavailable")
    // a fetched list that dropped the selected scene falls back to 0 and reloads
    const atTwo = { ...m, seqScene: 2, seq: { ...m.seq, scenes: grown } }
    const [shrunk, shrunkCmds] = step(atTwo, AppMessage.SeqScenesFetched({ scenes: scenes() }))
    expect(shrunk.seqScene).toBe(0)
    expect(shrunkCmds).toEqual([{ _tag: "SeqSceneLoad", index: 0 }])
  })

  test("rename dialog validates, trims, cancels and surfaces backend errors", () => {
    const m = loadedModel()
    const [opened] = step(sceneModel(1), AppMessage.ClickedSeqSceneRename())
    expect(opened.seqSceneDialog).toEqual({ _tag: "Rename", index: 1, value: "Verse", error: null })
    expect(step(opened, AppMessage.ClickedSeqSceneRenameCancel())[0].seqSceneDialog).toEqual({ _tag: "None" })
    expect(step(opened, AppMessage.ClickedSeqSceneRenameCancel())[1]).toEqual([])

    const [typed] = step(opened, AppMessage.UpdatedSeqSceneRename({ value: "   " }))
    const [blank, blankCmds] = step(typed, AppMessage.ClickedSeqSceneRenameSave())
    expect(blankCmds).toEqual([])
    expect(blank.seqSceneDialog).toMatchObject({ _tag: "Rename", error: "name is required" })

    const long = "x".repeat(65)
    const [tooLong, longCmds] = step(
      opened,
      AppMessage.UpdatedSeqSceneRename({ value: long }),
    )
    expect(longCmds).toEqual([])
    const [longSave, longSaveCmds] = step(tooLong, AppMessage.ClickedSeqSceneRenameSave())
    expect(longSaveCmds).toEqual([])
    expect(longSave.seqSceneDialog).toMatchObject({ error: "name is too long (max 64)" })

    const [valid] = step(opened, AppMessage.UpdatedSeqSceneRename({ value: "  Chorus  " }))
    const [saving, saveCmds] = step(valid, AppMessage.ClickedSeqSceneRenameSave())
    expect(saveCmds).toEqual([{ _tag: "SeqSceneRename", index: 1, name: "Chorus" }])
    expect(saving.seq.scenesBusy).toBe(true)
    const renamedList = [scenes()[0]!, { index: 1, name: "Chorus", playing: false }]
    const [renamed, renamedCmds] = step(
      saving,
      AppMessage.SeqSceneRenamed({ scenes: renamedList, index: 1, name: "Chorus" }),
    )
    expect(renamedCmds).toEqual([])
    expect(renamed.seqSceneDialog).toEqual({ _tag: "None" })
    expect(renamed.seq.scenes).toEqual(renamedList)
    expect(renamed.seq.scenesBusy).toBe(false)
    expect(renamed.seq.sceneNotice).toBe("renamed to “Chorus”")

    const [failed] = step(
      saving,
      AppMessage.SeqSceneActionFailed({ operation: "rename", message: "invalid name" }),
    )
    expect(failed.seq.scenesBusy).toBe(false)
    expect(failed.seq.sceneError).toBe("invalid name")
    expect(failed.seqSceneDialog).toMatchObject({
      _tag: "Rename",
      index: 1,
      error: "invalid name",
    })
    expect(m.seqScene).toBe(0)
  })

  test("remove requires confirmation, refuses scene 0 and keeps the selection valid", () => {
    const atZero = loadedModel()
    const [noop, noopCmds] = step(atZero, AppMessage.ClickedSeqSceneRemove())
    expect(noop.seqSceneDialog).toEqual({ _tag: "None" })
    expect(noopCmds).toEqual([])

    const atOne = sceneModel(1)
    const [asked] = step(atOne, AppMessage.ClickedSeqSceneRemove())
    expect(asked.seqSceneDialog).toEqual({ _tag: "ConfirmRemove", index: 1 })
    expect(step(asked, AppMessage.ClickedSeqSceneRemoveCancel())[0].seqSceneDialog).toEqual({ _tag: "None" })
    const [confirmed, confirmCmds] = step(asked, AppMessage.ClickedSeqSceneRemoveConfirm())
    expect(confirmCmds).toEqual([{ _tag: "SeqSceneRemove", index: 1 }])
    expect(confirmed.seq.scenesBusy).toBe(true)
    expect(confirmed.seqSceneDialog).toEqual({ _tag: "None" })

    // removing the selected scene loads the fallback scene 0
    const [removed, removedCmds] = step(
      confirmed,
      AppMessage.SeqSceneRemoved({ scenes: [scenes()[0]!], index: 1 }),
    )
    expect(removed.seqScene).toBe(0)
    expect(removed.seqSceneDialog).toEqual({ _tag: "None" })
    expect(removed.seq.playing).toBe(false)
    expect(removed.seq.sceneNotice).toBe("scene removed")
    expect(removed.seq.scenesBusy).toBe(true)
    expect(removedCmds).toEqual([{ _tag: "SeqSceneLoad", index: 0 }])

    // removing a scene before the selection shifts the selection down
    const atTwo: AppModel = {
      ...atOne,
      seqScene: 2,
      seq: { ...atOne.seq, scenes: [...scenes(), { index: 2, name: "Scene 3", playing: false }] },
    }
    const [shifted, shiftedCmds] = step(
      atTwo,
      AppMessage.SeqSceneRemoved({ scenes: [scenes()[0]!, { index: 1, name: "Scene 3", playing: false }], index: 1 }),
    )
    expect(shifted.seqScene).toBe(1)
    expect(shiftedCmds).toEqual([{ _tag: "SeqSceneLoad", index: 1 }])
    expect(shifted.seq.playing).toBe(false)

    // removing a scene after the selection keeps it and needs no reload
    const [kept, keptCmds] = step(
      atZero,
      AppMessage.SeqSceneRemoved({ scenes: [scenes()[0]!], index: 1 }),
    )
    expect(kept.seqScene).toBe(0)
    expect(kept.seq.scenesBusy).toBe(false)
    expect(keptCmds).toEqual([])

    const [failed] = step(
      confirmed,
      AppMessage.SeqSceneActionFailed({ operation: "remove", message: "scene 0 cannot be removed" }),
    )
    expect(failed.seq.scenesBusy).toBe(false)
    expect(failed.seq.sceneError).toBe("scene 0 cannot be removed")
  })

  test("play/stop selected scene uses scene routes while #seq-play keeps transport at scene 0", () => {
    const atZero = loadedModel()
    const [transport, transportCmds] = step(atZero, AppMessage.ClickedSeqPlay())
    expect(transport.seq.playing).toBe(true)
    expect(transportCmds).toEqual([
      { _tag: "SeqEdit", request: { _tag: "Transport", action: "start" } },
    ])

    const atOne = sceneModel(1)
    const [playing, playCmds] = step(atOne, AppMessage.ClickedSeqPlay())
    expect(playing.seq.playing).toBe(true)
    expect(playing.seq.pending).toBe(1)
    expect(playCmds).toEqual([{ _tag: "SeqScenePlay", index: 1 }])
    const [started, startedCmds] = step(
      playing,
      AppMessage.SeqScenePlayed({ state: seqStateFixture({ phrase: 1, playing: true }) }),
    )
    expect(started.seq.pending).toBe(0)
    expect(started.seq.playing).toBe(true)
    expect(startedCmds).toEqual([{ _tag: "FetchSeqScenes" }])

    const [stopping, stopCmds] = step(started, AppMessage.ClickedSeqPlay())
    expect(stopping.seq.playing).toBe(false)
    expect(stopping.seq.pending).toBe(1)
    expect(stopCmds).toEqual([{ _tag: "SeqSceneStop" }])
    const [stopped, stoppedCmds] = step(
      stopping,
      AppMessage.SeqSceneStopped({ state: seqStateFixture({ phrase: 0, playing: false }) }),
    )
    expect(stopped.seq.pending).toBe(0)
    expect(stopped.seq.playing).toBe(false)
    expect(stopped.seq.phrase).toBe(1) // selected scene state is not replaced by the active-phrase reply
    expect(stoppedCmds).toEqual([{ _tag: "FetchSeqScenes" }])

    // the explicit scene play button uses scene launch even for scene 0
    const [scene0Play, scene0Cmds] = step(atZero, AppMessage.ClickedSeqScenePlay())
    expect(scene0Cmds).toEqual([{ _tag: "SeqScenePlay", index: 0 }])

    const [failed] = step(playing, AppMessage.SeqScenePlayFailed({ message: "engine busy" }))
    expect(failed.seq.pending).toBe(0)
    expect(failed.seq.sceneError).toBe("engine busy")
  })

  test("undo/redo target the focused deck and selected scene and reconcile state", () => {
    const m = sceneModel(1)
    const [undo, undoCmds] = step(m, AppMessage.ClickedSeqUndo())
    expect(undoCmds).toEqual([{ _tag: "SeqUndo", phrase: 1, chan: 0 }])
    expect(undo.seq.pending).toBe(1)
    // undo is refused while an edit is already pending
    expect(step(undo, AppMessage.ClickedSeqUndo())).toEqual([undo, []])

    const [done] = step(
      undo,
      AppMessage.SeqHistoryCompleted({
        kind: "undo",
        changed: true,
        state: seqStateFixture({ phrase: 1, tempo: 101 }),
      }),
    )
    expect(done.seq.pending).toBe(0)
    expect(done.seq.sceneNotice).toBe("undone")
    expect(done.seq.tempo).toBe(101)

    const [redo, redoCmds] = step(m, AppMessage.ClickedSeqRedo())
    expect(redoCmds).toEqual([{ _tag: "SeqRedo", phrase: 1, chan: 0 }])
    const [nothing] = step(
      redo,
      AppMessage.SeqHistoryCompleted({
        kind: "redo",
        changed: false,
        state: seqStateFixture({ phrase: 1 }),
      }),
    )
    expect(nothing.seq.pending).toBe(0)
    expect(nothing.seq.sceneNotice).toBe("nothing to redo")

    const [failed] = step(
      redo,
      AppMessage.SeqHistoryFailed({ message: "invalid chan" }),
    )
    expect(failed.seq.pending).toBe(0)
    expect(failed.seq.sceneError).toBe("invalid chan")
  })

  test("timing controls toggle, draft, commit and error without losing drafts on sync", () => {
    const m = loadedModel()
    const [opened, openCmds] = step(m, AppMessage.ClickedSeqTimingButton())
    expect(opened.seqTimingOpen).toBe(true)
    expect(openCmds).toEqual([])
    expect(step(opened, AppMessage.ClickedSeqTimingButton())[0].seqTimingOpen).toBe(false)

    const notLoaded = { ...m, seq: { ...m.seq, timingLoaded: false } }
    expect(step(notLoaded, AppMessage.ClickedSeqTimingButton())[1]).toEqual([
      { _tag: "FetchSeqTiming" },
    ])

    const [drafted, draftCmds] = step(m, AppMessage.UpdatedSeqTimingDraft({ field: "swingAmount", value: "0.5" }))
    expect(draftCmds).toEqual([])
    expect(seqTimingFieldText(drafted.seq, "swingAmount")).toBe("0.5")

    // a timing refresh keeps the in-progress draft visible
    const [synced] = step(drafted, AppMessage.SeqTimingLoaded({ timing: seqTimingFixture() }))
    expect(seqTimingFieldText(synced.seq, "swingAmount")).toBe("0.5")
    expect(synced.seq.timing.swingAmount).toBe(0)

    const [committed, commitCmds] = step(drafted, AppMessage.UpdatedSeqTiming({ field: "swingAmount", value: "0.25" }))
    expect(committed.seq.timing.swingAmount).toBe(0.25)
    expect(committed.seq.timingDrafts.swingAmount).toBeNull()
    expect(commitCmds).toEqual([
      {
        _tag: "SeqTimingSet",
        patch: {
          metronomeMode: null,
          metronomeVolume: null,
          swingAmount: 0.25,
          swingDiv: null,
          quantize: null,
        },
      },
    ])

    const [invalid, invalidCmds] = step(drafted, AppMessage.UpdatedSeqTiming({ field: "swingAmount", value: "2" }))
    expect(invalidCmds).toEqual([])
    expect(invalid.seq.sceneError).toBe("invalid timing value")
    expect(invalid.seq.timingDrafts.swingAmount).toBeNull()

    const [setFailed, setFailedCmds] = step(committed, AppMessage.SeqTimingSetFailed({ message: "bad timing" }))
    expect(setFailed.seq.sceneError).toBe("bad timing")
    expect(setFailedCmds).toEqual([{ _tag: "FetchSeqTiming" }])

    const [fetchFailed] = step(m, AppMessage.SeqTimingFailed({ message: "timing down" }))
    expect(fetchFailed.seq.sceneError).toBe("timing down")

    const [loaded] = step(
      { ...m, seq: { ...m.seq, timingLoaded: false, sceneError: "timing down" } },
      AppMessage.SeqTimingLoaded({ timing: { ...seqTimingFixture(), quantize: 4, swingDiv: 2 } }),
    )
    expect(loaded.seq.timing.quantize).toBe(4)
    expect(loaded.seq.timing.swingDiv).toBe(2)
    expect(loaded.seq.sceneError).toBeNull()
    // resync after a rejected set keeps the rejection message visible
    const [resynced] = step(setFailed, AppMessage.SeqTimingLoaded({ timing: seqTimingFixture() }))
    expect(resynced.seq.sceneError).toBe("bad timing")
  })

  test("busy scene mutations guard against overlapping actions", () => {
    const m = loadedModel()
    const [adding] = step(m, AppMessage.ClickedSeqSceneAdd())
    expect(step(adding, AppMessage.ClickedSeqSceneAdd())).toEqual([adding, []])
    expect(step(adding, AppMessage.ClickedSeqSceneDuplicate())).toEqual([adding, []])
    expect(step(adding, AppMessage.ClickedSeqScene({ index: 1 }))).toEqual([adding, []])
    expect(step(adding, AppMessage.ClickedSeqCell({ deckId: 2, step: 0 }))).toEqual([adding, []])
    const cmds: ReadonlyArray<CoreCmd> = step(adding, AppMessage.ClickedSeqSceneRefresh())[1]
    expect(cmds).toEqual([])
  })
})
