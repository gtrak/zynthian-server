// State freshness: stale snapshot/revision guards, optimistic knob/mixer
// values held over pre-mutation polls, and focus following the box's active
// chain.  Every transition here is the pure reducer (`update`).

import { describe, expect, test } from "bun:test"
import { DEFAULT_PROPS, EMPTY_MODEL, type AppModel, type ZynthianState } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { update } from "../core/update.js"
import { withControllerValue, withDeckMixer } from "../core/decks.js"
import { baseModel } from "./fixtures.js"

const step = (m: AppModel, msg: AppMessage) => update(m, msg)

type StatePatch = Partial<Pick<ZynthianState, "ts" | "activeChainId" | "chains">>

/** `StatePolled` whose snapshot is the model's state plus `patch`. */
const polled = (m: AppModel, patch: StatePatch = {}) =>
  step(
    m,
    AppMessage.StatePolled({
      state: {
        midiSlot: "ZynMidiRouter:dev3_in",
        audioListeners: 0,
        devices: m.bridgeDevices,
        ports: [],
        zynthian: { ...m.z, ...patch },
      },
    }),
  )

/** `StatePolled` carrying a server-side snapshot distinct from the optimistic model. */
const serverPoll = (m: AppModel, server: ZynthianState, patch: StatePatch = {}) =>
  step(
    m,
    AppMessage.StatePolled({
      state: {
        midiSlot: "ZynMidiRouter:dev3_in",
        audioListeners: 0,
        devices: m.bridgeDevices,
        ports: [],
        zynthian: { ...server, ...patch },
      },
    }),
  )

const at = (m: AppModel, ts: number, activeChainId: number | null = m.z.activeChainId): AppModel => ({
  ...m,
  z: { ...m.z, ts, activeChainId },
})

const ctrlValue = (m: AppModel, procId: number, symbol: string): number | undefined =>
  m.z.chains
    .flatMap((c) => c.processors)
    .find((p) => p.id === procId)
    ?.controllers.find((c) => c.symbol === symbol)?.value

const mixerOf = (m: AppModel, chainId: number) => m.z.chains.find((c) => c.id === chainId)?.mixer

describe("stale snapshot rejection", () => {
  test("a poll older than the applied snapshot is ignored entirely", () => {
    const fresh = at(baseModel(), 100)
    const olderChains = fresh.z.chains.filter((c) => c.id !== 4)
    const [after, cmds] = polled(fresh, { ts: 99, chains: olderChains })
    expect(after).toBe(fresh) // model identity preserved: no focus/z/devices update
    expect(cmds).toEqual([])
  })

  test("a stale poll cannot undo a newer preset/command state", () => {
    const m = at(baseModel(), 100)
    const presetState: ZynthianState = {
      ...m.z,
      ts: 105,
      chains: m.z.chains.map((c) =>
        c.id === 2
          ? { ...c, processors: c.processors.map((p) => (p.id === 102 ? { ...p, preset: "Bells" } : p)) }
          : c,
      ),
    }
    const [chosen] = step(m, AppMessage.SoundPresetChosen({ state: presetState }))
    expect(chosen.z.ts).toBe(105)
    // An out-of-order poll carrying the pre-preset snapshot is dropped.
    const [stale] = polled(chosen, { ts: 100, chains: m.z.chains })
    expect(stale).toBe(chosen)
    expect(
      stale.z.chains.find((c) => c.id === 2)?.processors.find((p) => p.id === 102)?.preset,
    ).toBe("Bells")
  })

  test("equal and zero timestamps are accepted", () => {
    const m = at(baseModel(), 100)
    const renamed = m.z.chains.map((c) => (c.id === 2 ? { ...c, title: "Renamed" } : c))
    const [sameTs] = polled(m, { ts: 100, chains: renamed })
    expect(sameTs.z.chains.find((c) => c.id === 2)?.title).toBe("Renamed")
    // `ts === 0` means "unknown" (legacy payloads, fixtures): always applied.
    const [legacy] = polled(m, { ts: 0, chains: renamed })
    expect(legacy.z.ts).toBe(0)
    expect(legacy.z.chains.find((c) => c.id === 2)?.title).toBe("Renamed")
  })
})

describe("optimistic knob hold", () => {
  const dragged = (m: AppModel): AppModel => {
    const [down] = step(m, AppMessage.KnobPointerDown({ procId: 102, symbol: "volume", pointerId: 1, y: 100 }))
    const [moved] = step(down, AppMessage.KnobPointerMove({ pointerId: 1, y: 60, shift: false }))
    return moved
  }

  test("a knob move records the pending value and survives a same-ts poll", () => {
    const m = baseModel() // ts 0
    const moved = dragged(m)
    const local = ctrlValue(moved, 102, "volume")
    expect(local).toBeCloseTo(96 + (40 / 220) * 127, 2)
    expect(moved.pendingParam).toEqual({
      chainId: 2,
      procId: 102,
      symbol: "volume",
      value: local,
      baseTs: 0,
      mismatchPolls: 0,
    })
    // The poll still carries the pre-mutation value 96 with the same ts: the
    // knob must keep showing what the user set.
    const [held] = serverPoll(moved, m.z, { ts: 0 })
    expect(ctrlValue(held, 102, "volume")).toBeCloseTo(local ?? 0, 6)
    expect(held.pendingParam).not.toBeNull()
  })

  test("click and double-click also record pending values", () => {
    const m = baseModel()
    const [toggled] = step(m, AppMessage.KnobClicked({ procId: 102, symbol: "bypass" }))
    expect(toggled.pendingParam).toMatchObject({ procId: 102, symbol: "bypass", value: 1 })
    const [reset] = step(m, AppMessage.KnobDoubleClicked({ procId: 102, symbol: "attack" }))
    expect(reset.pendingParam).toMatchObject({ procId: 102, symbol: "attack", value: 0 })
  })

  test("a newer matching poll clears the override", () => {
    const m = baseModel()
    const moved = dragged(m)
    const local = ctrlValue(moved, 102, "volume") ?? 0
    // A newer server snapshot that reports the value we sent.
    const confirmed = withControllerValue({ ...m, z: { ...m.z, ts: 10 } }, 102, "volume", local)
    const [reconciled] = serverPoll(moved, confirmed.z)
    expect(reconciled.pendingParam).toBeNull()
    expect(ctrlValue(reconciled, 102, "volume")).toBeCloseTo(local, 6)
  })

  test("two newer mismatching polls accept the server value", () => {
    const m = baseModel()
    const moved = dragged(m)
    const local = ctrlValue(moved, 102, "volume") ?? 0
    // First newer snapshot still reports 96: hold once while the write lands.
    const [first] = serverPoll(moved, m.z, { ts: 5 })
    expect(ctrlValue(first, 102, "volume")).toBeCloseTo(local, 6)
    expect(first.pendingParam?.mismatchPolls).toBe(1)
    // Second newer mismatch: fall back to the server value.
    const [second] = serverPoll(first, m.z, { ts: 6 })
    expect(ctrlValue(second, 102, "volume")).toBe(96)
    expect(second.pendingParam).toBeNull()
  })

  test("the override clears when its controller or deck disappears", () => {
    const m = baseModel()
    const moved = dragged(m)
    const [deckGone] = serverPoll(moved, m.z, {
      ts: 5,
      chains: m.z.chains.filter((c) => c.id !== 2),
    })
    expect(deckGone.pendingParam).toBeNull()
    const [controllerGone] = serverPoll(moved, m.z, {
      ts: 5,
      chains: m.z.chains.map((c) =>
        c.id === 2
          ? {
              ...c,
              processors: c.processors.map((p) =>
                p.id === 102
                  ? { ...p, controllers: p.controllers.filter((x) => x.symbol !== "volume") }
                  : p,
              ),
            }
          : c,
      ),
    })
    expect(controllerGone.pendingParam).toBeNull()
  })
})

describe("optimistic mixer hold", () => {
  test("mixer edits merge per deck and survive a same-ts poll", () => {
    const m = baseModel()
    const [lvl] = step(m, AppMessage.UpdatedMixerLevel({ chainId: 2, level: 0.35 }))
    expect(lvl.pendingMixer).toEqual({
      chainId: 2,
      level: 0.35,
      balance: null,
      mute: null,
      solo: null,
      baseTs: 0,
      mismatchPolls: 0,
    })
    const [both] = step(lvl, AppMessage.UpdatedMixerBalance({ chainId: 2, balance: -0.5 }))
    expect(both.pendingMixer).toMatchObject({ chainId: 2, level: 0.35, balance: -0.5 })
    // Same-ts poll still reporting the server's 0.8 / 0: keep the local faders.
    const [held] = serverPoll(both, m.z, { ts: 0 })
    expect(mixerOf(held, 2)?.level).toBeCloseTo(0.35, 6)
    expect(mixerOf(held, 2)?.balance).toBeCloseTo(-0.5, 6)
    expect(held.pendingMixer).not.toBeNull()
  })

  test("mute, solo and reset also record pending mixer fields", () => {
    const m = baseModel()
    expect(step(m, AppMessage.ClickedMixerMute({ chainId: 2 }))[0].pendingMixer).toMatchObject({ mute: true })
    expect(step(m, AppMessage.ClickedMixerSolo({ chainId: 2 }))[0].pendingMixer).toMatchObject({ solo: true })
    expect(step(m, AppMessage.ResetMixerLevel({ chainId: 2 }))[0].pendingMixer).toMatchObject({ level: 0.8 })
    expect(step(m, AppMessage.ResetMixerBalance({ chainId: 2 }))[0].pendingMixer).toMatchObject({ balance: 0 })
    // Unknown decks never create an override.
    expect(step(m, AppMessage.UpdatedMixerLevel({ chainId: 999, level: 0.4 }))[0].pendingMixer).toBeNull()
  })

  test("matching clears, two newer mismatches accept the server", () => {
    const m = baseModel()
    const [lvl] = step(m, AppMessage.UpdatedMixerLevel({ chainId: 2, level: 0.35 }))
    // A newer server snapshot that reports the level we sent.
    const confirmed = withDeckMixer({ ...m, z: { ...m.z, ts: 4 } }, 2, { level: 0.35 })
    const [reconciled] = serverPoll(lvl, confirmed.z)
    expect(reconciled.pendingMixer).toBeNull()
    expect(mixerOf(reconciled, 2)?.level).toBeCloseTo(0.35, 6)

    const [first] = serverPoll(lvl, m.z, { ts: 5 })
    expect(mixerOf(first, 2)?.level).toBeCloseTo(0.35, 6)
    expect(first.pendingMixer?.mismatchPolls).toBe(1)
    const [second] = serverPoll(first, m.z, { ts: 6 })
    expect(mixerOf(second, 2)?.level).toBe(0.8)
    expect(second.pendingMixer).toBeNull()
  })

  test("the mixer override clears when its deck disappears", () => {
    const m = baseModel()
    const [lvl] = step(m, AppMessage.UpdatedMixerLevel({ chainId: 2, level: 0.4 }))
    const [deckGone] = serverPoll(lvl, m.z, { ts: 5, chains: m.z.chains.filter((c) => c.id !== 2) })
    expect(deckGone.pendingMixer).toBeNull()
  })
})

describe("focus follows the box's active chain", () => {
  test("fresh boot focuses the backend active chain, else the first deck", () => {
    const m = baseModel()
    const boot = EMPTY_MODEL(DEFAULT_PROPS)
    const [booted] = step(
      boot,
      AppMessage.StatePolled({
        state: {
          midiSlot: null,
          audioListeners: 0,
          devices: [],
          ports: [],
          zynthian: { ...m.z, ts: 1, activeChainId: 4 },
        },
      }),
    )
    expect(booted.focusDeckId).toBe(4)

    // No active chain reported: the persisted/first deck focus stands.
    expect(polled(m, { ts: 1, activeChainId: null })[0].focusDeckId).toBe(2)
    // Main (chain 0) and unknown chain ids are not deck focus targets.
    expect(polled(m, { ts: 1, activeChainId: 0 })[0].focusDeckId).toBe(2)
    expect(polled(m, { ts: 1, activeChainId: 99 })[0].focusDeckId).toBe(2)
  })

  test("an external active-chain change moves focus; a local focus survives an unchanged chain", () => {
    const base = at(baseModel(), 10, 2)
    // The MPK focus knob (or another client) moved the box's active chain.
    const [followed] = polled(base, { ts: 11, activeChainId: 4 })
    expect(followed.focusDeckId).toBe(4)

    // A local deck click sets focus immediately; the next poll still reports
    // the previous active chain (the ControlFocus reply is in flight).
    const [clicked] = step(followed, AppMessage.ClickedDeckCard({ deckId: 2 }))
    expect(clicked.focusDeckId).toBe(2)
    const [kept] = polled(at(clicked, 12, 4), { ts: 13, activeChainId: 4 })
    expect(kept.focusDeckId).toBe(2)

    // The box then echoes the new active chain: focus matches, nothing resets.
    const [echoed] = polled(at(clicked, 12, 4), { ts: 13, activeChainId: 2 })
    expect(echoed.focusDeckId).toBe(2)
  })

  test("selected processor and sound reset only on an actual focus change", () => {
    const m = baseModel()
    const selected: AppModel = {
      ...at(m, 10, 2),
      selectedProcId: 202,
      sound: {
        ...m.sound,
        tab: "params",
        presets: {
          _tag: "Ready",
          deckId: 2,
          synthName: "ZynAddSubFX",
          banks: [{ index: 0, name: "Bank A" }],
          presets: [{ index: 0, name: "Brass" }],
          bank: 0,
          query: "bra",
        },
      },
    }
    // Same active chain: focus does not change, so selection and sound survive.
    const [same] = polled(selected, { ts: 11, activeChainId: 2 })
    expect(same.focusDeckId).toBe(2)
    expect(same.selectedProcId).toBe(202)
    expect(same.sound.presets._tag).toBe("Ready")
    expect(same.sound.tab).toBe("params")
    // External focus change resets both.
    const [moved] = polled(selected, { ts: 11, activeChainId: 3 })
    expect(moved.focusDeckId).toBe(3)
    expect(moved.selectedProcId).toBeNull()
    expect(moved.sound.presets._tag).toBe("Idle")
  })
})
