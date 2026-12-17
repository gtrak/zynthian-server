// MPK mini play profile UI: state normalization, update transitions, device
// integration and the shared compact/desktop profile panel.

import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { AppMessage } from "../domain/messages.js"
import {
  MPK_DEFAULT_KNOB_ACTIONS,
  MPK_KNOB_ACTIONS,
  type AppModel,
  type MpkKnobAction,
} from "../domain/model.js"
import { RawMpkState, normalizeMpkState } from "../core/normalize.js"
import { update } from "../core/update.js"
import { isMpkName } from "../core/decks.js"
import { BACKUP_FILES } from "../core/backup.js"
import { mpkProfileBody } from "../view/mpk.js"
import { moreNode } from "../view/more.js"
import { browserOverlayNode } from "../view/overlays.js"
import { ModalFocusMount } from "../mounts/focus.js"
import { baseModel, bootstrappedMsg, mpkStateFixture } from "./fixtures.js"

const step = (m: AppModel, msg: AppMessage) => update(m, msg)
const tags = (cmds: ReadonlyArray<{ readonly _tag: string }>) => cmds.map((c) => c._tag)
const attrsOf = (node: Locator.Node | undefined) => node?.attrs ?? {}
const propsOf = (node: Locator.Node | undefined) => node?.props ?? {}

const harness = (
  model: AppModel,
  render: (h: Html.H<AppMessage>, m: AppModel) => unknown,
  messages: AppMessage[] = [],
) =>
  Html.component({
    name: "MpkViewHarness",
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

const mpkDevicesModel = (): AppModel => {
  const base = baseModel()
  return {
    ...base,
    mpk: mpkStateFixture(),
    z: {
      ...base.z,
      devices: [
        ...base.z.devices,
        { zmip: 2, name: "MPK mini play", uid: "USB:1.1.2/MPK%20mini%20play" },
      ],
    },
    bridgeDevices: [
      ...base.bridgeDevices,
      { index: 4, name: "MPK mini play", aliases: ["USB:1.1.2/MPK%20mini%20play"] },
    ],
  }
}

describe("MPK state normalization", () => {
  test("fills defaults for omitted and null raw fields", () => {
    const empty = normalizeMpkState(Schema.decodeUnknownSync(RawMpkState)({}))
    expect(empty).toEqual({
      ok: true,
      rev: 0,
      devices: [],
      owned: false,
      keysChan: null,
      padsChan: null,
      keysTarget: 0,
      padsTarget: 0,
      keysTitle: null,
      padsTitle: null,
      focusedDeck: null,
      focusedTitle: null,
      focusedChan: null,
      focusedEngine: null,
      focusedBank: null,
      focusedPreset: null,
      knobActions: [...MPK_DEFAULT_KNOB_ACTIONS],
      knobCcs: [48, 49, 50, 51, 52, 53, 54, 55],
      knobValues: [null, null, null, null, null, null, null, null],
      lastAction: null,
      decks: [],
    })

    const nullable = normalizeMpkState(
      Schema.decodeUnknownSync(RawMpkState)({
        ok: false,
        devices: null,
        decks: null,
        knobActions: null,
        knobCcs: null,
        knobValues: null,
      }),
    )
    expect(nullable.ok).toBe(false)
    expect(nullable.devices).toEqual([])
    expect(nullable.decks).toEqual([])
    expect(nullable.keysChan).toBeNull()
    expect(nullable.padsChan).toBeNull()
    expect(nullable.keysTarget).toBe(0)
    expect(nullable.padsTarget).toBe(0)
    expect(nullable.knobActions).toEqual([...MPK_DEFAULT_KNOB_ACTIONS])
    expect(nullable.knobCcs).toHaveLength(8)
    expect(nullable.knobValues).toEqual([null, null, null, null, null, null, null, null])
  })

  test("keeps saved channels nullable, rounds/clamps them and ignores legacy deck fields", () => {
    const legacy = normalizeMpkState(
      Schema.decodeUnknownSync(RawMpkState)({ keysDeck: 2, padsDeck: 3 }),
    )
    expect(legacy.keysChan).toBeNull()
    expect(legacy.padsChan).toBeNull()
    expect(legacy.keysTarget).toBe(0)
    expect(legacy.padsTarget).toBe(0)
    expect(legacy).not.toHaveProperty("keysDeck")
    expect(legacy).not.toHaveProperty("padsDeck")

    const rounded = normalizeMpkState(
      Schema.decodeUnknownSync(RawMpkState)({
        keysChan: 7.6,
        padsChan: 0.2,
        keysTarget: 15,
        padsTarget: 16,
      }),
    )
    expect(rounded.keysChan).toBe(8)
    expect(rounded.padsChan).toBe(0)
    expect(rounded.keysTarget).toBe(15)
    expect(rounded.padsTarget).toBe(15)

    const cleared = normalizeMpkState(
      Schema.decodeUnknownSync(RawMpkState)({ keysChan: null, padsChan: null }),
    )
    expect(cleared.keysChan).toBeNull()
    expect(cleared.padsChan).toBeNull()
  })

  test("sanitizes devices, knob actions, cc/value arrays and decks", () => {
    const raw = Schema.decodeUnknownSync(RawMpkState)({
      ok: true,
      devices: [
        { name: " MPK mini play mk3 ", capture: 7.4, zmip: null, kind: "mk3", ccs: [71, 72] },
        {
          name: "   ",
          capture: 2,
          zmip: 9.6,
          kind: "other",
          ccs: [10, 11, 12, 13, 14, 15, 16, 17, 99],
        },
        { name: "MPK mini play", kind: "gen1", ccs: [48, 49, 50, 51, 52, 53, 54] },
      ],
      owned: true,
      keysChan: 42,
      padsChan: -2,
      keysTarget: 19,
      padsTarget: 3.7,
      keysTitle: "  Keys deck  ",
      padsTitle: "   ",
      focusedDeck: 2,
      focusedTitle: " ZynAddSubFX ",
      focusedChan: 17,
      focusedEngine: " ZynAddSubFX ",
      focusedBank: "  ",
      focusedPreset: " Brass ",
      knobActions: ["bogus", "none", "rack9", "rack8"],
      knobCcs: [48, 200, -5, 73.6],
      knobValues: [5, 200, -3, null],
      lastAction: " preset +1 -> Bells ",
      decks: [
        {
          id: 7,
          title: "Keys",
          chan: 19,
          engine: null,
          bank: " ",
          preset: "  Brass  ",
          focused: true,
        },
        { title: "" },
      ],
    })
    const mpk = normalizeMpkState(raw)
    expect(mpk.ok).toBe(true)
    expect(mpk.owned).toBe(true)
    expect(mpk.devices).toEqual([
      {
        name: "MPK mini play mk3",
        capture: 7,
        zmip: null,
        kind: "mk3",
        ccs: [70, 71, 72, 73, 74, 75, 76, 77],
      },
      {
        name: "MPK mini play",
        capture: 2,
        zmip: 10,
        kind: "gen1",
        ccs: [10, 11, 12, 13, 14, 15, 16, 17],
      },
      {
        name: "MPK mini play",
        capture: 2,
        zmip: null,
        kind: "gen1",
        ccs: [48, 49, 50, 51, 52, 53, 54, 55],
      },
    ])
    expect(mpk.keysChan).toBe(15)
    expect(mpk.padsChan).toBe(0)
    expect(mpk.keysTarget).toBe(15)
    expect(mpk.padsTarget).toBe(4)
    expect(mpk.keysTitle).toBe("Keys deck")
    expect(mpk.padsTitle).toBeNull()
    expect(mpk.focusedDeck).toBe(2)
    expect(mpk.focusedTitle).toBe("ZynAddSubFX")
    expect(mpk.focusedChan).toBe(15)
    expect(mpk.focusedEngine).toBe("ZynAddSubFX")
    expect(mpk.focusedBank).toBeNull()
    expect(mpk.focusedPreset).toBe("Brass")
    expect(mpk.knobActions).toEqual([
      "presets",
      "none",
      "rack1",
      "rack8",
      "rack3",
      "rack4",
      "level",
      "balance",
    ])
    expect(mpk.knobCcs).toEqual([48, 127, 0, 74, 74, 75, 76, 77])
    expect(mpk.knobValues).toEqual([5, 127, 0, null, null, null, null, null])
    expect(mpk.lastAction).toBe("preset +1 -> Bells")
    expect(mpk.decks).toEqual([
      {
        id: 7,
        title: "Keys",
        chan: 15,
        engine: "",
        bank: null,
        preset: "Brass",
        focused: true,
      },
      {
        id: 1,
        title: "Deck 1",
        chan: null,
        engine: "",
        bank: null,
        preset: null,
        focused: false,
      },
    ])

    const clamped = normalizeMpkState(
      Schema.decodeUnknownSync(RawMpkState)({
        focusedTitle: "T".repeat(300),
        lastAction: "x".repeat(300),
      }),
    )
    expect(clamped.focusedTitle?.length).toBe(128)
    expect(clamped.lastAction?.length).toBe(128)

    // The monotonic view revision from mpk.rs round-trips as a non-negative int.
    const revised = normalizeMpkState(Schema.decodeUnknownSync(RawMpkState)({ rev: 42.4 }))
    expect(revised.rev).toBe(42)
    expect(normalizeMpkState(Schema.decodeUnknownSync(RawMpkState)({ rev: -3 })).rev).toBe(0)
  })
})

describe("MPK profile update transitions", () => {
  test("poll/action messages mirror state, errors and refresh the box", () => {
    const base = { ...baseModel(), mpk: mpkStateFixture(), mpkError: "old error" }
    const polledMpk = mpkStateFixture({
      lastAction: "preset +1 -> Bells",
      knobValues: [12, null, null, null, null, null, null, null],
    })
    const [polled, pollCmds] = step(base, AppMessage.MpkPolled({ mpk: polledMpk }))
    expect(polled.mpk).toEqual(polledMpk)
    expect(polled.mpk.lastAction).toBe("preset +1 -> Bells")
    expect(polled.mpkError).toBe("old error")
    expect(pollCmds).toEqual([])
    expect(step(base, AppMessage.MpkRefreshFailed({ message: "down" }))).toEqual([base, []])

    const actedMpk = mpkStateFixture({
      focusedDeck: 3,
      focusedTitle: "RipplerX",
      lastAction: "focus -> RipplerX",
    })
    const [acted, actCmds] = step(base, AppMessage.MpkActionCompleted({ mpk: actedMpk }))
    expect(acted.mpk).toEqual(actedMpk)
    expect(acted.mpkError).toBeNull()
    expect(actCmds).toEqual([{ _tag: "RefreshAll", reason: "mpk" }])

    const [failed, failedCmds] = step(acted, AppMessage.MpkActionFailed({ message: "no focused deck" }))
    expect(failed.mpkError).toBe("no focused deck")
    expect(failed.mpk).toBe(acted.mpk)
    expect(failedCmds).toEqual([])
  })

  test("stale MPK polls and action replies are ignored by view revision", () => {
    // The action reply rendered rev 5; a poll from before it carries rev 4.
    const fresh = mpkStateFixture({
      rev: 5,
      focusedDeck: 3,
      focusedTitle: "RipplerX",
      lastAction: "focus -> RipplerX",
    })
    const base = { ...baseModel(), mpk: fresh }
    const stale = mpkStateFixture({
      rev: 4,
      focusedDeck: 2,
      focusedTitle: "ZynAddSubFX",
      lastAction: "older",
    })
    expect(step(base, AppMessage.MpkPolled({ mpk: stale }))).toEqual([base, []])
    expect(step(base, AppMessage.MpkActionCompleted({ mpk: stale }))).toEqual([base, []])

    // Equal and newer revisions apply.
    const sameRev = mpkStateFixture({ rev: 5, lastAction: "poll at the same rev" })
    expect(step(base, AppMessage.MpkPolled({ mpk: sameRev }))[0].mpk).toEqual(sameRev)
    const newer = mpkStateFixture({ rev: 6, lastAction: "focus -> Surge XT" })
    const [acted, actedCmds] = step(base, AppMessage.MpkActionCompleted({ mpk: newer }))
    expect(acted.mpk).toEqual(newer)
    expect(acted.mpkError).toBeNull()
    expect(actedCmds).toEqual([{ _tag: "RefreshAll", reason: "mpk" }])

    // A poll rendered after the action result applies again.
    const [afterAction] = step(
      acted,
      AppMessage.MpkPolled({ mpk: mpkStateFixture({ rev: 7, lastAction: "tick" }) }),
    )
    expect(afterAction.mpk.rev).toBe(7)
    expect(afterAction.mpk.lastAction).toBe("tick")

    // Legacy payloads without a revision (0) are always applied.
    const legacy = mpkStateFixture({ rev: 0, lastAction: "legacy" })
    expect(step(base, AppMessage.MpkPolled({ mpk: legacy }))[0].mpk.lastAction).toBe("legacy")
  })

  test("step buttons emit clamped preset/focus actions and ignore zero", () => {
    const m = { ...baseModel(), mpk: mpkStateFixture() }
    expect(step(m, AppMessage.ClickedMpkPresetStep({ step: -1 }))[1]).toEqual([
      { _tag: "MpkAction", action: { _tag: "Preset", step: -1 } },
    ])
    expect(step(m, AppMessage.ClickedMpkPresetStep({ step: 99 }))[1]).toEqual([
      { _tag: "MpkAction", action: { _tag: "Preset", step: 16 } },
    ])
    expect(step(m, AppMessage.ClickedMpkPresetStep({ step: -99 }))[1]).toEqual([
      { _tag: "MpkAction", action: { _tag: "Preset", step: -16 } },
    ])
    expect(step(m, AppMessage.ClickedMpkFocusStep({ step: 1 }))[1]).toEqual([
      { _tag: "MpkAction", action: { _tag: "Focus", step: 1 } },
    ])
    expect(step(m, AppMessage.ClickedMpkPresetStep({ step: 0 }))).toEqual([m, []])
    expect(step(m, AppMessage.ClickedMpkFocusStep({ step: 0 }))).toEqual([m, []])
  })

  test("routing selects emit Set commands with channels or null and ignore invalid channels", () => {
    const m = { ...baseModel(), mpk: mpkStateFixture() }
    expect(step(m, AppMessage.SelectedMpkKeysChan({ chan: 4 }))[1]).toEqual([
      { _tag: "MpkAction", action: { _tag: "Set", keysChan: 4 } },
    ])
    expect(step(m, AppMessage.SelectedMpkKeysChan({ chan: null }))[1]).toEqual([
      { _tag: "MpkAction", action: { _tag: "Set", keysChan: null } },
    ])
    expect(step(m, AppMessage.SelectedMpkPadsChan({ chan: 3 }))[1]).toEqual([
      { _tag: "MpkAction", action: { _tag: "Set", padsChan: 3 } },
    ])
    expect(step(m, AppMessage.SelectedMpkPadsChan({ chan: null }))[1]).toEqual([
      { _tag: "MpkAction", action: { _tag: "Set", padsChan: null } },
    ])
    for (const chan of [-1, 16, 1.5]) {
      expect(step(m, AppMessage.SelectedMpkKeysChan({ chan }))).toEqual([m, []])
      expect(step(m, AppMessage.SelectedMpkPadsChan({ chan }))).toEqual([m, []])
    }
  })

  test("knob action selects replace only the chosen index and validate input", () => {
    const m = { ...baseModel(), mpk: mpkStateFixture() }
    const [next, cmds] = step(m, AppMessage.SelectedMpkKnobAction({ index: 2, action: "none" }))
    expect(next).toBe(m)
    expect(cmds).toEqual([
      {
        _tag: "MpkAction",
        action: {
          _tag: "Set",
          knobActions: [
            "presets",
            "focusDeck",
            "none",
            "rack2",
            "rack3",
            "rack4",
            "level",
            "balance",
          ],
        },
      },
    ])
    for (const bad of [-1, 8, 1.5]) {
      expect(step(m, AppMessage.SelectedMpkKnobAction({ index: bad, action: "none" }))).toEqual([
        m,
        [],
      ])
    }
    expect(
      step(m, AppMessage.SelectedMpkKnobAction({ index: 0, action: "bogus" as MpkKnobAction })),
    ).toEqual([m, []])
  })
})

describe("MPK device integration", () => {
  test("detects MPK names and opens the profile overlay without route fetches", () => {
    expect(isMpkName("MPK mini play")).toBe(true)
    expect(isMpkName("MPK mini play mk3")).toBe(true)
    expect(isMpkName("MPK mini play MIDI 1")).toBe(true)
    expect(isMpkName("MPK mini mk3")).toBe(false)
    expect(isMpkName("Launchpad X LPX DAW")).toBe(false)
    expect(isMpkName("LPK25 MIDI 1")).toBe(false)

    const m = baseModel()
    const [info, infoCmds] = step(m, AppMessage.ClickedDeviceChip({ name: "MPK mini play MIDI 1" }))
    expect(info.browserOverlay).toEqual({ _tag: "DeviceInfo", name: "MPK mini play MIDI 1" })
    expect(infoCmds).toEqual([])

    const compactBase: AppModel = {
      ...m,
      viewport: { width: 390, height: 844 },
      location: { hash: "#/more", historySheet: null, from: null },
    }
    const [devices] = step(compactBase, AppMessage.ClickedMoreItem({ page: "devices" }))
    const [dev, devCmds] = step(devices, AppMessage.ClickedMoreDevice({ name: "MPK mini play" }))
    expect(dev.location.hash).toBe("#/more/device/MPK%20mini%20play")
    expect(dev.routes._tag).toBe("Idle")
    expect(tags(devCmds)).toEqual(["HistoryPush"])

    // Popstate navigation into the MPK device page also skips the route fetch.
    const [routed, routedCmds] = step(compactBase, AppMessage.PlatformHistoryChanged({
      snapshot: {
        hash: "#/more/device/MPK%20mini%20play",
        historySheet: null,
        from: "#/more/devices",
      },
    }))
    expect(routed.routes._tag).toBe("Idle")
    expect(tags(routedCmds)).not.toContain("FetchRoutes")

    // A state poll on the MPK device page (ensureResources) skips it too.
    const { state } = bootstrappedMsg()
    if (state === null) throw new Error("fixture state")
    const [polled, pollCmds] = step(routed, AppMessage.StatePolled({ state }))
    expect(polled.routes._tag).toBe("Idle")
    expect(tags(pollCmds)).not.toContain("FetchRoutes")
  })

  test("the backup allowlist includes webui-mpk.json and the recovery snapshot", () => {
    expect(BACKUP_FILES).toContain("webui-mpk.json")
    expect(BACKUP_FILES).toContain("webui-deck-recovery.zss")
    expect(BACKUP_FILES.indexOf("webui-deck-recovery.zss")).toBe(
      BACKUP_FILES.indexOf("webui-decks.json") + 1,
    )
  })
})

describe("MPK profile panel view", () => {
  const renderProfile = (
    model: AppModel,
    messages: AppMessage[] = [],
  ) =>
    harness(
      model,
      (h, m) => h.div.children(...(mpkProfileBody(h, m) as never[])),
      messages,
    )

  test("renders device, focused deck, routing, 8 knob selects and reference notes", async () => {
    const model: AppModel = {
      ...baseModel(),
      mpk: mpkStateFixture({
        knobValues: [12, null, null, null, null, null, null, null],
        lastAction: "preset +1 -> Bells",
      }),
      mpkError: "no focused deck",
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* HtmlScene.make(renderProfile(model), {})
          s.expect(Locator.attr("id", "mpk-keys-deck")).toExist()
          s.expect(Locator.attr("id", "mpk-keys-deck")).toHaveValue("follow")
          s.expect(Locator.attr("id", "mpk-pads-deck")).toExist()
          s.expect(Locator.attr("id", "mpk-pads-deck")).toHaveValue("follow")
          const keysOptions = s.all(
            Locator.inside(Locator.attr("id", "mpk-keys-deck"), Locator.tag("option")),
          )
          expect(keysOptions.map((o) => Locator.textOf(o))).toEqual([
            "Follow focused deck",
            "ZynAddSubFX (ch 0)",
            "RipplerX (ch 1)",
            "Drums (ch 9)",
          ])
          const padsOptions = s.all(
            Locator.inside(Locator.attr("id", "mpk-pads-deck"), Locator.tag("option")),
          )
          expect(padsOptions.map((o) => Locator.textOf(o))).toEqual([
            "Follow keys",
            "ZynAddSubFX (ch 0)",
            "RipplerX (ch 1)",
            "Drums (ch 9)",
          ])
          s
            .expect(Locator.attr("id", "mpk-targets"))
            .toHaveText("keys → ZynAddSubFX · pads → ZynAddSubFX")
          s.expect(Locator.attr("id", "mpk-deck")).toHaveText("ZynAddSubFX · ch 0")
          s.expect(Locator.attr("id", "mpk-preset")).toHaveText("ZynAddSubFX · Brass")
          s.expect(Locator.attr("id", "mpk-last-action")).toHaveText(/preset \+1 -> Bells/)
          s.expect(Locator.attr("id", "mpk-error")).toHaveText("no focused deck")
          expect(s.all(Locator.className("snap-warn")).length).toBe(1)

          for (let i = 0; i < 8; i++) {
            const action = MPK_DEFAULT_KNOB_ACTIONS[i]
            if (action === undefined) throw new Error("fixture action")
            s.expect(Locator.attr("id", `mpk-knob-${i}`)).toHaveValue(action)
          }
          expect(s.all(Locator.attr("id", /^mpk-knob-/)).length).toBe(8)
          const actionOptions = s.all(
            Locator.inside(Locator.attr("id", "mpk-knob-0"), Locator.tag("option")),
          )
          expect(actionOptions.map((o) => Locator.textOf(o))).toEqual([
            "none — pass through",
            "presets — select sound on focused deck",
            "focusDeck — select focused deck",
            "rack 1 — focused synth param 1",
            "rack 2 — focused synth param 2",
            "rack 3 — focused synth param 3",
            "rack 4 — focused synth param 4",
            "rack 5 — focused synth param 5",
            "rack 6 — focused synth param 6",
            "rack 7 — focused synth param 7",
            "rack 8 — focused synth param 8",
            "level — focused deck volume",
            "balance — focused deck pan",
          ])
          expect(MPK_KNOB_ACTIONS.length).toBe(actionOptions.length)

          for (const id of ["mpk-prev-deck", "mpk-next-deck", "mpk-prev-preset", "mpk-next-preset"]) {
            const button = s.get(Locator.attr("id", id))
            expect(attrsOf(button).disabled).toBeUndefined()
            expect(attrsOf(button).title).toContain("Knob A")
          }

          const cardsText = s
            .all(Locator.className("lp-card"))
            .map((card) => Locator.textOf(card))
            .join("\n")
          expect(cardsText).toContain("MPK mini play · capture 3 · gen1")
          expect(cardsText).toContain("Rust hardware profile owns this device")
          expect(cardsText).toContain("Owned: yes")
          expect(cardsText).toContain("Selector Knob")
          expect(cardsText).toContain("Internal Sounds OFF")
          expect(cardsText).toContain("Arpeggiator")
          expect(cardsText).toContain("Pad Bank A/B notes are forwarded unchanged")
          expect(cardsText).toContain("A1 is the default sound/instrument selector knob")
        }),
      ),
    )
  })

  test("controls emit the MPK UI messages", async () => {
    const messages: AppMessage[] = []
    const model: AppModel = { ...baseModel(), mpk: mpkStateFixture() }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* HtmlScene.make(renderProfile(model, messages), {})
          s.click(Locator.attr("id", "mpk-prev-deck"))
          s.click(Locator.attr("id", "mpk-next-preset"))
          s.change(Locator.attr("id", "mpk-keys-deck"), "chan:9")
          s.change(Locator.attr("id", "mpk-pads-deck"), "follow")
          s.change(Locator.attr("id", "mpk-knob-3"), "level")
          expect(messages).toEqual([
            AppMessage.ClickedMpkFocusStep({ step: -1 }),
            AppMessage.ClickedMpkPresetStep({ step: 1 }),
            AppMessage.SelectedMpkKeysChan({ chan: 9 }),
            AppMessage.SelectedMpkPadsChan({ chan: null }),
            AppMessage.SelectedMpkKnobAction({ index: 3, action: "level" }),
          ])
        }),
      ),
    )
  })

  test("routing selects ignore malformed or out-of-range channel values", async () => {
    const messages: AppMessage[] = []
    const model: AppModel = { ...baseModel(), mpk: mpkStateFixture() }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* HtmlScene.make(renderProfile(model, messages), {})
          s.change(Locator.attr("id", "mpk-keys-deck"), "deck:4").expectIgnored()
          s.change(Locator.attr("id", "mpk-keys-deck"), "chan:16").expectIgnored()
          s.change(Locator.attr("id", "mpk-pads-deck"), "chan:-1").expectIgnored()
          s.change(Locator.attr("id", "mpk-pads-deck"), "chan:").expectIgnored()
          expect(messages).toEqual([])
        }),
      ),
    )
  })

  test("routing selects show saved channels, fallback options and dedupe decks by channel", async () => {
    const decks = [
      {
        id: 2,
        title: "ZynAddSubFX",
        chan: 0,
        engine: "ZynAddSubFX",
        bank: null,
        preset: "Brass",
        focused: true,
      },
      {
        id: 3,
        title: "RipplerX",
        chan: 1,
        engine: "RipplerX",
        bank: null,
        preset: "Bells",
        focused: false,
      },
      {
        id: 4,
        title: "Duplicate",
        chan: 1,
        engine: "RipplerX",
        bank: null,
        preset: null,
        focused: false,
      },
      {
        id: 5,
        title: "Drums",
        chan: 9,
        engine: "FluidSynth",
        bank: null,
        preset: "Kit",
        focused: false,
      },
      {
        id: 6,
        title: "No channel",
        chan: null,
        engine: "FluidSynth",
        bank: null,
        preset: null,
        focused: false,
      },
    ]
    const saved: AppModel = {
      ...baseModel(),
      mpk: mpkStateFixture({
        decks,
        keysChan: 9,
        padsChan: 5,
        keysTarget: 9,
        padsTarget: 5,
        keysTitle: "Drums",
        padsTitle: null,
      }),
    }
    const missingKeys: AppModel = {
      ...baseModel(),
      mpk: mpkStateFixture({
        decks,
        keysChan: 12,
        padsChan: null,
        keysTarget: 12,
        padsTarget: 0,
        keysTitle: null,
        padsTitle: "ZynAddSubFX",
      }),
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* HtmlScene.make(renderProfile(saved), {})
          s.expect(Locator.attr("id", "mpk-keys-deck")).toHaveValue("chan:9")
          s.expect(Locator.attr("id", "mpk-pads-deck")).toHaveValue("chan:5")
          const keysOptions = s.all(
            Locator.inside(Locator.attr("id", "mpk-keys-deck"), Locator.tag("option")),
          )
          expect(keysOptions.map((o) => Locator.textOf(o))).toEqual([
            "Follow focused deck",
            "ZynAddSubFX (ch 0)",
            "RipplerX (ch 1)",
            "Drums (ch 9)",
          ])
          expect(keysOptions.map((o) => propsOf(o).selected)).toEqual([
            false,
            false,
            false,
            true,
          ])
          const padsOptions = s.all(
            Locator.inside(Locator.attr("id", "mpk-pads-deck"), Locator.tag("option")),
          )
          expect(padsOptions.map((o) => Locator.textOf(o))).toEqual([
            "Follow keys",
            "channel 5 (no deck)",
            "ZynAddSubFX (ch 0)",
            "RipplerX (ch 1)",
            "Drums (ch 9)",
          ])
          expect(padsOptions.map((o) => propsOf(o).selected)).toEqual([
            false,
            true,
            false,
            false,
            false,
          ])
          s
            .expect(Locator.attr("id", "mpk-targets"))
            .toHaveText("keys → Drums · pads → ch 5")

          const m = yield* HtmlScene.make(renderProfile(missingKeys), {})
          m.expect(Locator.attr("id", "mpk-keys-deck")).toHaveValue("chan:12")
          const missingKeysOptions = m.all(
            Locator.inside(Locator.attr("id", "mpk-keys-deck"), Locator.tag("option")),
          )
          expect(missingKeysOptions.map((o) => Locator.textOf(o))).toEqual([
            "Follow focused deck",
            "channel 12 (no deck)",
            "ZynAddSubFX (ch 0)",
            "RipplerX (ch 1)",
            "Drums (ch 9)",
          ])
          expect(missingKeysOptions.map((o) => propsOf(o).selected)).toEqual([
            false,
            true,
            false,
            false,
            false,
          ])
          m
            .expect(Locator.attr("id", "mpk-targets"))
            .toHaveText("keys → ch 12 · pads → ZynAddSubFX")
        }),
      ),
    )
  })

  test("warning and disabled states when disconnected or without a focused deck", async () => {
    const disconnected: AppModel = {
      ...baseModel(),
      mpk: mpkStateFixture({ devices: [], owned: false }),
    }
    const noFocus: AppModel = {
      ...baseModel(),
      mpk: mpkStateFixture({
        devices: [],
        owned: false,
        focusedDeck: null,
        focusedTitle: null,
        focusedChan: null,
        focusedEngine: null,
        focusedBank: null,
        focusedPreset: null,
      }),
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const s = yield* HtmlScene.make(renderProfile(disconnected), {})
          const text = s
            .all(Locator.className("lp-card"))
            .map((card) => Locator.textOf(card))
            .join("\n")
          expect(text).toContain("No MPK mini play detected on USB")
          expect(text).toContain("Plug in your Akai MPK mini play")
          // Settings stay editable while disconnected.
          s.expect(Locator.attr("id", "mpk-keys-deck")).toExist()
          s.expect(Locator.attr("id", "mpk-knob-0")).toExist()

          const noFocusedScene = yield* HtmlScene.make(renderProfile(noFocus), {})
          noFocusedScene.expect(Locator.attr("id", "mpk-deck")).toHaveText("no focused deck")
          noFocusedScene.expect(Locator.attr("id", "mpk-preset")).toHaveText("no focused deck")
          for (const id of [
            "mpk-prev-deck",
            "mpk-next-deck",
            "mpk-prev-preset",
            "mpk-next-preset",
          ]) {
            const button = noFocusedScene.query(Locator.attr("id", id))
            expect(attrsOf(button).disabled).toBe("")
          }
        }),
      ),
    )
  })

  test("compact device page and desktop device dialog share the profile panel", async () => {
    const devicesModel: AppModel = {
      ...mpkDevicesModel(),
      viewport: { width: 390, height: 844 },
      location: { hash: "#/more/devices", historySheet: null, from: "#/more" },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const list = yield* HtmlScene.make(
            harness(devicesModel, (h, m) => moreNode(h, m)),
            {},
          )
          const items = list.all(Locator.className("m-more-item")).map((n) => Locator.textOf(n))
          expect(
            items.some((t) => t.includes("MPK mini play — keys, pads and knobs; A1 selects sounds")),
          ).toBe(true)

          const pageModel: AppModel = {
            ...devicesModel,
            location: {
              hash: "#/more/device/MPK%20mini%20play",
              historySheet: null,
              from: "#/more/devices",
            },
          }
          const page = yield* HtmlScene.make(harness(pageModel, (h, m) => moreNode(h, m)), {})
          page.expect(Locator.attr("id", "mpk-keys-deck")).toExist()
          page.expect(Locator.attr("id", "mpk-knob-0")).toExist()
          expect(
            page
              .all(Locator.className("lp-card"))
              .map((card) => Locator.textOf(card))
              .join("\n"),
          ).toContain("Selector Knob")

          const overlayModel: AppModel = {
            ...mpkDevicesModel(),
            browserOverlay: { _tag: "DeviceInfo", name: "MPK mini play" },
          }
          const overlay = yield* HtmlScene.make(
            harness(overlayModel, (h, m) => browserOverlayNode(h, m)),
            {},
          )
          overlay.expectMount(ModalFocusMount({}))
          overlay.expect(Locator.attr("id", "browser-overlay-title")).toHaveText("MPK mini play")
          overlay
            .expect(
              Locator.inside(
                Locator.className("browser-list"),
                Locator.attr("id", "mpk-keys-deck"),
              ),
            )
            .toExist()
          overlay
            .expect(
              Locator.inside(
                Locator.className("browser-list"),
                Locator.attr("id", "mpk-knob-7"),
              ),
            )
            .toExist()
          expect(overlay.all(Locator.className("lp-card")).length).toBe(5)

          // The Launchpad device dialog keeps its info text (not the MPK panel).
          const lpOverlayModel: AppModel = {
            ...baseModel(),
            browserOverlay: { _tag: "DeviceInfo", name: "Launchpad X LPX DAW" },
          }
          const lpOverlay = yield* HtmlScene.make(
            harness(lpOverlayModel, (h, m) => browserOverlayNode(h, m)),
            {},
          )
          lpOverlay.expectMount(ModalFocusMount({}))
          lpOverlay
            .expect(Locator.className("hint"))
            .toHaveText(/Owned by the Rust Launchpad surface/)
          expect(lpOverlay.query(Locator.attr("id", "mpk-keys-deck"))).toBeUndefined()
        }),
      ),
    )
  })
})
