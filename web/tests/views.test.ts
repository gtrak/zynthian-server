// Pure view-builder checks: accessible names on sequencer cells/inputs and
// focus wiring on the three inline rename inputs.

import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { AppMessage } from "../domain/messages.js"
import type { AppModel } from "../domain/model.js"
import { seqNode } from "../view/seq.js"
import { sheetNode } from "../view/sheets.js"
import {
  browserOverlayNode,
  healthOverlayNode,
  setlistOverlayNode,
  snapshotOverlayNode,
} from "../view/overlays.js"
import { mixerOverlayNode, mixerStrips } from "../view/mixer.js"
import { deckRail, padOptsNode, topbarNode } from "../view/chrome.js"
import { rackNodes } from "../view/rack.js"
import { RollDragMount, SeqPlayheadMount, playheadDisplayStep, wheelZoomStep } from "../mounts/roll.js"
import { soundNode } from "../view/sound.js"
import { baseModel, seqScenesFixture, seqStateFixture, seqTimingFixture } from "./fixtures.js"
import { decksOf } from "../core/decks.js"
import { applySeqScenes, applySeqState, applySeqTiming } from "../core/sequencer.js"
import { initialSnapshotOpenState } from "../core/snapshots.js"
import { FocusInputMount, ModalFocusMount } from "../mounts/focus.js"

const harness = (model: AppModel, render: (h: Html.H<AppMessage>, m: AppModel) => unknown) =>
  Html.component({
    name: "ViewHarness",
    model: Schema.Null,
    message: AppMessage,
  }).make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => render(h, model) as never,
  })

const seqModel = (): AppModel => {
  const m = baseModel()
  return {
    ...m,
    seqScene: 0,
    seq: applySeqTiming(applySeqScenes(m.seq, seqScenesFixture()), seqTimingFixture()),
  }
}

/** Roll view with duration metadata: C4 at step 0 for 4 steps, E4 at step 6 for 2. */
const rollModel = (): AppModel => {
  const base = seqModel()
  const fixture = seqStateFixture()
  const state = {
    ...fixture,
    decks: fixture.decks.map((d) =>
      d.chan === 0
        ? {
            ...d,
            notes: [
              { step: 0, note: 60, velocity: 90, duration: 4 },
              { step: 6, note: 64, velocity: 110, duration: 2 },
            ],
          }
        : d,
    ),
  }
  return { ...base, seqView: "roll", seq: applySeqState(base.seq, state, decksOf(base)) }
}

const attrsOf = (node: Locator.Node | undefined) => node?.attrs ?? {}

describe("view accessibility names and rename focus", () => {
  test("sequence cells, roll cells and row notes expose names and pressed state", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* HtmlScene.make(harness(seqModel(), (h, m) => seqNode(h, m)), {})
          const cells = s.all(Locator.className("seq-cell"))
          expect(cells.length).toBeGreaterThan(0)
          for (const cell of cells) {
            const attrs = attrsOf(cell)
            expect(attrs["aria-label"]).toMatch(/ step \d+ (on|off)$/)
            expect(["true", "false"]).toContain(attrs["aria-pressed"] ?? "")
            expect(attrs["data-deck"]).toBeDefined()
            expect(attrs["data-step"]).toBeDefined()
          }
          const notes = s.all(Locator.className("seq-note"))
          expect(notes.length).toBeGreaterThan(0)
          for (const input of notes) expect(attrsOf(input)["aria-label"]).toMatch(/ note$/)
          expect(s.all(Locator.className("seq-note-label")).map((n) => Locator.textOf(n))).toContain(
            "C4",
          )
        }),
      ),
    )

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const roll = yield* HtmlScene.make(
            harness({ ...seqModel(), seqView: "roll" }, (h, m) => seqNode(h, m)),
            {},
          )
          roll.expectMount(RollDragMount({ deckId: 2 }))
          const rollCells = roll.all(Locator.className("roll-cell"))
          expect(rollCells.length).toBeGreaterThan(0)
          for (const cell of rollCells) {
            const attrs = attrsOf(cell)
            expect(attrs["aria-label"]).toMatch(
              / step \d+ note .+ (off · new note velocity \d+ duration [\d.]+|(start|tail) on velocity \d+ duration [\d.]+)$/,
            )
            expect(["true", "false"]).toContain(attrs["aria-pressed"] ?? "")
          }
        }),
      ),
    )
  })

  test("rename inputs carry names, autofocus and the focus mount", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const seq = yield* HtmlScene.make(
            harness(
              {
                ...seqModel(),
                seqSceneDialog: { _tag: "Rename", index: 0, value: "Scene 1", error: null },
              },
              (h, m) => seqNode(h, m),
            ),
            {},
          )
          const seqInput = seq.get(Locator.attr("id", "seq-scene-rename-input"))
          expect(attrsOf(seqInput)["aria-label"]).toBe("scene name")
          expect(attrsOf(seqInput)["autofocus"]).toBe("")
          seq.mounted(FocusInputMount)

          const sheet = yield* HtmlScene.make(
            harness(
              {
                ...baseModel(),
                sheet: {
                  _tag: "Decks",
                  edit: { _tag: "Rename", deckId: 2, value: "ZynAddSubFX", error: null },
                },
              },
              (h, m) => sheetNode(h, m),
            ),
            {},
          )
          const sheetInput = sheet.get(Locator.attr("id", "m-deck-rename-input"))
          expect(attrsOf(sheetInput)["aria-label"]).toBe("deck name")
          expect(attrsOf(sheetInput)["autofocus"]).toBe("")
          sheet.mounted(FocusInputMount)
          sheet.expectMount(ModalFocusMount({}))

          const overlay = yield* HtmlScene.make(
            harness(
              {
                ...baseModel(),
                browserOverlay: {
                  _tag: "RenameDeck",
                  deckId: 2,
                  value: "ZynAddSubFX",
                  error: null,
                },
              },
              (h, m) => browserOverlayNode(h, m),
            ),
            {},
          )
          const overlayInput = overlay.get(Locator.attr("type", "text"))
          expect(attrsOf(overlayInput)["aria-label"]).toBe("deck name")
          expect(attrsOf(overlayInput)["autofocus"]).toBe("")
          overlay.mounted(FocusInputMount)
          overlay.expectMount(ModalFocusMount({}))
        }),
      ),
    )
  })

  test("search and snapshot inputs expose accessible names", async () => {
    const base = baseModel()
    const bankList = [{ index: 0, name: "Bank A" }]
    const presetList = [{ index: 0, name: "Brass" }]
    const readyCatalog = {
      _tag: "Ready" as const,
      engines: [{ code: "ZY", name: "ZynAddSubFX", cat: "Synth", type: "Synth" }],
    }

    const presetModel: AppModel = {
      ...base,
      sound: {
        ...base.sound,
        tab: "presets",
        engineMode: "presets",
        presets: {
          _tag: "Ready",
          deckId: 2,
          synthName: "ZynAddSubFX",
          banks: bankList,
          presets: presetList,
          bank: 0,
          query: "",
        },
      },
    }
    const engineModel: AppModel = {
      ...base,
      sound: { ...base.sound, tab: "presets", engineMode: "engines" },
      engineCatalog: readyCatalog,
    }
    const fxModel: AppModel = {
      ...base,
      sound: {
        ...base.sound,
        tab: "fx",
        fx: { ...base.sound.fx, add: { _tag: "Open", query: "" } },
      },
      engineCatalog: readyCatalog,
    }

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const presetsScene = yield* HtmlScene.make(
            harness(presetModel, (h, m) => soundNode(h, m)),
            {},
          )
          expect(
            attrsOf(presetsScene.query(Locator.className("search")))["aria-label"],
          ).toBe("search presets")

          const enginesScene = yield* HtmlScene.make(
            harness(engineModel, (h, m) => soundNode(h, m)),
            {},
          )
          expect(
            attrsOf(enginesScene.query(Locator.className("search")))["aria-label"],
          ).toBe("search instruments")

          const fxScene = yield* HtmlScene.make(harness(fxModel, (h, m) => soundNode(h, m)), {})
          expect(attrsOf(fxScene.query(Locator.className("search")))["aria-label"]).toBe(
            "search effects",
          )
          fxScene.expectMount(FocusInputMount({}))

          const enginesOverlay = yield* HtmlScene.make(
            harness(
              {
                ...base,
                browserOverlay: { _tag: "Engines", deckId: 2, query: "" },
              },
              (h, m) => browserOverlayNode(h, m),
            ),
            {},
          )
          expect(
            attrsOf(enginesOverlay.query(Locator.className("search")))["aria-label"],
          ).toBe("search instruments")
          enginesOverlay.expectMount(ModalFocusMount({}))

          const presetsOverlay = yield* HtmlScene.make(
            harness(
              {
                ...base,
                browserOverlay: {
                  _tag: "Presets",
                  deckId: 2,
                  banks: bankList,
                  bank: 0,
                  presets: presetList,
                  query: "",
                  favOnly: false,
                  loading: false,
                  error: null,
                },
              },
              (h, m) => browserOverlayNode(h, m),
            ),
            {},
          )
          expect(
            attrsOf(presetsOverlay.query(Locator.className("search")))["aria-label"],
          ).toBe("search presets")
          presetsOverlay.expectMount(ModalFocusMount({}))

          const snap = yield* HtmlScene.make(
            harness(
              {
                ...base,
                snapshot: {
                  _tag: "Open",
                  state: initialSnapshotOpenState({
                    snapshots: ["song.zss"],
                    current: null,
                    zs3: [],
                    currentZs3: null,
                  }),
                },
              },
              (h, m) => snapshotOverlayNode(h, m),
            ),
            {},
          )
          expect(
            attrsOf(snap.query(Locator.attr("id", "snap-save-name")))["aria-label"],
          ).toBe("snapshot name")
          expect(attrsOf(snap.query(Locator.attr("id", "zs3-title")))["aria-label"]).toBe(
            "ZS3 title",
          )
          snap.expectMount(ModalFocusMount({}))
        }),
      ),
    )
  })

  test("compact preset recents stay scoped to the focused engine and hide raw bank labels", async () => {
    const base = baseModel()
    const model: AppModel = {
      ...base,
      viewport: { width: 390, height: 844 },
      favorites: {
        loaded: true,
        pending: false,
        error: null,
        favorites: [
          { engine: "ZynAddSubFX", bank: "Brass", preset: "Trumpet", name: "Brass/Trumpet" },
        ],
        recents: [
          { engine: "RipplerX", bank: "0", preset: "Bells", name: "0/Bells" },
          { engine: "ZynAddSubFX", bank: "0", preset: "Horn", name: "0/Horn" },
        ],
      },
      sound: {
        ...base.sound,
        tab: "presets",
        engineMode: "presets",
        presets: {
          _tag: "Ready",
          deckId: 2,
          synthName: "ZynAddSubFX",
          banks: [{ index: 0, name: "Brass" }],
          presets: [{ index: 0, name: "Trumpet" }],
          bank: 0,
          query: "",
        },
      },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const scene = yield* HtmlScene.make(harness(model, (h, m) => soundNode(h, m)), {})
          const recentText = Locator.textOf(scene.get(Locator.attr("id", "sound-recent-list")))
          expect(recentText).toContain("Horn")
          expect(recentText).toContain("ZynAddSubFX")
          expect(recentText).not.toContain("RipplerX")
          expect(recentText).not.toContain("0/")
          expect(Locator.textOf(scene.get(Locator.attr("id", "sound-fav-list")))).toContain(
            "Brass/Trumpet",
          )

          const emptyAll = yield* HtmlScene.make(
            harness(
              {
                ...model,
                favorites: { ...model.favorites, favorites: [], recents: [], pending: false },
                sound: { ...model.sound, favFilter: "all" },
              },
              (h, m) => soundNode(h, m),
            ),
            {},
          )
          expect(emptyAll.query(Locator.attr("id", "sound-fav-list"))).toBeUndefined()

          const emptyFav = yield* HtmlScene.make(
            harness(
              {
                ...model,
                favorites: { ...model.favorites, favorites: [], recents: [], pending: false },
                sound: { ...model.sound, favFilter: "favorites" },
              },
              (h, m) => soundNode(h, m),
            ),
            {},
          )
          expect(Locator.textOf(emptyFav.get(Locator.attr("id", "sound-fav-list")))).toContain(
            "no favorites yet",
          )
        }),
      ),
    )
  })

  test("compact sheet and desktop overlays expose dialog semantics and focus mounts", async () => {
    const base = baseModel()
    const modalModel: AppModel = {
      ...base,
      viewport: { width: 1024, height: 768 },
      sheet: { _tag: "Decks", edit: { _tag: "None" } },
      browserOverlay: { _tag: "LpHelp" },
      mixerOpen: true,
      snapshot: {
        _tag: "Open",
        state: initialSnapshotOpenState({ snapshots: [], current: null, zs3: [], currentZs3: null }),
      },
      setlistOpen: true,
      healthOpen: true,
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const scene = yield* HtmlScene.make(
            harness(modalModel, (h, m) =>
              h.div.attrs({ id: "modal-harness" }).children(
                sheetNode(h, m) as never,
                browserOverlayNode(h, m) as never,
                mixerOverlayNode(h, m) as never,
                snapshotOverlayNode(h, m) as never,
                setlistOverlayNode(h, m) as never,
                healthOverlayNode(h, m) as never,
              ),
            ),
            {},
          )
          const dialogs: ReadonlyArray<readonly [string, string]> = [
            ["m-sheet", "m-sheet-title"],
            ["browser-overlay", "browser-overlay-title"],
            ["mixer-overlay", "mixer-overlay-title"],
            ["snap-overlay", "snap-overlay-title"],
            ["setlist-overlay", "setlist-overlay-title"],
            ["health-overlay", "health-overlay-title"],
          ]
          for (const [id, titleId] of dialogs) {
            const attrs = attrsOf(scene.query(Locator.attr("id", id)))
            expect(attrs.role).toBe("dialog")
            expect(attrs["aria-modal"]).toBe("true")
            expect(attrs["aria-labelledby"]).toBe(titleId)
            expect(attrs.tabindex).toBe("-1")
            expect(attrsOf(scene.query(Locator.attr("id", titleId))).id).toBe(titleId)
            scene.expectMount(Locator.attr("id", id), ModalFocusMount({}))
          }
          expect(attrsOf(scene.query(Locator.className("m-sheet-panel"))).tabindex).toBe("-1")
        }),
      ),
    )
  })

  test("closed overlays do not carry dialog attrs or a focus mount", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const closed = baseModel()
          const scene = yield* HtmlScene.make(
            harness(closed, (h, m) =>
              h.div.children(
                sheetNode(h, m) as never,
                browserOverlayNode(h, m) as never,
                mixerOverlayNode(h, m) as never,
                snapshotOverlayNode(h, m) as never,
                setlistOverlayNode(h, m) as never,
                healthOverlayNode(h, m) as never,
              ),
            ),
            {},
          )
          // The compact sheet keeps its (hidden) dialog markup; no mount is
          // attached while closed — the scene end check would fail otherwise.
          expect(attrsOf(scene.query(Locator.attr("id", "m-sheet"))).role).toBe("dialog")
          for (const id of [
            "browser-overlay",
            "mixer-overlay",
            "snap-overlay",
            "setlist-overlay",
            "health-overlay",
          ]) {
            const attrs = attrsOf(scene.query(Locator.attr("id", id)))
            expect(attrs.role).toBeUndefined()
            expect(attrs["aria-modal"]).toBeUndefined()
            expect(attrs.tabindex).toBeUndefined()
          }
        }),
      ),
    )
  })

  test("topbar monitor selects keep title and explicit aria labels", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const scene = yield* HtmlScene.make(
            harness(baseModel(), (h, m) => topbarNode(h, m)),
            {},
          )
          const outdev = attrsOf(scene.query(Locator.attr("id", "outdev")))
          expect(outdev["aria-label"]).toBe("monitor output device")
          expect(outdev.title).toBe("monitor output device")
          const bufmode = attrsOf(scene.query(Locator.attr("id", "bufmode")))
          expect(bufmode["aria-label"]).toBe("monitor jitter buffer")
          expect(bufmode.title).toBe("monitor jitter buffer")
        }),
      ),
    )
  })

  test("record button hint says stopping keeps playback running", async () => {
    const idle = seqModel()
    const recording: AppModel = {
      ...idle,
      seq: { ...idle.seq, record: { ...idle.seq.record, recording: true, phrase: 0 } },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const recScene = yield* HtmlScene.make(
            harness(recording, (h, m) => seqNode(h, m)),
            {},
          )
          const rec = attrsOf(recScene.query(Locator.attr("id", "seq-record")))
          expect(rec.title).toBe("save recorded notes and stop recording (Space; playback continues)")
          expect(rec["aria-label"]).toBe("save recorded notes and stop recording (Space; playback continues)")
          const idleScene = yield* HtmlScene.make(
            harness(idle, (h, m) => seqNode(h, m)),
            {},
          )
          expect(attrsOf(idleScene.query(Locator.attr("id", "seq-record"))).title).toBe(
            "record keys or MIDI into this scene, quantized to the selected grid (R)",
          )
        }),
      ),
    )
  })

  test("scene cards stay tappable with aria-busy while a scene load is in flight", async () => {
    const m = seqModel()
    const loading: AppModel = {
      ...m,
      seq: {
        ...m.seq,
        scenes: Array.from({ length: 8 }, (_, index) => ({
          index,
          name: `Scene ${index + 1}`,
          playing: false,
        })),
        scenesBusy: true,
        sceneLoading: true,
        queuedScene: 3,
      },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const scene = yield* HtmlScene.make(
            harness(loading, (h, mm) => seqNode(h, mm)),
            {},
          )
          const list = attrsOf(scene.query(Locator.className("seq-scene-list")))
          expect(list["aria-busy"]).toBe("true")
          const cards = scene.all(Locator.className("seq-scene"))
          expect(cards.length).toBe(8)
          for (const card of cards) expect(attrsOf(card).disabled).toBeUndefined()

          const busy = { ...loading, seq: { ...loading.seq, sceneLoading: false } }
          const busyScene = yield* HtmlScene.make(
            harness(busy, (h, mm) => seqNode(h, mm)),
            {},
          )
          const busyList = attrsOf(busyScene.query(Locator.className("seq-scene-list")))
          expect(busyList["aria-busy"]).toBeUndefined()
          for (const card of busyScene.all(Locator.className("seq-scene"))) {
            expect(attrsOf(card).disabled).toBe("")
          }
        }),
      ),
    )
  })
})

const recordHarness = (
  model: AppModel,
  render: (h: Html.H<AppMessage>, m: AppModel) => unknown,
  messages: AppMessage[],
) =>
  Html.component({
    name: "ParityHarness",
    model: Schema.Null,
    message: AppMessage,
  }).make({
    init: () => null,
    update: ($, message) => {
      messages.push(message)
      return $.model
    },
    view: (h) => render(h, model) as never,
  })

const fxEngineCatalog = {
  _tag: "Ready" as const,
  engines: [
    { code: "REV", name: "Reverb", cat: "Reverb FX", type: "Audio Effect" },
    { code: "ZY", name: "ZynAddSubFX", cat: "Synth", type: "Synth" },
  ],
}

/** Focused deck with a synth but no controllers: the rack renders no knob mounts. */
const controllerlessRack = (): AppModel => {
  const base = baseModel()
  return {
    ...base,
    z: {
      ...base.z,
      chains: base.z.chains.map((c) =>
        c.id === 2
          ? {
              ...c,
              processors: c.processors.map((p) =>
                p.kind === "synth" ? { ...p, controllers: [] } : p,
              ),
            }
          : c,
      ),
    },
  }
}

describe("desktop/compact parity controls", () => {
  test("keys surface shows octave ± / octave label / Launchpad help on both layouts", () => {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      const messages: AppMessage[] = []
      const model: AppModel = { ...baseModel(), viewport, surface: "keys", octave: 60 }
      const s = HtmlScene.start(
        recordHarness(
          model,
          (h, m) => h.div.class("surface-bar").children(...(padOptsNode(h, m) as never[])),
          messages,
        ),
        {},
      )
      expect(attrsOf(s.query(Locator.attr("id", "oct-down")))["aria-label"]).toBe("octave down")
      expect(attrsOf(s.query(Locator.attr("id", "oct-up")))["aria-label"]).toBe("octave up")
      expect(Locator.textOf(s.get(Locator.attr("id", "oct-label")))).toBe("C4")
      expect(attrsOf(s.query(Locator.attr("id", "lp-help-btn")))["aria-label"]).toBe(
        "Launchpad help",
      )
      s.click(Locator.attr("id", "oct-down"))
      s.click(Locator.attr("id", "oct-up"))
      s.click(Locator.attr("id", "lp-help-btn"))
      expect(messages).toEqual([
        AppMessage.ClickedOctaveShift({ delta: -12 }),
        AppMessage.ClickedOctaveShift({ delta: 12 }),
        AppMessage.ClickedLpHelp(),
      ])
    }
  })

  test("pads surface keeps its own octave-free strip and Launchpad help", () => {
    const model: AppModel = { ...baseModel(), surface: "pads" }
    const s = HtmlScene.start(
      recordHarness(
        model,
        (h, m) => h.div.class("surface-bar").children(...(padOptsNode(h, m) as never[])),
        [],
      ),
      {},
    )
    // Keys-only octave controls are absent on the pads surface; help stays.
    expect(s.query(Locator.attr("id", "oct-down"))).toBeUndefined()
    expect(s.query(Locator.attr("id", "oct-label"))).toBeUndefined()
    expect(attrsOf(s.query(Locator.attr("id", "lp-help-btn")))["aria-label"]).toBe(
      "Launchpad help",
    )
  })

  test("mixer strips use the shared instrument summary without repeating the title", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* HtmlScene.make(
            harness(baseModel(), (h, m) => mixerStrips(h, m)),
            {},
          )
          const strips = s.all(Locator.className("strip"))
          expect(strips.length).toBeGreaterThan(0)
          const focused = Locator.textOf(strips[0]!)
          expect(focused).toContain("ZynAddSubFX")
          expect(focused).toContain("Brass")
          expect(focused).not.toContain("ZynAddSubFXZynAddSubFX")
        }),
      ),
    )
  })

  test("desktop deck rail steps the focused deck's presets", () => {
    const messages: AppMessage[] = []
    const s = HtmlScene.start(recordHarness(baseModel(), (h, m) => deckRail(h, m), messages), {})
    const prev = s.get(Locator.attr("aria-label", "previous preset"))
    const next = s.get(Locator.attr("aria-label", "next preset"))
    expect(attrsOf(prev).title).toContain("focused deck")
    expect(attrsOf(next).title).toContain("focused deck")
    expect(attrsOf(prev).disabled).toBeUndefined()
    expect(attrsOf(next).disabled).toBeUndefined()
    // Only the focused deck carries preset steppers.
    expect(s.all(Locator.attr("aria-label", "previous preset")).length).toBe(1)
    s.click(Locator.attr("aria-label", "previous preset"))
    s.click(Locator.attr("aria-label", "next preset"))
    expect(messages).toEqual([
      AppMessage.ClickedSoundPresetPrev(),
      AppMessage.ClickedSoundPresetNext(),
    ])

    // A focused deck without an instrument disables the steppers.
    const base = baseModel()
    const noSynth: AppModel = {
      ...base,
      z: {
        ...base.z,
        chains: base.z.chains.map((c) => (c.id === 2 ? { ...c, processors: [] } : c)),
      },
      focusDeckId: 2,
    }
    const s2 = HtmlScene.start(recordHarness(noSynth, (h, m) => deckRail(h, m), []), {})
    expect(attrsOf(s2.get(Locator.attr("aria-label", "previous preset"))).disabled).toBe("")
    expect(attrsOf(s2.get(Locator.attr("aria-label", "next preset"))).disabled).toBe("")
  })

  test("desktop deck rail exposes instrument summary, FX chips, + fx and mute", () => {
    const messages: AppMessage[] = []
    const model = baseModel()
    const s = HtmlScene.start(recordHarness(model, (h, m) => deckRail(h, m), messages), {})
    // Focused deck title equals engine name: the second line shows the preset, not a duplicate.
    const focusedMain = s.get(Locator.attr("aria-label", "Focus ZynAddSubFX"))
    expect(Locator.textOf(focusedMain)).not.toContain("ZynAddSubFXZynAddSubFX")
    expect(Locator.textOf(focusedMain)).toContain("Brass")
    expect(attrsOf(s.query(Locator.attr("aria-label", "Focus RipplerX")))["aria-label"]).toBe(
      "Focus RipplerX",
    )
    s.click(Locator.attr("aria-label", "edit Reverb on ZynAddSubFX"))
    s.click(Locator.attr("aria-label", "add effect to RipplerX"))
    s.click(Locator.attr("aria-label", "mute RipplerX"))
    expect(messages).toEqual([
      AppMessage.ClickedDeckCardFx({ deckId: 2, procId: 202 }),
      AppMessage.ClickedDeckCardFxAdd({ deckId: 3 }),
      AppMessage.ClickedMixerMute({ chainId: 3 }),
    ])
  })

  test("desktop rack adds effects through the shared picker", () => {
    const messages: AppMessage[] = []
    const closed = HtmlScene.start(
      recordHarness(
        controllerlessRack(),
        (h, m) => h.div.children(...(rackNodes(h, m) as never[])),
        messages,
      ),
      {},
    )
    const button = closed.get(Locator.attr("aria-label", "add effect"))
    expect(attrsOf(button).title).toBe("add an effect to this deck")
    expect(Locator.textOf(button)).toBe("＋ fx")
    closed.click(Locator.attr("aria-label", "add effect"))
    expect(messages).toEqual([AppMessage.ClickedFxAdd()])
  })

  test("the open desktop FX picker searches, adds, cancels and retries the catalog", () => {
    const openMessages: AppMessage[] = []
    const openModel: AppModel = {
      ...controllerlessRack(),
      sound: {
        ...controllerlessRack().sound,
        fx: { ...controllerlessRack().sound.fx, add: { _tag: "Open", query: "" } },
      },
      engineCatalog: fxEngineCatalog,
    }
    const open = HtmlScene.start(
      recordHarness(
        openModel,
        (h, m) => h.div.children(...(rackNodes(h, m) as never[])),
        openMessages,
      ),
      {},
    )
    expect(attrsOf(open.query(Locator.className("search")))["aria-label"]).toBe("search effects")
    open.expectMount(FocusInputMount({}))
    // Only Audio Effects are listed: the synth engine is filtered out.
    const items = open.all(Locator.className("browser-item"))
    expect(items.map((i) => Locator.textOf(i))).toEqual(["ReverbReverb FX"])
    open.fire(Locator.className("search"), "input", {
      value: "rev",
      checked: false,
      files: [],
      composing: false,
      inputType: "insertText",
    })
    open.click(Locator.className("browser-item"))
    open.click(Locator.text("cancel"))
    expect(openMessages).toEqual([
      AppMessage.UpdatedFxQuery({ query: "rev" }),
      AppMessage.ClickedFxAddEngine({ deckId: 2, engineCode: "REV", engineName: "Reverb" }),
      AppMessage.ClickedFxAddCancel(),
    ])

    // A failed catalog shows the error and a retry that reloads it.
    const retryMessages: AppMessage[] = []
    const failedModel: AppModel = {
      ...openModel,
      engineCatalog: { _tag: "Failed", message: "catalog down" },
    }
    const failed = HtmlScene.start(
      recordHarness(
        failedModel,
        (h, m) => h.div.children(...(rackNodes(h, m) as never[])),
        retryMessages,
      ),
      {},
    )
    expect(Locator.textOf(failed.get(Locator.className("rack-fx-add")))).toContain("catalog down")
    failed.expectMount(FocusInputMount({}))
    failed.click(Locator.text("retry"))
    expect(retryMessages).toEqual([AppMessage.ClickedRetryEngineCatalog()])
  })

  test("compact Sound→FX uses the same shared picker", () => {
    const closedMessages: AppMessage[] = []
    const base = baseModel()
    const closedModel: AppModel = { ...base, sound: { ...base.sound, tab: "fx" } }
    const closed = HtmlScene.start(
      recordHarness(closedModel, (h, m) => soundNode(h, m), closedMessages),
      {},
    )
    const add = closed.get(Locator.attr("aria-label", "add effect"))
    expect(Locator.textOf(add)).toBe("＋ add effect")
    closed.click(Locator.attr("aria-label", "add effect"))
    expect(closedMessages).toEqual([AppMessage.ClickedFxAdd()])

    const openMessages: AppMessage[] = []
    const openModel: AppModel = {
      ...closedModel,
      sound: { ...closedModel.sound, fx: { ...closedModel.sound.fx, add: { _tag: "Open", query: "" } } },
      engineCatalog: fxEngineCatalog,
    }
    const open = HtmlScene.start(
      recordHarness(openModel, (h, m) => soundNode(h, m), openMessages),
      {},
    )
    expect(attrsOf(open.query(Locator.className("search")))["aria-label"]).toBe("search effects")
    open.expectMount(FocusInputMount({}))
    expect(open.all(Locator.className("browser-item")).map((i) => Locator.textOf(i))).toEqual([
      "ReverbReverb FX",
    ])
    open.click(Locator.className("browser-item"))
    open.click(Locator.text("cancel"))
    expect(openMessages).toEqual([
      AppMessage.ClickedFxAddEngine({ deckId: 2, engineCode: "REV", engineName: "Reverb" }),
      AppMessage.ClickedFxAddCancel(),
    ])
  })

  test("the clear button asks for confirmation on desktop too", () => {
    const idle = seqModel()
    const messages: AppMessage[] = []
    const armed = HtmlScene.start(
      recordHarness({ ...idle, seqClearArmed: true }, (h, m) => seqNode(h, m), messages),
      {},
    )
    const btn = armed.get(Locator.attr("id", "seq-clear"))
    expect(attrsOf(btn).class).toContain("danger")
    expect(attrsOf(btn)["aria-label"]).toBe("confirm clear")
    expect(Locator.textOf(btn)).toBe("confirm clear?")
    armed.click(Locator.attr("id", "seq-clear"))
    expect(messages).toEqual([AppMessage.ClickedSeqClear()])

    const unarmed = HtmlScene.start(recordHarness(idle, (h, m) => seqNode(h, m), []), {})
    const clear = unarmed.get(Locator.attr("id", "seq-clear"))
    expect(attrsOf(clear)["aria-label"]).toBe("clear pattern")
    expect(Locator.textOf(clear)).toBe("clear")
  })

  test("desktop preset overlay lists favorites and recents like compact", async () => {
    const base = baseModel()
    const model: AppModel = {
      ...base,
      browserOverlay: {
        _tag: "Presets",
        deckId: 2,
        banks: [{ index: 0, name: "Bank A" }],
        bank: 0,
        presets: [
          { index: 0, name: "Brass" },
          { index: 1, name: "Lead" },
        ],
        query: "",
        favOnly: false,
        loading: false,
        error: null,
      },
      favorites: {
        loaded: true,
        favorites: [{ engine: "ZynAddSubFX", bank: "Bank A", preset: "Brass", name: "Bank A/Brass" }],
        recents: [{ engine: "ZynAddSubFX", bank: "Bank A", preset: "Lead", name: "Bank A/Lead" }],
        error: null,
        pending: false,
      },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const scene = yield* HtmlScene.make(
            harness(model, (h, m) => browserOverlayNode(h, m)),
            {},
          )
          const favs = scene.all(
            Locator.inside(Locator.attr("id", "browser-fav-list"), Locator.className("browser-chip")),
          )
          const recents = scene.all(
            Locator.inside(
              Locator.attr("id", "browser-recent-list"),
              Locator.className("browser-chip"),
            ),
          )
          expect(favs.map((n) => Locator.textOf(n))).toEqual(["Bank A/Brass"])
          expect(recents.map((n) => Locator.textOf(n))).toEqual(["Bank A/Lead"])
          scene.expectMount(ModalFocusMount({}))
        }),
      ),
    )
  })
})

describe("roll editor controls and cells (issue 024)", () => {
  test("ctrl-wheel zoom accumulator normalizes line/page deltas into zoom steps", () => {
    expect(wheelZoomStep(-100, 0, 0)).toEqual({ delta: 1, accumulated: 0 })
    expect(wheelZoomStep(100, 0, 0)).toEqual({ delta: -1, accumulated: 0 })
    expect(wheelZoomStep(-10, 0, 0)).toEqual({ delta: 0, accumulated: -10 })
    expect(wheelZoomStep(-10, 0, -10)).toEqual({ delta: 1, accumulated: 0 })
    expect(wheelZoomStep(-1, 1, 0)).toEqual({ delta: 1, accumulated: 0 })
    expect(wheelZoomStep(3, 1, 0)).toEqual({ delta: -1, accumulated: 0 })
    expect(wheelZoomStep(-1, 2, 0)).toEqual({ delta: 1, accumulated: 0 })
    expect(wheelZoomStep(Number.NaN, 0, 5)).toEqual({ delta: 0, accumulated: 0 })
    // Playhead slew: small phase corrections move gradually, seeks snap.
    const slew = playheadDisplayStep({
      target: 4.5,
      previous: 4,
      lastNowMs: 1000,
      nowMs: 1016,
      stepMs: 125,
      len: 16,
    })
    expect(slew).toBeGreaterThan(4.128)
    expect(slew).toBeLessThan(4.3)
    expect(
      playheadDisplayStep({
        target: 10,
        previous: 4,
        lastNowMs: 1000,
        nowMs: 1016,
        stepMs: 125,
        len: 16,
      }),
    ).toBe(10)
    const wrapped = playheadDisplayStep({
      target: 0.3,
      previous: 15.95,
      lastNowMs: 1000,
      nowMs: 1016,
      stepMs: 125,
      len: 16,
    })
    expect(wrapped).toBeGreaterThan(0)
    expect(wrapped).toBeLessThan(0.3)
  })

  test("roll header exposes pitch window, velocity and gate controls on desktop and compact", () => {
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
      { width: 844, height: 390 },
    ]) {
      const base = rollModel()
      const model: AppModel = {
        ...base,
        viewport,
        seq: { ...base.seq, rollVelocity: 110, rollDuration: 4 },
      }
      const messages: AppMessage[] = []
      const s = HtmlScene.start(recordHarness(model, (h, m) => seqNode(h, m), messages), {})
      s.expectMount(RollDragMount({ deckId: 2 }))

      expect(attrsOf(s.query(Locator.attr("id", "seq-roll-oct-down")))["aria-label"]).toBe(
        "pitch octave down",
      )
      expect(attrsOf(s.query(Locator.attr("id", "seq-roll-oct-up")))["aria-label"]).toBe(
        "pitch octave up",
      )
      expect(Locator.textOf(s.get(Locator.attr("id", "seq-roll-range")))).toBe("C2–C5")
      expect(attrsOf(s.query(Locator.attr("id", "seq-roll-zoom-out")))["aria-label"]).toBe(
        "zoom out horizontally",
      )
      expect(attrsOf(s.query(Locator.attr("id", "seq-roll-zoom-in")))["aria-label"]).toBe(
        "zoom in horizontally",
      )
      expect(Locator.textOf(s.get(Locator.attr("id", "seq-roll-zoom")))).toBe("100%")

      const quantize = s.get(Locator.attr("id", "seq-record-quantize"))
      expect(
        s
          .all(Locator.inside(Locator.attr("id", "seq-record-quantize"), Locator.tag("option")))
          .map((n) => Locator.textOf(n)),
      ).toEqual(["¼ step", "½ step", "step", "2 steps", "3 steps", "beat", "6 steps", "2 beats", "bar"])
      expect(attrsOf(quantize)["aria-label"] ?? "").not.toBe("unexpected")

      const vel = s.get(Locator.attr("id", "seq-roll-velocity"))
      expect(attrsOf(vel)["aria-label"]).toBe("note velocity")
      expect(attrsOf(vel).min).toBe("1")
      expect(attrsOf(vel).max).toBe("127")
      expect(HtmlLocator.value(vel)).toBe("110")

      const gate = s.get(Locator.attr("id", "seq-roll-gate"))
      expect(attrsOf(gate)["aria-label"]).toBe("note length (steps)")
      expect(HtmlLocator.value(gate)).toBe("4")
      expect(
        s
          .all(Locator.inside(Locator.attr("id", "seq-roll-gate"), Locator.tag("option")))
          .map((n) => Locator.textOf(n)),
      ).toEqual(["1 step", "2 steps", "4 steps", "8 steps", "16 steps"])

      const hint = Locator.textOf(s.get(Locator.attr("id", "seq-hint")))
      expect(hint).toContain("drag empty cells to paint")
      expect(hint).toContain("right-click or erase tool removes")
      expect(hint).toContain("edge to resize")
      expect(hint).toContain("space play/stop")
      expect(hint).toContain("R record")
      expect(hint).toContain("gate")
      expect(hint).toContain("velocity")

      s.click(Locator.attr("id", "seq-roll-oct-down"))
      s.click(Locator.attr("id", "seq-roll-oct-up"))
      s.change(Locator.attr("id", "seq-roll-velocity"), "120")
      s.change(Locator.attr("id", "seq-roll-gate"), "8")
      expect(messages).toEqual([
        AppMessage.ClickedOctaveShift({ delta: -12 }),
        AppMessage.ClickedOctaveShift({ delta: 12 }),
        AppMessage.UpdatedSeqRollVelocity({ value: "120" }),
        AppMessage.UpdatedSeqRollDuration({ value: 8 }),
      ])
    }
  })

  test("roll cells render on/tail classes and velocity/duration metadata from note meta", async () => {
    const model = rollModel()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* HtmlScene.make(harness(model, (h, m) => seqNode(h, m)), {})
          s.expectMount(RollDragMount({ deckId: 2 }))
          const cell = (step: number, note: number) =>
            s.get(
              Locator.and(
                Locator.attr("data-step", String(step)),
                Locator.attr("data-note", String(note)),
              ),
            )
          const classes = (node: Locator.Node | undefined) =>
            (attrsOf(node).class ?? "").split(/\s+/)

          const start = cell(0, 60)
          expect(classes(start)).toContain("on")
          expect(classes(start)).not.toContain("tail")
          expect(attrsOf(start)["data-start"]).toBe("0")
          expect(attrsOf(start)["aria-pressed"]).toBe("true")
          expect(attrsOf(start)["aria-label"]).toContain("start on velocity 90 duration 4")
          expect(attrsOf(start).title).toContain("C4")
          expect(attrsOf(start).title).toContain("velocity 90")
          expect(attrsOf(start).title).toContain("duration 4")

          for (const stepNo of [1, 2, 3]) {
            const tail = cell(stepNo, 60)
            expect(classes(tail)).toContain("tail")
            expect(classes(tail)).not.toContain("on")
            expect(attrsOf(tail)["data-start"]).toBe("0")
            expect(attrsOf(tail)["aria-pressed"]).toBe("true")
            expect(attrsOf(tail)["aria-label"]).toContain("tail on velocity 90 duration 4")
          }

          const afterTail = cell(4, 60)
          expect(classes(afterTail)).not.toContain("on")
          expect(classes(afterTail)).not.toContain("tail")
          expect(attrsOf(afterTail)["aria-pressed"]).toBe("false")
          expect(attrsOf(afterTail)["data-start"]).toBeUndefined()
          expect(attrsOf(afterTail)["aria-label"]).toContain(
            "off · new note velocity 100 duration 1",
          )

          const secondStart = cell(6, 64)
          expect(classes(secondStart)).toContain("on")
          expect(attrsOf(secondStart)["data-start"]).toBe("6")
          expect(attrsOf(secondStart)["aria-label"]).toContain("start on velocity 110 duration 2")
          const secondTail = cell(7, 64)
          expect(classes(secondTail)).toContain("tail")
          expect(attrsOf(secondTail)["data-start"]).toBe("6")
          expect(attrsOf(secondTail)["aria-label"]).toContain("tail on velocity 110 duration 2")
        }),
      ),
    )
  })

  test("roll cells render sub-step note offsets as fractional fills", () => {
    const base = rollModel()
    const fixture = seqStateFixture()
    const state = {
      ...fixture,
      decks: fixture.decks.map((d) =>
        d.chan === 0
          ? {
              ...d,
              notes: [
                { step: 0, note: 60, velocity: 90, duration: 0.5, offset: 0.5 },
                { step: 4, note: 64, velocity: 100, duration: 0.5, offset: 0.75 },
              ],
            }
          : d,
      ),
    }
    const model: AppModel = {
      ...base,
      seq: applySeqState(base.seq, state, decksOf(base)),
    }
    const s = HtmlScene.start(recordHarness(model, (h, m) => seqNode(h, m), []), {})
    const cell = (step: number, note: number) =>
      s.get(
        Locator.and(
          Locator.attr("data-step", String(step)),
          Locator.attr("data-note", String(note)),
        ),
      )
    const start = cell(0, 60)
    expect((attrsOf(start).class ?? "").split(/\s+/)).toContain("fractional")
    expect(attrsOf(start)["data-offset"]).toBe("0.5")
    expect(attrsOf(start)["aria-label"]).toContain("offset 50%")
    const partial = cell(4, 64)
    expect((attrsOf(partial).class ?? "").split(/\s+/)).toContain("fractional")
    expect(attrsOf(partial)["data-offset"]).toBe("0.75")
    const partialTail = cell(5, 64)
    expect((attrsOf(partialTail).class ?? "").split(/\s+/)).toContain("tail")
    expect((attrsOf(partialTail).class ?? "").split(/\s+/)).toContain("fractional")
  })

  test("roll playhead mount receives the monitor output-latency compensation", () => {
    const base = rollModel()
    const model: AppModel = {
      ...base,
      monitorState: {
        _tag: "On",
        stats: { bufferMs: 20, targetMs: 35, underruns: 0, dropped: 0, peak: 0 },
        baseLatencyMs: 10,
        deviceLatencyMs: 15,
      },
      seq: {
        ...base.seq,
        playing: true,
        clock: {
          playing: true,
          synced: true,
          atMs: 1000,
          stepMs: 125,
          anchors: [{ chan: 0, step: 2, len: 16 }],
          length: 16,
        },
      },
    }
    const s = HtmlScene.start(recordHarness(model, (h, m) => seqNode(h, m), []), {})
    s.expectMount(
      SeqPlayheadMount({
        playing: true,
        anchorStep: 2,
        anchorAtMs: 1000,
        stepMs: 125,
        length: 16,
        latencyMs: 60,
      }),
    )
  })

  test("roll cells show live quantized recording previews on the focused lane", () => {
    const base = rollModel()
    const recording: AppModel = {
      ...base,
      seq: {
        ...base.seq,
        record: {
          ...base.seq.record,
          recording: true,
          phrase: 0,
          quantize: 4,
          notes: [{ chan: 0, step: 8, note: 60, velocity: 100, duration: 4 }],
        },
      },
    }
    const s = HtmlScene.start(recordHarness(recording, (h, m) => seqNode(h, m), []), {})
    s.expectMount(RollDragMount({ deckId: 2 }))
    const cell = (step: number, note: number) =>
      Locator.and(Locator.attr("data-step", String(step)), Locator.attr("data-note", String(note)))
    const classes = (node: Locator.Node | undefined) =>
      (attrsOf(node).class ?? "").split(/\s+/).filter(Boolean)
    expect(classes(s.query(cell(8, 60)))).toContain("preview")
    expect(classes(s.query(cell(8, 60)))).not.toContain("preview-tail")
    expect(classes(s.query(cell(9, 60)))).toContain("preview")
    expect(classes(s.query(cell(9, 60)))).toContain("preview-tail")
    expect(classes(s.query(cell(12, 60)))).not.toContain("preview")

    // A different scene's preview or another channel's notes are not shown.
    const elsewhere: AppModel = {
      ...recording,
      seq: { ...recording.seq, record: { ...recording.seq.record, phrase: 1 } },
    }
    const other = HtmlScene.start(recordHarness(elsewhere, (h, m) => seqNode(h, m), []), {})
    other.expectMount(RollDragMount({ deckId: 2 }))
    expect(classes(other.query(cell(8, 60)))).not.toContain("preview")
    const otherChan: AppModel = {
      ...recording,
      seq: {
        ...recording.seq,
        record: {
          ...recording.seq.record,
          notes: [{ chan: 3, step: 8, note: 60, velocity: 100, duration: 4 }],
        },
      },
    }
    const third = HtmlScene.start(recordHarness(otherChan, (h, m) => seqNode(h, m), []), {})
    third.expectMount(RollDragMount({ deckId: 2 }))
    expect(classes(third.query(cell(8, 60)))).not.toContain("preview")
  })

  test("roll cell pointer and keyboard handlers emit drag and toggle messages", () => {
    const messages: AppMessage[] = []
    const base = rollModel()
    const dragging: AppModel = {
      ...base,
      seq: {
        ...base.seq,
        rollDrag: { _tag: "Paint", deckId: 2, pointerId: 7, base: [], baseSelection: [] },
      },
    }
    const s = HtmlScene.start(
      recordHarness(dragging, (h, m) => seqNode(h, m), messages),
      {},
    )
    s.expectMount(RollDragMount({ deckId: 2 }))
    const cell = (step: number, note: number) =>
      Locator.and(Locator.attr("data-step", String(step)), Locator.attr("data-note", String(note)))
    const pointer = (pointerId: number) => ({
      button: 0,
      x: 0,
      y: 0,
      shift: false,
      ctrl: false,
      alt: false,
      meta: false,
      pointerId,
      pointerType: "mouse",
    })
    s.fire(cell(2, 62), "pointerdown", pointer(7))
    s.fire(cell(3, 62), "pointerenter", pointer(7))
    s.fire(cell(3, 62), "pointerup", pointer(7))
    s.fire(cell(4, 62), "keydown", { key: "Enter", code: "Enter", repeat: false })
    s.fire(cell(4, 62), "keydown", { key: " ", code: "Space", repeat: false })
    expect(messages).toEqual([
      AppMessage.SeqRollDragStart({ deckId: 2, step: 2, note: 62, pointerId: 7 }),
      AppMessage.SeqRollDragEnter({ deckId: 2, step: 3, note: 62, pointerId: 7 }),
      AppMessage.SeqRollDragEnd({ pointerId: 7 }),
      AppMessage.ClickedSeqRollCell({ deckId: 2, step: 4, note: 62 }),
    ])
  })

  test("roll tools, selection actions, note moves, resize handles and ruler emit messages", () => {
    const messages: AppMessage[] = []
    const base = rollModel()
    const selected: AppModel = {
      ...base,
      seq: {
        ...base.seq,
        rollSelection: [{ step: 0, note: 60 }],
        rollClipboard: [{ step: 0, note: 60, velocity: 90, duration: 4 }],
      },
    }
    const s = HtmlScene.start(recordHarness(selected, (h, m) => seqNode(h, m), messages), {})
    s.expectMount(RollDragMount({ deckId: 2 }))
    const cell = (step: number, note: number) =>
      Locator.and(Locator.attr("data-step", String(step)), Locator.attr("data-note", String(note)))
    const ruler = (step: number) =>
      Locator.and(Locator.className("roll-ruler-cell"), Locator.attr("data-step", String(step)))
    const handle = Locator.and(
      Locator.className("roll-resize"),
      Locator.attr("data-resize-step", "0"),
      Locator.attr("data-resize-note", "60"),
    )
    const pointer = (
      pointerId: number,
      extra: Partial<{ ctrl: boolean; shift: boolean; button: number }> = {},
    ) => ({
      button: extra.button ?? 0,
      x: 0,
      y: 0,
      shift: extra.shift ?? false,
      ctrl: extra.ctrl ?? false,
      alt: false,
      meta: false,
      pointerId,
      pointerType: "mouse",
    })

    expect(attrsOf(s.query(Locator.attr("id", "seq-roll-draw")))["aria-pressed"]).toBe("true")
    expect(attrsOf(s.query(Locator.attr("id", "seq-roll-select")))["aria-pressed"]).toBe("false")
    expect(attrsOf(s.query(Locator.attr("id", "seq-roll-erase")))["aria-pressed"]).toBe("false")
    s.click(Locator.attr("id", "seq-roll-select"))
    s.click(Locator.attr("id", "seq-roll-zoom-out"))
    s.click(Locator.attr("id", "seq-roll-zoom-in"))
    s.click(Locator.attr("id", "seq-roll-select-all"))
    s.click(Locator.attr("id", "seq-roll-invert"))
    s.click(Locator.attr("id", "seq-roll-deselect"))
    s.click(Locator.attr("id", "seq-roll-copy"))
    s.click(Locator.attr("id", "seq-roll-cut"))
    s.click(Locator.attr("id", "seq-roll-paste"))
    s.click(Locator.attr("id", "seq-roll-duplicate"))
    s.click(Locator.attr("id", "seq-roll-delete"))

    // Covered cell: drag moves the note (pointer cell is step 1 tail of note 0).
    s.fire(cell(1, 60), "pointerdown", pointer(9))
    // Ctrl/Shift click selects the owning note instead of dragging.
    s.fire(cell(1, 60), "pointerdown", pointer(10, { shift: true }))
    // Empty cell in draw mode paints; the select tool starts a marquee.
    s.fire(cell(2, 62), "pointerdown", pointer(11))
    // Resize handle and ruler own their gestures.
    s.fire(handle, "pointerdown", pointer(12))
    s.fire(ruler(5), "pointerdown", pointer(13))
    // Right-click on a note starts erasing it; right-click on empty clears selection.
    s.fire(cell(0, 60), "pointerdown", pointer(14, { button: 2 }))
    s.fire(cell(8, 62), "pointerdown", pointer(15, { button: 2 }))

    expect(messages).toEqual([
      AppMessage.ClickedSeqRollTool({ tool: "select" }),
      AppMessage.ClickedSeqRollZoom({ delta: -1 }),
      AppMessage.ClickedSeqRollZoom({ delta: 1 }),
      AppMessage.ClickedSeqRollSelectAll(),
      AppMessage.ClickedSeqRollInvertSelection(),
      AppMessage.ClickedSeqRollClearSelection(),
      AppMessage.ClickedSeqRollCopy(),
      AppMessage.ClickedSeqRollCut(),
      AppMessage.ClickedSeqRollPaste(),
      AppMessage.ClickedSeqRollDuplicate(),
      AppMessage.ClickedSeqRollDelete(),
      AppMessage.SeqRollMoveStart({ deckId: 2, step: 1, note: 60, pointerId: 9 }),
      AppMessage.SeqRollSelectNote({ deckId: 2, step: 0, note: 60, additive: true }),
      AppMessage.SeqRollDragStart({ deckId: 2, step: 2, note: 62, pointerId: 11 }),
      AppMessage.SeqRollResizeStart({ deckId: 2, step: 0, note: 60, pointerId: 12 }),
      AppMessage.SeqRollRangeStart({ deckId: 2, step: 5, pointerId: 13 }),
      AppMessage.SeqRollEraseStart({ deckId: 2, step: 0, note: 60, pointerId: 14 }),
      AppMessage.ClickedSeqRollClearSelection(),
    ])

    // Select tool turns an empty-cell drag into a marquee.
    const selectTool: AppModel = { ...base, seq: { ...base.seq, rollTool: "select" } }
    const marqueeMessages: AppMessage[] = []
    const m = HtmlScene.start(
      recordHarness(selectTool, (h, m) => seqNode(h, m), marqueeMessages),
      {},
    )
    m.expectMount(RollDragMount({ deckId: 2 }))
    m.fire(cell(2, 62), "pointerdown", pointer(21))
    m.fire(ruler(4), "pointerdown", pointer(22))
    expect(marqueeMessages).toEqual([
      AppMessage.SeqRollMarqueeStart({
        deckId: 2,
        step: 2,
        note: 62,
        pointerId: 21,
        additive: false,
      }),
      AppMessage.SeqRollRangeStart({ deckId: 2, step: 4, pointerId: 22 }),
    ])

    // Erase tool: left pointerdown on a note or its resize handle removes it.
    const eraseTool: AppModel = { ...base, seq: { ...base.seq, rollTool: "erase" } }
    const eraseMessages: AppMessage[] = []
    const e = HtmlScene.start(recordHarness(eraseTool, (h, m) => seqNode(h, m), eraseMessages), {})
    e.expectMount(RollDragMount({ deckId: 2 }))
    e.fire(cell(0, 60), "pointerdown", pointer(31))
    e.fire(handle, "pointerdown", pointer(32, { button: 2 }))
    expect(eraseMessages).toEqual([
      AppMessage.SeqRollEraseStart({ deckId: 2, step: 0, note: 60, pointerId: 31 }),
      AppMessage.SeqRollEraseStart({ deckId: 2, step: 0, note: 60, pointerId: 32 }),
    ])
  })

  test("roll clear button labels the focused deck lane", () => {
    const roll = rollModel()
    const messages: AppMessage[] = []
    const unarmed = HtmlScene.start(
      recordHarness(roll, (h, m) => seqNode(h, m), messages),
      {},
    )
    unarmed.expectMount(RollDragMount({ deckId: 2 }))
    const clear = unarmed.get(Locator.attr("id", "seq-clear"))
    expect(Locator.textOf(clear)).toBe("clear deck")
    expect(attrsOf(clear)["aria-label"]).toBe("clear deck")
    expect(attrsOf(clear).title).toBe("clear deck pattern")
    unarmed.click(Locator.attr("id", "seq-clear"))
    expect(messages).toEqual([AppMessage.ClickedSeqClear()])

    const armed = HtmlScene.start(
      recordHarness({ ...roll, seqClearArmed: true }, (h, m) => seqNode(h, m), []),
      {},
    )
    armed.expectMount(RollDragMount({ deckId: 2 }))
    const btn = armed.get(Locator.attr("id", "seq-clear"))
    expect(Locator.textOf(btn)).toBe("confirm clear deck?")
    expect(attrsOf(btn)["aria-label"]).toBe("confirm clear deck")
    expect(attrsOf(btn).class).toContain("danger")
  })
})
