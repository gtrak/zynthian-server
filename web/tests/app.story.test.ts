// Effect UI Story tests: drive the mounted-effect update loop without a
// runtime, DOM or Layers. Commands stay as data until resolved by hand.

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { AppNoDeps } from "../app.js"
import { DEFAULT_PROPS } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { CoreCommand, CoreQueuedCommand, CoreSilentCommand } from "../services/commands.js"
import {
  bootstrappedMsg,
  seqArrangementViewFixture,
  seqRecordStatusFixture,
  seqStateFixture,
} from "./fixtures.js"

const resolveSilent = (story: Story.Story<any, any, any, any>, times = 1) => {
  for (let i = 0; i < times; i++) story.resolve(CoreSilentCommand, Component.noop)
  return story
}

describe("App Story (Elm update loop)", () => {
  test("init -> Bootstrap -> monitor toggle -> service events", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* Story.make(AppNoDeps, DEFAULT_PROPS)
          expect(s.model.z.chains).toEqual([])
          expect(s.pending.length).toBe(2)
          // Resolve the Bootstrap command with a full snapshot.
          s.resolve(CoreCommand, bootstrappedMsg())
          // Bootstrapped issues a follow-focus sync; init issued one too.
          expect(s.pending.every((p) => p.command.name === "zynthian/CoreSilentCommand")).toBe(true)
          expect(s.model.z.chains.length).toBe(4)
          expect(s.model.focusDeckId).toBe(2)
          expect(s.model.seq.loaded).toBe(true)
          resolveSilent(s, 2)
          s.expectNone()

          // Monitor toggle: start request, no fake "off".
          s.send(AppMessage.ClickedMonitorToggle())
          expect(s.model.monitorState._tag).toBe("Starting")
          expect(s.pending.length).toBe(1)
          s.resolve(CoreSilentCommand, Component.noop)
          s.send(AppMessage.MonitorStateChanged({
            state: { _tag: "On", stats: { bufferMs: 20, targetMs: 20, underruns: 0, dropped: 0, peak: 0 }, baseLatencyMs: 10, deviceLatencyMs: 30 },
          }))
          expect(s.model.monitorState._tag).toBe("On")
          // Stop request leaves the model On until the service's Off event.
          s.send(AppMessage.ClickedMonitorToggle())
          expect(s.model.monitorState._tag).toBe("On")
          s.resolve(CoreSilentCommand, Component.noop)
          s.send(AppMessage.MonitorStateChanged({ state: { _tag: "Off" } }))
          expect(s.model.monitorState._tag).toBe("Off")
          s.expectNone()
        }),
      ),
    )
  })

  test("compact deep-link to Sound loads presets, selects and navigates", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const props = {
            ...DEFAULT_PROPS,
            viewport: { width: 390, height: 844 },
            hash: "#/sound/presets",
          }
          const s = yield* Story.make(AppNoDeps, props)
          s.resolve(CoreCommand, bootstrappedMsg())
          // Bootstrapped ensures the compact Sound pane loads its presets.
          const pendingNames = s.pending.map((p) => p.command.name)
          expect(pendingNames).toContain("zynthian/CoreCommand")
          // Resolve the silent ControlFollow commands (init + bootstrapped).
          resolveSilent(s, 2)
          const load = s.pending.find((p) => p.command.name === "zynthian/CoreCommand")
          expect(load).toBeDefined()
          expect(s.model.sound.presets).toMatchObject({ _tag: "Loading", deckId: 2, synthName: "ZynAddSubFX" })
          s.resolve(CoreCommand, AppMessage.SoundPresetsLoaded({
            deckId: 2,
            synthName: "ZynAddSubFX",
            banks: [{ index: 0, name: "Bank A" }],
            presets: [{ index: 0, name: "Brass" }],
            bank: 0,
          }))
          expect(s.model.sound.presets).toMatchObject({ _tag: "Ready", presets: [{ index: 0, name: "Brass" }] })
          // The compact Sound pane also requests favorites once.
          expect(s.pending.length).toBe(1)
          s.resolve(CoreCommand, AppMessage.FavoritesLoaded({ favorites: [], recents: [] }))
          expect(s.model.favorites.loaded).toBe(true)
          s.expectNone()

          // Switch subtab: replace history + state tab.
          s.send(AppMessage.ClickedSoundSubTab({ tab: "params" }))
          expect(s.model.location.hash).toBe("#/sound/params")
          expect(s.model.sound.tab).toBe("params")
          s.resolve(CoreSilentCommand, Component.noop)
          s.expectNone()

          // Navigate to Seq via tab; navigation pushes history and requests the
          // route-entry workspace fetches.
          s.send(AppMessage.ClickedNavTab({ tab: "seq" }))
          expect(s.model.location.hash).toBe("#/seq")
          expect(s.model.location.from).toBe("#/sound/params")
          s.resolve(CoreSilentCommand, Component.noop)
          s.resolve(CoreCommand, AppMessage.SeqRecordFetched({ status: seqRecordStatusFixture() }))
          s.resolve(
            CoreCommand,
            AppMessage.SeqArrangementFetched({ view: seqArrangementViewFixture() }),
          )
          s.expectNone()

          // Sequencer transport toggles optimistically and queues a SeqEdit command.
          s.send(AppMessage.ClickedSeqPlay())
          expect(s.model.seq.playing).toBe(true)
          expect(s.model.seq.pending).toBe(1)
          const edit = s.pending[0]
          expect(edit?.command.name).toBe("zynthian/CoreQueuedCommand")
          s.resolve(CoreQueuedCommand, AppMessage.SeqEditCompleted({ state: seqStateFixture() }))
          expect(s.model.seq.pending).toBe(0)
          expect(s.model.seq.loaded).toBe(true)
          s.expectNone()
        }),
      ),
    )
  })
})
