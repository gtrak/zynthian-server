// Hardware-independent API integration suite.
//
// Safe tests run against both the simulator and a live box: they capture the
// baseline, mutate only via documented endpoints, and restore state in
// `finally` blocks.  Destructive round-trips are simulator-only unless
// INTEGRATION_ALLOW_DESTRUCTIVE=1 is explicitly set.

import { afterAll, beforeAll, expect, test } from "bun:test"
import * as H from "./helpers.js"

const LIVE_BACKUP_FILES = [
  "webui-routes.json",
  "webui-seq.json",
  "webui-setlist.json",
  "webui-favorites.json",
]
const ALLOWED_BACKUP_FILES = [
  "webui-decks.json",
  "webui-deck-recovery.zss",
  "webui-routes.json",
  "webui-seq.json",
  "webui-setlist.json",
  "webui-launchpad.json",
  "webui-favorites.json",
  "webui-mpk.json",
]

beforeAll(async () => {
  // Simulator-only: every file starts from the deterministic seed.  Bun runs
  // test files sequentially, so this cannot race another suite.
  await H.resetSim()
})

afterAll(async () => {
  if (H.isSim) await H.resetSim()
})

test("health, version and state expose the hardware-independent contract", async () => {
  const version = await H.getJson<any>("/api/version")
  expect(version.ok).toBe(true)
  expect(typeof version.version).toBe("string")
  expect(version.version.length).toBeGreaterThan(0)

  const health = await H.getJson<any>("/api/health")
  expect(health.ok).toBe(true)
  expect(typeof health.summary).toBe("string")
  expect(typeof health.ts).toBe("number")
  expect(Array.isArray(health.checks)).toBe(true)
  expect(health.checks.length).toBeGreaterThanOrEqual(3)
  for (const check of health.checks) {
    expect(typeof check.id).toBe("string")
    expect(check.id.length).toBeGreaterThan(0)
    expect(typeof check.label).toBe("string")
    expect(["ok", "warn", "fail"]).toContain(check.level)
    expect(typeof check.detail).toBe("string")
  }

  const state = await H.getState()
  expect(state.zynthian).toBeTruthy()
  expect(Array.isArray(state.zynthian.chains)).toBe(true)
  const decks = H.decksOfState(state)
  expect(decks.length).toBeGreaterThan(0)
  expect(decks.some((deck) => H.synthOfDeck(deck) !== null)).toBe(true)
  for (const deck of decks) {
    expect(Number.isInteger(deck.midi_chan)).toBe(true)
    expect(Array.isArray(deck.processors)).toBe(true)
  }
  // Hardware independence: no test requires any device to be connected.
  expect(Array.isArray(state.devices ?? [])).toBe(true)
  expect(Array.isArray(state.zynthian.devices ?? [])).toBe(true)

  if (H.isSim) {
    const panic = await H.postJson<any>("/api/panic", {})
    expect(panic.ok).toBe(true)
  }
})

test.if(H.isSim)(
  "sim-only fault injection: delay_state snapshots /api/state before sleeping",
  async () => {
    const baseline = await H.captureGlobalBaseline()
    const state = await H.getState()
    const decks = H.decksOfState(state)
    const original = H.activeChainIdOf(state)
    const other = decks.find((d) => d.id !== original)
    if (!other) throw new Error("no second deck available for delay test")
    try {
      await H.setSimDelayState(400, 1)
      const started = Date.now()
      const delayedPromise = H.getState()
      await Bun.sleep(100)
      await H.postJson("/api/cmd", { cmd: "focus", chain_id: other.id })
      const delayed = await delayedPromise
      const elapsed = Date.now() - started
      expect(elapsed).toBeGreaterThanOrEqual(300)
      // The delayed response was snapshotted before the sleep/mutation.
      expect(H.activeChainIdOf(delayed)).toBe(original)
      const after = await H.getState()
      expect(H.activeChainIdOf(after)).toBe(other.id)
    } finally {
      await H.restoreActiveChain(baseline.activeChainId).catch(() => {})
    }
  },
)

test("focus command and MPK preset stepping round-trip on a non-focused deck", async () => {
  const global = await H.captureGlobalBaseline()
  const state = await H.getState()
  const target = H.chooseNonFocusedDeck(state)
  if (!target) throw new Error("no non-focused synth deck available")
  const baseline = await H.captureDeckBaseline(target.id)
  try {
    const focusReply = await H.postJson<any>("/api/cmd", { cmd: "focus", chain_id: target.id })
    expect(focusReply.sent).toBe(true)
    expect(focusReply.zynthian?.active_chain_id).toBe(target.id)
    await H.waitState("focus command applied", (s) => H.activeChainIdOf(s) === target.id)

    const before = await H.getState()
    const beforePreset = H.synthOfDeck(H.findDeck(before, target.id))?.preset ?? null
    const stepReply = await H.postJson<any>("/api/mpk/action", { action: "preset", step: 1 })
    expect(stepReply.ok).toBe(true)
    expect(typeof stepReply.rev).toBe("number")
    expect(stepReply.focusedDeck).toBe(target.id)

    const multiplePresets =
      baseline.presetLocation === null ? true : baseline.presetLocation.presetCount > 1
    if (multiplePresets && beforePreset !== null) {
      expect(stepReply.focusedPreset).not.toBe(beforePreset)
    }
    const after = await H.waitState("focused preset reflected in /api/state", (s) => {
      const preset = H.synthOfDeck(H.findDeck(s, target.id))?.preset ?? null
      return preset === stepReply.focusedPreset
    })
    expect(H.synthOfDeck(H.findDeck(after, target.id))?.preset).toBe(stepReply.focusedPreset)

    // Step back with the same action; fall back to an exact catalog restore if
    // the live driver crosses a bank boundary differently.
    const back = await H.postJson<any>("/api/mpk/action", { action: "preset", step: -1 })
    expect(back.ok).toBe(true)
    const afterBack = await H.getState()
    const presetAfterBack = H.synthOfDeck(H.findDeck(afterBack, target.id))?.preset ?? null
    if (presetAfterBack !== beforePreset) {
      await H.restoreDeckPreset(baseline)
    }
    await H.waitState(
      "preset restored after stepping",
      (s) => (H.synthOfDeck(H.findDeck(s, target.id))?.preset ?? null) === beforePreset,
    )
  } finally {
    await H.restoreDeckPreset(baseline).catch(() => {})
    await H.restoreActiveChain(global.activeChainId).catch(() => {})
  }
})

test("mixer level and synth parameter round-trip through /api/cmd", async () => {
  const baseline = await H.captureDeckBaseline()
  const state = await H.getState()
  const deck = H.findDeck(state, baseline.id)
  const synth = H.synthOfDeck(deck)
  if (!deck || !synth) throw new Error("no focused synth deck available")
  const ctrl = ((synth.controllers ?? []) as any[]).find(
    (c) =>
      c.toggle !== true &&
      Number(c.max) > Number(c.min) &&
      Number.isFinite(Number(c.value)),
  )
  if (!ctrl) throw new Error("no continuous synth controller available")
  const originalValue = Number(ctrl.value)
  const min = Number(ctrl.min)
  const max = Number(ctrl.max)
  let newValue = Math.round(min + (max - min) * 0.37)
  if (newValue === originalValue) {
    newValue = Math.round(originalValue) >= Math.round(max) ? Math.round(min) : Math.round(originalValue) + 1
  }
  if (newValue === originalValue) throw new Error("could not pick a distinct controller value")
  const newLevel = baseline.mixer.level > 0.5 ? 0.42 : 0.73

  try {
    const mixerReply = await H.postJson<any>("/api/cmd", {
      cmd: "mixer",
      chain_id: baseline.id,
      level: newLevel,
    })
    expect(mixerReply.sent).toBe(true)
    await H.waitState("mixer level applied", (s) =>
      H.numClose(H.findDeck(s, baseline.id)?.mixer?.level, newLevel),
    )

    const paramReply = await H.postJson<any>("/api/cmd", {
      cmd: "set_param",
      chain_id: baseline.id,
      proc_id: synth.id,
      symbol: ctrl.symbol,
      value: newValue,
    })
    expect(paramReply.sent).toBe(true)
    await H.waitState("synth parameter applied", (s) => {
      const current = H.findController(H.findDeck(s, baseline.id), ctrl.symbol, synth.id)
      return current !== null && H.numClose(current.ctrl.value, newValue)
    })
  } finally {
    await H.restoreDeckMixer(baseline).catch(() => {})
    await H.restoreDeckController(baseline, ctrl.symbol).catch(() => {})
  }

  const after = await H.getState()
  const deckAfter = H.findDeck(after, baseline.id)
  expect(H.numClose(deckAfter?.mixer?.level, baseline.mixer.level)).toBe(true)
  const ctrlAfter = H.findController(deckAfter, ctrl.symbol, synth.id)
  expect(ctrlAfter).not.toBeNull()
  expect(H.numClose(ctrlAfter?.ctrl?.value, originalValue)).toBe(true)
})

test("MPK stable channel settings validate and restore", async () => {
  const baseline = await H.captureGlobalBaseline()
  const state = await H.getState()
  const deck = H.chooseSynthDeck(state, { preferPreset: false }) ?? H.decksOfState(state)[0]
  if (!deck) throw new Error("no deck available for MPK channel test")
  const validChan = H.deckChannel(deck)
  try {
    const before = await H.getMpkState()
    const reply = await H.postJson<any>("/api/mpk/action", {
      action: "set",
      keysChan: validChan,
      padsChan: validChan,
    })
    expect(reply.ok).toBe(true)
    expect(reply.keysChan).toBe(validChan)
    expect(reply.padsChan).toBe(validChan)
    expect(reply.keysTarget).toBe(validChan)
    expect(reply.padsTarget).toBe(validChan)
    expect(reply.keysTitle).toBe(H.deckTitle(deck))
    expect(reply.padsTitle).toBe(H.deckTitle(deck))
    expect(reply.rev).toBeGreaterThan(before.rev)

    const current = await H.getMpkState()
    expect(current.keysChan).toBe(validChan)
    expect(current.padsChan).toBe(validChan)

    const invalidKeys = await H.http("POST", "/api/mpk/action", { action: "set", keysChan: 16 })
    H.expectStatus(invalidKeys, 400, "MPK invalid keysChan 16")
    expect(invalidKeys.body?.ok).toBe(false)

    const invalidPads = await H.http("POST", "/api/mpk/action", { action: "set", padsChan: -1 })
    H.expectStatus(invalidPads, 400, "MPK invalid padsChan -1")

    const legacy = await H.http("POST", "/api/mpk/action", { action: "set", keysDeck: 1 })
    H.expectStatus(legacy, 400, "MPK legacy keysDeck")
    expect(legacy.body?.ok).toBe(false)

    const badKnobs = await H.http("POST", "/api/mpk/action", {
      action: "set",
      knobActions: ["presets"],
    })
    H.expectStatus(badKnobs, 400, "MPK knobActions wrong length")

    const unknown = await H.http("POST", "/api/mpk/action", { action: "not-an-action" })
    H.expectStatus(unknown, 400, "MPK unknown action")
  } finally {
    await H.restoreMpkBaseline(baseline.mpk).catch(() => {})
  }
})

test("Launchpad mirror settings validate and restore", async () => {
  const baseline = await H.captureGlobalBaseline()
  try {
    const lp = await H.getLpState()
    expect(lp.ok).toBe(true)
    expect(Array.isArray(lp.leds?.grid)).toBe(true)
    expect(lp.leds.grid.length).toBe(64)
    expect(lp.leds.top.length).toBe(8)
    expect(lp.leds.right.length).toBe(8)
    expect(Array.isArray(lp.decks)).toBe(true)
    expect(typeof lp.armedDeck === "number" || lp.armedDeck === null).toBe(true)

    const newRoot = ((lp.root ?? 0) + 1) % 12
    const newScale = lp.scale === "major" ? "minor" : "major"
    const reply = await H.postJson<any>("/api/lp/action", {
      action: "set",
      root: newRoot,
      scale: newScale,
      padMode: "notes",
    })
    expect(reply.ok).toBe(true)
    expect(reply.root).toBe(newRoot)
    expect(reply.scale).toBe(newScale)
    expect(reply.padMode).toBe("notes")
    expect(reply.armedDeck).toBe(lp.armedDeck)
    await H.waitLp(
      "Launchpad settings applied",
      (s) => s.root === newRoot && s.scale === newScale && s.padMode === "notes",
    )

    if (H.isSim) {
      const bad = await H.http("POST", "/api/lp/action", { action: "bogus" })
      H.expectStatus(bad, 400, "Launchpad unknown action")
      expect(bad.body?.ok).toBe(false)
    }
  } finally {
    await H.restoreLpBaseline(baseline.lp).catch(() => {})
  }
})

test("sequencer temp scene notes, metadata, undo/redo and lane clear are live-safe", async () => {
  const scene0Before = await H.seqSceneSignature(0)
  const scenesBefore = await H.getSeqScenes()
  const scene0Name = scenesBefore.scenes.find((s: any) => s.index === 0)?.name
  const state = await H.getState()
  const decks = H.decksOfState(state)
  const deck = H.chooseSynthDeck(state, { preferPreset: false }) ?? decks[0]
  if (!deck) throw new Error("no deck available for sequencer lane")
  const chan = H.deckChannel(deck)
  const secondDeck = decks.find((d) => H.deckChannel(d) !== chan) ?? null
  const secondChan = secondDeck ? H.deckChannel(secondDeck) : null

  const temp = await H.createTempScene("API")
  let currentName = temp.name
  let duplicateName: string | null = null
  try {
    const scenes = await H.getSeqScenes()
    const added = scenes.scenes.find((s: any) => s.index === temp.index)
    expect(added?.name).toBe(temp.name)
    expect(scenes.scenes.length).toBe(scenesBefore.scenes.length + 1)

    // Note metadata (velocity + duration) round-trips through the scene view.
    let view = await H.postJson<any>("/api/seq/note", {
      phrase: temp.index,
      chan,
      step: 1,
      note: 64,
      velocity: 88,
      duration: 2,
    })
    expect(view.ok).toBe(true)
    expect(view.phrase).toBe(temp.index)
    let lane = view.decks.find((d: any) => d.chan === chan)
    let note = lane.notes.find((n: any) => n.step === 1 && n.note === 64)
    expect(note).toBeTruthy()
    expect(note.velocity).toBe(88)
    expect(Number(note.duration)).toBe(2)

    view = await H.postJson<any>("/api/seq/note", {
      phrase: temp.index,
      chan,
      step: 1,
      note: 64,
      remove: true,
    })
    expect(
      view.decks
        .find((d: any) => d.chan === chan)
        .notes.some((n: any) => n.step === 1 && n.note === 64),
    ).toBe(false)

    // Add again, undo removes it, redo restores it.
    view = await H.postJson<any>("/api/seq/note", {
      phrase: temp.index,
      chan,
      step: 1,
      note: 64,
      velocity: 88,
      duration: 2,
    })
    expect(view.decks.find((d: any) => d.chan === chan).notes.length).toBeGreaterThan(0)

    const undo = await H.postJson<any>("/api/seq/undo", { phrase: temp.index, chan })
    expect(undo.ok).toBe(true)
    expect(undo.changed).toBe(true)
    expect(undo.view.phrase).toBe(temp.index)
    expect(
      undo.view.decks
        .find((d: any) => d.chan === chan)
        .notes.some((n: any) => n.step === 1 && n.note === 64),
    ).toBe(false)

    const redo = await H.postJson<any>("/api/seq/redo", { phrase: temp.index, chan })
    expect(redo.ok).toBe(true)
    expect(redo.changed).toBe(true)
    expect(
      redo.view.decks
        .find((d: any) => d.chan === chan)
        .notes.some((n: any) => n.step === 1 && n.note === 64),
    ).toBe(true)

    // Atomic batch note edits: add two notes, then move/resize them in one
    // /api/seq/notes call that undoes as a single snapshot.
    view = await H.postJson<any>("/api/seq/notes", {
      phrase: temp.index,
      chan,
      notes: [
        { step: 4, note: 60, velocity: 90, duration: 4 },
        { step: 6, note: 67, velocity: 80, duration: 1 },
      ],
    })
    let batchLane = view.decks.find((d: any) => d.chan === chan)
    expect(batchLane.notes.some((n: any) => n.step === 4 && n.note === 60 && Number(n.duration) === 4)).toBe(true)
    expect(batchLane.notes.some((n: any) => n.step === 6 && n.note === 67)).toBe(true)

    view = await H.postJson<any>("/api/seq/notes", {
      phrase: temp.index,
      chan,
      notes: [
        { step: 4, note: 60, remove: true },
        { step: 6, note: 67, remove: true },
        { step: 5, note: 60, velocity: 90, duration: 2 },
        { step: 8, note: 67, velocity: 80, duration: 1 },
      ],
    })
    batchLane = view.decks.find((d: any) => d.chan === chan)
    expect(batchLane.notes.some((n: any) => n.step === 5 && n.note === 60 && Number(n.duration) === 2)).toBe(true)
    expect(batchLane.notes.some((n: any) => n.step === 8 && n.note === 67)).toBe(true)
    expect(batchLane.notes.some((n: any) => n.step === 4 || n.step === 6)).toBe(false)

    const undoBatch = await H.postJson<any>("/api/seq/undo", { phrase: temp.index, chan })
    expect(undoBatch.ok).toBe(true)
    expect(undoBatch.changed).toBe(true)
    const undoneLane = undoBatch.view.decks.find((d: any) => d.chan === chan)
    expect(undoneLane.notes.some((n: any) => n.step === 4 && n.note === 60 && Number(n.duration) === 4)).toBe(true)
    expect(undoneLane.notes.some((n: any) => n.step === 6 && n.note === 67)).toBe(true)
    expect(undoneLane.notes.some((n: any) => n.step === 5 || n.step === 8)).toBe(false)

    // Clear only the requested lane; a note on another deck's lane survives.
    if (secondChan !== null) {
      await H.postJson<any>("/api/seq/note", {
        phrase: temp.index,
        chan: secondChan,
        step: 3,
        note: 67,
        velocity: 70,
        duration: 1,
      })
    }
    const cleared = await H.postJson<any>("/api/seq/clear", { phrase: temp.index, chan })
    expect(cleared.decks.find((d: any) => d.chan === chan).notes).toEqual([])
    if (secondChan !== null) {
      const other = cleared.decks.find((d: any) => d.chan === secondChan)
      expect(other.notes.some((n: any) => n.step === 3 && n.note === 67)).toBe(true)
    }

    // Rename the temp scene.
    const renamedName = H.uniqueName("Renamed")
    const renamed = await H.postJson<any>("/api/seq/scene/rename", {
      index: temp.index,
      name: renamedName,
    })
    expect(renamed.scenes.find((s: any) => s.index === temp.index)?.name).toBe(renamedName)
    currentName = renamedName

    // Duplicate inserts the copy at the source index (libzynseq semantics).
    duplicateName = H.uniqueName("Dup")
    const dup = await H.postJson<any>("/api/seq/scene/duplicate", {
      index: temp.index,
      name: duplicateName,
    })
    expect(typeof dup.scene).toBe("number")
    const dupIndex = dup.scene
    expect(dup.scenes.find((s: any) => s.index === dupIndex)?.name).toBe(duplicateName)
    expect(dup.scenes.find((s: any) => s.index === temp.index + 1)?.name).toBe(renamedName)

    const afterRemoveDup = await H.postJson<any>("/api/seq/scene/remove", { index: dupIndex })
    expect(afterRemoveDup.scenes.find((s: any) => s.index === temp.index)?.name).toBe(renamedName)
    expect(afterRemoveDup.scenes.length).toBe(scenesBefore.scenes.length + 1)
    duplicateName = null
  } finally {
    if (duplicateName !== null) await H.removeTempSceneByName(duplicateName).catch(() => {})
    await H.removeTempSceneByName(currentName).catch(() => {})
  }

  const scenesAfter = await H.getSeqScenes()
  expect(scenesAfter.scenes.some((s: any) => s.name === currentName)).toBe(false)
  expect(scenesAfter.scenes.length).toBe(scenesBefore.scenes.length)
  expect(scenesAfter.scenes.find((s: any) => s.index === 0)?.name).toBe(scene0Name)
  expect(await H.seqSceneSignature(0)).toEqual(scene0Before)
})

// ---------------------------------------------------------------------------
// Simulator-only destructive round-trips

test.if(H.destructiveAllowed)(
  "destructive: deck add/rename/set_engine/remove round-trip with monotonic ts",
  async () => {
    const engines = await H.loadEngines()
    const synths = engines.filter((e) => /synth/i.test(e.type ?? ""))
    if (synths.length === 0) throw new Error("no synth engines in catalog")
    const first = synths[0]
    const second = synths.find((e) => e.code !== first.code) ?? first
    const before = await H.getState()
    const beforeIds = new Set(H.decksOfState(before).map((d) => d.id))
    let newId: number | null = null
    try {
      const added = await H.postJson<any>("/api/cmd", { cmd: "add_chain", engine: first.code })
      expect(added.sent).toBe(true)
      expect(added.zynthian?.ts).toBeGreaterThan(before.zynthian.ts)
      const created = H.decksOfState({ zynthian: added.zynthian }).find((d) => !beforeIds.has(d.id))
      expect(created).toBeTruthy()
      newId = created.id
      expect(H.synthOfDeck(created)?.name).toBe(first.name)
      expect(Number.isInteger(created.midi_chan)).toBe(true)

      const title = H.uniqueName("TempDeck")
      const renamed = await H.postJson<any>("/api/cmd", {
        cmd: "rename",
        chain_id: newId,
        title,
      })
      expect(H.findDeck({ zynthian: renamed.zynthian }, newId)?.title).toBe(title)

      const changed = await H.postJson<any>("/api/cmd", {
        cmd: "set_engine",
        chain_id: newId,
        engine: second.code,
      })
      expect(H.synthOfDeck(H.findDeck({ zynthian: changed.zynthian }, newId))?.name).toBe(second.name)

      const removed = await H.postJson<any>("/api/cmd", { cmd: "remove_chain", chain_id: newId })
      expect(H.decksOfState({ zynthian: removed.zynthian }).some((d) => d.id === newId)).toBe(false)
      newId = null
    } finally {
      if (newId !== null) {
        await H.http("POST", "/api/cmd", { cmd: "remove_chain", chain_id: newId }).catch(() => {})
      }
    }
  },
)

test.if(H.destructiveAllowed)(
  "destructive: snapshots/ZS3 and setlist add/move/remove round-trip",
  async () => {
    const snapshotName = `simtest-${Date.now().toString(36)}.zss`
    const beforeSetlist = await H.getJson<any>("/api/setlist")
    const addedIds: string[] = []
    try {
      const saved = await H.postJson<any>("/api/snapshots/save", {
        name: snapshotName,
        overwrite: false,
      })
      expect(saved.ok).toBe(true)
      expect(saved.saved).toBe(snapshotName)
      expect(saved.snapshots).toContain(snapshotName)
      expect(saved.current).toBe(snapshotName)

      const conflict = await H.http("POST", "/api/snapshots/save", { name: snapshotName })
      H.expectStatus(conflict, 400, "snapshot overwrite conflict")
      expect(conflict.body?.ok).toBe(false)

      const overwritten = await H.postJson<any>("/api/snapshots/save", {
        name: snapshotName,
        overwrite: true,
      })
      expect(overwritten.saved).toBe(snapshotName)

      const zs3 = await H.postJson<any>("/api/zs3/save", { title: "Verse" })
      expect(typeof zs3.saved_zs3).toBe("string")
      expect(zs3.title).toBe("Verse")
      expect(zs3.zs3.some((z: any) => z.id === zs3.saved_zs3)).toBe(true)

      const loadedZs3 = await H.postJson<any>("/api/zs3/load", { id: zs3.saved_zs3 })
      expect(loadedZs3.loaded_zs3).toBe(zs3.saved_zs3)

      const loaded = await H.postJson<any>("/api/snapshots/load", { name: snapshotName })
      expect(loaded.loaded).toBe(snapshotName)
      expect(loaded.current).toBe(snapshotName)

      const addedSnap = await H.postJson<any>("/api/setlist/add", {
        kind: "snapshot",
        snapshot: snapshotName,
      })
      const item1 = addedSnap.item
      addedIds.push(item1.id)
      expect(item1.kind).toBe("snapshot")
      expect(item1.snapshot).toBe(snapshotName)

      const addedZs3 = await H.postJson<any>("/api/setlist/add", {
        kind: "zs3",
        zs3Id: zs3.saved_zs3,
      })
      const item2 = addedZs3.item
      addedIds.push(item2.id)
      expect(item2.kind).toBe("zs3")
      expect(item2.snapshot).toBe(snapshotName)

      const moved = await H.postJson<any>("/api/setlist/move", {
        id: item2.id,
        delta: -1,
      })
      const ids = moved.items.map((i: any) => i.id)
      expect(ids.indexOf(item2.id)).toBeLessThan(ids.indexOf(item1.id))

      const badMove = await H.http("POST", "/api/setlist/move", { id: item1.id, delta: 2 })
      H.expectStatus(badMove, 400, "setlist invalid move delta")

      const removed2 = await H.postJson<any>("/api/setlist/remove", { id: item2.id })
      expect(removed2.items.some((i: any) => i.id === item2.id)).toBe(false)
      addedIds.splice(addedIds.indexOf(item2.id), 1)
      const removed1 = await H.postJson<any>("/api/setlist/remove", { id: item1.id })
      expect(removed1.items.some((i: any) => i.id === item1.id)).toBe(false)
      addedIds.splice(addedIds.indexOf(item1.id), 1)
      expect(removed1.items.length).toBe(beforeSetlist.items.length)
    } finally {
      for (const id of addedIds.reverse()) {
        await H.http("POST", "/api/setlist/remove", { id }).catch(() => {})
      }
    }
  },
)

test.if(H.destructiveAllowed)(
  "destructive: routes, favorites, backup/restore and recovery round-trip",
  async () => {
    const routesBefore = await H.getJson<any>("/api/routes")
    const usedDevs = new Set(((routesBefore.routes ?? []) as any[]).map((r) => r.dev))
    let dev = 0
    while (usedDevs.has(dev) && dev < 255) dev += 1
    const fav = {
      engine: "ZynAddSubFX",
      bank: "Bank A",
      preset: H.uniqueName("FavPreset"),
    }
    try {
      const set = await H.postJson<any>("/api/routes", {
        dev,
        zones: [
          { lo: 0, hi: 63, chan: 0 },
          { lo: 64, hi: 127, chan: 1 },
        ],
      })
      expect(Array.isArray(set.routes)).toBe(true)
      expect(set.routes.filter((r: any) => r.dev === dev).length).toBe(2)

      const badRange = await H.http("POST", "/api/routes", {
        dev,
        zones: [{ lo: 64, hi: 63, chan: 0 }],
      })
      H.expectStatus(badRange, 400, "route invalid lo>hi")
      const dupZone = await H.http("POST", "/api/routes", {
        dev,
        zones: [
          { lo: 0, hi: 63, chan: 0 },
          { lo: 0, hi: 63, chan: 0 },
        ],
      })
      H.expectStatus(dupZone, 400, "route duplicate zone")
      const badDev = await H.http("POST", "/api/routes", { dev: 256, chan: 0 })
      H.expectStatus(badDev, 400, "route invalid dev")

      const legacy = await H.postJson<any>("/api/routes", {
        dev,
        lo: 0,
        hi: 127,
        chan: 2,
      })
      expect(legacy.routes.filter((r: any) => r.dev === dev).length).toBe(1)
      const cleared = await H.postJson<any>("/api/routes", { dev, clear: true })
      expect(cleared.routes.filter((r: any) => r.dev === dev).length).toBe(0)

      const toggled = await H.postJson<any>("/api/favorites/toggle", fav)
      expect(toggled.favorite).toBe(true)
      expect(toggled.favorites.some((e: any) => e.preset === fav.preset)).toBe(true)
      const untoggled = await H.postJson<any>("/api/favorites/toggle", fav)
      expect(untoggled.favorite).toBe(false)
      expect(untoggled.favorites.some((e: any) => e.preset === fav.preset)).toBe(false)
      const recent = await H.postJson<any>("/api/favorites/recent", fav)
      expect(recent.recents[0]?.preset).toBe(fav.preset)
      const badFav = await H.http("POST", "/api/favorites/toggle", { engine: "x", bank: "y" })
      H.expectStatus(badFav, 400, "favorite missing preset")

      const backupRes = await H.http("GET", "/api/backup")
      expect(backupRes.status).toBe(200)
      expect(backupRes.body?.format).toBe("zynthian-webui-backup")
      expect(backupRes.body?.version).toBe(1)
      expect(typeof backupRes.body?.createdAt).toBe("number")
      const files = backupRes.body?.files ?? {}
      const keys = Object.keys(files)
      expect(keys.length).toBeGreaterThan(0)
      for (const key of keys) expect(ALLOWED_BACKUP_FILES).toContain(key)
      expect(backupRes.headers.get("content-disposition") ?? "").toContain(
        "zynthian-webui-backup.json",
      )

      const noConfirm = await H.http("POST", "/api/restore", {
        confirm: false,
        backup: backupRes.body,
      })
      H.expectStatus(noConfirm, 400, "restore without confirm")
      const badFormat = await H.http("POST", "/api/restore", {
        confirm: true,
        backup: { ...backupRes.body, format: "bad" },
      })
      H.expectStatus(badFormat, 400, "restore bad format")
      const unknownKey = await H.http("POST", "/api/restore", {
        confirm: true,
        backup: {
          format: "zynthian-webui-backup",
          version: 1,
          createdAt: 1,
          files: { ...files, "evil.txt": {} },
        },
      })
      H.expectStatus(unknownKey, 400, "restore unknown file key")

      const restored = await H.postJson<any>("/api/restore", {
        confirm: true,
        backup: backupRes.body,
      })
      expect(restored.ok).toBe(true)
      expect(Array.isArray(restored.restored)).toBe(true)
      expect([...restored.restored].sort()).toEqual([...keys].sort())
      for (const name of restored.restored as string[]) {
        if (LIVE_BACKUP_FILES.includes(name)) {
          expect(restored.restart_required).not.toContain(name)
        } else {
          expect(restored.restart_required).toContain(name)
        }
      }

      const recovery = await H.getJson<any>("/api/decks/recovery")
      expect(recovery.ok).toBe(true)
      expect(typeof recovery.exists).toBe("boolean")
      expect(typeof recovery.path).toBe("string")
      expect(typeof recovery.size).toBe("number")
      expect(typeof recovery.decks).toBe("number")
      const savedRecovery = await H.postJson<any>("/api/decks/recovery/save", {})
      expect(savedRecovery.saved).toBe(true)
      expect(savedRecovery.exists).toBe(true)
      expect(savedRecovery.size).toBeGreaterThan(0)
      const badRestore = await H.http("POST", "/api/decks/recovery/restore", {})
      H.expectStatus(badRestore, 400, "recovery restore without confirm")
      const restoredRecovery = await H.postJson<any>("/api/decks/recovery/restore", {
        confirm: true,
      })
      expect(restoredRecovery.ok).toBe(true)
      expect(restoredRecovery.loaded).toBe(true)
    } finally {
      await H.http("POST", "/api/routes", { dev, clear: true }).catch(() => {})
      const currentFavorites = await H.getJson<any>("/api/favorites").catch(() => null)
      if (currentFavorites?.favorites?.some((e: any) => e.preset === fav.preset)) {
        await H.http("POST", "/api/favorites/toggle", fav).catch(() => {})
      }
    }
  },
)

test.if(H.destructiveAllowed)(
  "destructive: sequencer tempo, timing, record and arrangement round-trip",
  async () => {
    const stateBefore = await H.getSeqState(0)
    const timingBefore = await H.getJson<any>("/api/seq/timing")
    const arrangementBefore = await H.getJson<any>("/api/seq/arrangement")
    try {
      const tempo = await H.postJson<any>("/api/seq/tempo", { bpm: 123.45 })
      expect(Math.abs(Number(tempo.tempo) - 123.45)).toBeLessThan(0.01)
      await H.waitSeq(
        "tempo applied",
        (s) => Math.abs(Number(s.tempo) - 123.45) < 0.01,
        0,
      )
      H.expectStatus(await H.http("POST", "/api/seq/tempo", { bpm: 5 }), 400, "tempo out of range")

      const timing = await H.postJson<any>("/api/seq/timing", {
        metronomeMode: 2,
        metronomeVolume: 0.5,
        swingAmount: 0.25,
        swingDiv: 2,
        quantize: 4,
      })
      expect(timing.metronomeMode).toBe(2)
      expect(timing.metronomeVolume).toBe(0.5)
      expect(timing.swingAmount).toBe(0.25)
      expect(timing.swingDiv).toBe(2)
      expect(timing.quantize).toBe(4)
      H.expectStatus(
        await H.http("POST", "/api/seq/timing", { metronomeMode: 6 }),
        400,
        "timing mode out of range",
      )
      H.expectStatus(
        await H.http("POST", "/api/seq/timing", { swingDiv: 99 }),
        400,
        "timing swingDiv out of range",
      )

      const recStart = await H.postJson<any>("/api/seq/record", {
        action: "start",
        phrase: 0,
        countIn: 0,
        quantize: 1,
        replace: false,
      })
      expect(recStart.ok).toBe(true)
      expect(recStart.recording).toBe(true)
      expect(Array.isArray(recStart.notes)).toBe(true)
      const recStatus = await H.getJson<any>("/api/seq/record")
      expect(recStatus.recording).toBe(true)
      expect(Array.isArray(recStatus.notes)).toBe(true)
      const recStop = await H.postJson<any>("/api/seq/record", { action: "stop" })
      expect(recStop.ok).toBe(true)
      expect(recStop.recording).toBe(false)
      expect(Array.isArray(recStop.notes)).toBe(true)
      expect(Array.isArray(recStop.channels)).toBe(true)
      expect(recStop.view).toBeTruthy()
      const stopped = await H.postJson<any>("/api/seq/scene/stop", {})
      expect(stopped.ok).toBe(true)
      expect(stopped.view?.playing).toBe(false)
      const cancelled = await H.postJson<any>("/api/seq/record", { action: "cancel" })
      expect(cancelled.ok).toBe(true)
      expect(cancelled.recording).toBe(false)
      H.expectStatus(
        await H.http("POST", "/api/seq/record", { action: "bogus" }),
        400,
        "record unknown action",
      )

      const arr = await H.postJson<any>("/api/seq/arrangement", {
        items: [{ phrase: 0, repeats: 1 }],
        loop: false,
      })
      expect(arr.ok).toBe(true)
      expect(arr.items.length).toBe(1)
      expect(arr.playing).toBe(false)
      H.expectStatus(
        await H.http("POST", "/api/seq/arrangement", {
          items: [{ phrase: 999, repeats: 1 }],
        }),
        400,
        "arrangement phrase out of range",
      )
      const arrPlay = await H.postJson<any>("/api/seq/arrangement/play", {})
      expect(arrPlay.playing).toBe(true)
      expect(arrPlay.currentIndex).toBe(0)
      expect(arrPlay.currentRepeat).toBe(1)
      const arrStop = await H.postJson<any>("/api/seq/arrangement/stop", {})
      expect(arrStop.playing).toBe(false)
      expect(arrStop.currentIndex).toBe(null)
    } finally {
      await H.http("POST", "/api/seq/tempo", { bpm: stateBefore.tempo }).catch(() => {})
      await H.http("POST", "/api/seq/timing", {
        metronomeMode: timingBefore.metronomeMode,
        metronomeVolume: timingBefore.metronomeVolume,
        swingAmount: timingBefore.swingAmount,
        swingDiv: timingBefore.swingDiv,
        quantize: timingBefore.quantize,
      }).catch(() => {})
      await H.http("POST", "/api/seq/scene/stop", {}).catch(() => {})
      await H.http("POST", "/api/seq/arrangement", {
        items: arrangementBefore.items ?? [],
        loop: arrangementBefore.loop === true,
      }).catch(() => {})
    }
  },
)

test.if(H.destructiveAllowed)(
  "destructive: MPK CC actions map knobs and reject unmapped CCs",
  async () => {
    const global = await H.captureGlobalBaseline()
    const deckBaseline = await H.captureDeckBaseline()
    const state = await H.getState()
    const deck = H.findDeck(state, deckBaseline.id)
    const synth = H.synthOfDeck(deck)
    if (!deck || !synth) throw new Error("no focused synth deck available")
    try {
      await H.postJson("/api/mpk/action", {
        action: "set",
        knobActions: [
          "presets",
          "focusDeck",
          "rack1",
          "rack2",
          "rack3",
          "rack4",
          "level",
          "balance",
        ],
      })

      const unmapped = await H.http("POST", "/api/mpk/action", {
        action: "cc",
        cc: 70,
        value: 64,
      })
      H.expectStatus(unmapped, 400, "MPK unmapped CC")

      // Knob 6 (CC 54) defaults to level on the focused deck.
      const levelReply = await H.postJson<any>("/api/mpk/action", {
        action: "cc",
        cc: 54,
        value: 64,
      })
      expect(levelReply.knobValues[6]).toBe(64)
      expect(levelReply.lastAction ?? "").toContain("level")
      await H.waitState("MPK level CC applied", (s) =>
        H.numClose(H.findDeck(s, deckBaseline.id)?.mixer?.level, 64 / 127),
      )

      // Knob 2 (CC 50) defaults to rack1 -> first focused synth controller.
      const rackReply = await H.postJson<any>("/api/mpk/action", {
        action: "cc",
        cc: 50,
        value: 127,
      })
      expect(rackReply.knobValues[2]).toBe(127)
      const firstController = synth.controllers?.[0]
      if (firstController) {
        await H.waitState("MPK rack CC applied", (s) => {
          const cur = H.findController(H.findDeck(s, deckBaseline.id), firstController.symbol, synth.id)
          return cur !== null && H.numClose(cur.ctrl.value, Number(firstController.max))
        })
      }

      // Relative presets knob: first CC is the baseline, +4 CC units is one step.
      const basePreset = H.synthOfDeck(H.findDeck(await H.getState(), deckBaseline.id))?.preset
      await H.postJson("/api/mpk/action", { action: "cc", cc: 48, value: 64 })
      const stepped = await H.postJson<any>("/api/mpk/action", {
        action: "cc",
        cc: 48,
        value: 68,
      })
      expect(stepped.lastAction ?? "").toContain("preset")
      const presetAfter = H.synthOfDeck(H.findDeck(await H.getState(), deckBaseline.id))?.preset
      if ((deckBaseline.presetLocation?.presetCount ?? 0) > 1) {
        expect(presetAfter).not.toBe(basePreset)
      }
    } finally {
      await H.restoreDeckBaseline(deckBaseline).catch(() => {})
      await H.restoreGlobalBaseline(global).catch(() => {})
    }
  },
)
