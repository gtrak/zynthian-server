// Pure view-builder checks: accessible names on sequencer cells/inputs and
// focus wiring on the three inline rename inputs.

import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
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
import { mixerOverlayNode } from "../view/mixer.js"
import { topbarNode } from "../view/chrome.js"
import { soundNode } from "../view/sound.js"
import { baseModel, seqScenesFixture, seqTimingFixture } from "./fixtures.js"
import { applySeqScenes, applySeqTiming } from "../core/sequencer.js"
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
          const rollCells = roll.all(Locator.className("roll-cell"))
          expect(rollCells.length).toBeGreaterThan(0)
          for (const cell of rollCells) {
            const attrs = attrsOf(cell)
            expect(attrs["aria-label"]).toMatch(/ step \d+ note .+ (on|off)$/)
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
          expect(rec.title).toBe("stop recording (playback continues)")
          expect(rec["aria-label"]).toBe("stop recording (playback continues)")
          const idleScene = yield* HtmlScene.make(
            harness(idle, (h, m) => seqNode(h, m)),
            {},
          )
          expect(attrsOf(idleScene.query(Locator.attr("id", "seq-record"))).title).toBe(
            "record MIDI into the selected scene",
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
