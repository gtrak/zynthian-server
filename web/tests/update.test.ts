import { describe, expect, test } from "bun:test"
import { DEFAULT_PROPS, EMPTY_MODEL, EMPTY_STATS, type AppModel, type MonitorState } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { makeLpSet, type CoreCmd } from "../domain/commands.js"
import { update } from "../core/update.js"
import { keyDownMessage } from "../core/shortcuts.js"
import { decksOf } from "../core/decks.js"
import { applySeqState, laneOr, seqLaneNotes } from "../core/sequencer.js"
import { hitSurface, padCenter, padGeom, topCenter } from "../core/canvas.js"
import { mtabOfModel } from "../core/selectors.js"
import { baseModel, bootstrappedMsg, deck, seqRecordStatusFixture, seqScenesFixture, seqStateFixture } from "./fixtures.js"

const tags = (cmds: ReadonlyArray<CoreCmd>) => cmds.map((c) => c._tag)
const step = (m: AppModel, msg: AppMessage) => update(m, msg)
const compact = (m: AppModel, hash = "#/play"): AppModel => ({
  ...m,
  viewport: { width: 390, height: 844 },
  location: { ...m.location, hash },
})
const onState = (): MonitorState => ({
  _tag: "On",
  stats: { ...EMPTY_STATS, bufferMs: 20, targetMs: 20 },
  baseLatencyMs: 10,
  deviceLatencyMs: 30,
})

describe("bootstrap and polling", () => {
  test("Bootstrapped applies state, lp, seq, outputs and starts resource loaders", () => {
    const empty = compact(EMPTY_MODEL(DEFAULT_PROPS), "#/sound/presets")
    const [m, cmds] = step(empty, bootstrappedMsg())
    expect(m.z.chains.length).toBe(4)
    expect(m.focusDeckId).toBe(2)
    expect(m.seq.loaded).toBe(true)
    expect(m.lp.programmer).toBe(true)
    expect(m.audioOutputs._tag).toBe("Ready")
    expect(tags(cmds)).toContain("ControlFollow")
    expect(tags(cmds)).toContain("LoadSoundPresets")
    const load = cmds.find((c): c is Extract<CoreCmd, { _tag: "LoadSoundPresets" }> => c._tag === "LoadSoundPresets")
    expect(load).toMatchObject({ deckId: 2, synthName: "ZynAddSubFX" })
    expect(m.sound.presets._tag).toBe("Loading")
  })

  test("StatePolled reconciles focus and resets sound when the focused deck disappears", () => {
    const m = baseModel()
    const state = {
      midiSlot: "ZynMidiRouter:dev3_in",
      audioListeners: 0,
      devices: m.bridgeDevices,
      ports: [],
      zynthian: {
        chains: [deck(0, "Main", null, null, null), deck(3, "RipplerX", 1, "RipplerX", "Bells")],
        devices: [],
        ts: 0,
        activeChainId: null,
      },
    }
    const [m2] = step(m, AppMessage.StatePolled({ state }))
    expect(m2.focusDeckId).toBe(3)
    expect(m2.selectedProcId).toBeNull()
    expect(m2.sound.presets._tag).toBe("Idle")
    expect(m2.sound.engineMode).toBe("presets")
  })

  test("StatePollFailed sets unreachable status and a later poll clears it", () => {
    const m = { ...baseModel(), midiConnected: true }
    const [bad] = step(m, AppMessage.StatePollFailed({ message: "down" }))
    expect(bad.status).toEqual({ text: "box unreachable", tone: "err" })
    const { state } = bootstrappedMsg()
    if (state === null) throw new Error("fixture state")
    const [ok] = step(bad, AppMessage.StatePolled({ state }))
    expect(ok.status).toEqual({ text: "ready", tone: "ok" })
  })

  test("LpActionCompleted mirrors state and refreshes backend; failures are harmless", () => {
    const m = baseModel()
    const lp = { ...m.lp, padMode: "notes" as const, root: 3, octave: 60 }
    const [m2, cmds] = step(m, AppMessage.LpActionCompleted({ state: lp }))
    expect(m2.lp.padMode).toBe("notes")
    expect(m2.lp.root).toBe(3)
    expect(cmds).toEqual([{ _tag: "RefreshAll", reason: "lp" }])
    expect(step(m, AppMessage.LpActionFailed({ message: "x" }))).toEqual([m, []])
    expect(step(m, AppMessage.LpRefreshFailed({ message: "x" }))).toEqual([m, []])
  })

  test("BackendRefreshed applies partial results and respects seq pending", () => {
    const m = { ...baseModel(), seq: { ...baseModel().seq, pending: 2 } }
    const state = bootstrappedMsg().state
    if (state === null) throw new Error("fixture state")
    const seq = seqStateFixture()
    const lp = { ...m.lp, padMode: "roll" as const }
    const [m2, cmds] = step(m, AppMessage.BackendRefreshed({ reason: "lp", state, seq, lp }))
    expect(m2.z.chains.length).toBe(4)
    expect(m2.lp.padMode).toBe("roll")
    expect(m2.seq.loaded).toBe(false) // pending guard
    expect(cmds).toEqual([])
  })

  test("MIDI connection/tap and platform events update model", () => {
    const m = baseModel()
    const [ready] = step(m, AppMessage.MidiConnectionChanged({ connected: true }))
    expect(ready.status).toEqual({ text: "ready", tone: "ok" })
    expect(ready.midiConnected).toBe(true)
    const [lost] = step(ready, AppMessage.MidiConnectionChanged({ connected: false }))
    expect(lost.status).toEqual({ text: "midi lost — reconnecting", tone: "err" })
    const [tapOn] = step(m, AppMessage.MidiTapReceived({ dev: 1, bytes: [0x90, 60, 100] }))
    expect(tapOn.keyboard.activeHw).toEqual([60])
    const [tapOff] = step(tapOn, AppMessage.MidiTapReceived({ dev: 1, bytes: [0x80, 60, 0] }))
    expect(tapOff.keyboard.activeHw).toEqual([])
    const [muted] = step(m, AppMessage.MidiTapReceived({ dev: 1, bytes: [0xb0, 60, 127] }))
    expect(muted.keyboard.activeHw).toEqual([60])
    expect(step(m, AppMessage.MidiTapReceived({ dev: 1, bytes: [0xc0, 1] }))).toEqual([m, []])
    const [fs] = step(m, AppMessage.FullscreenChanged({ active: true }))
    expect(fs.fullscreen).toBe(true)
    const [fsFail] = step(m, AppMessage.FullscreenFailed({ message: "no fullscreen" }))
    expect(fsFail.status.tone).toBe("err")
    expect(step(m, AppMessage.AudioDevicesChanged())).toEqual([m, [{ _tag: "LoadAudioOutputs" }]])
    const [vnc] = step(m, AppMessage.VncStatusChanged({ status: { _tag: "Failed", message: "x" } }))
    expect(vnc.vnc._tag).toBe("Failed")
  })
})

describe("monitor state machine", () => {
  test("toggle start/stop is driven by service events", () => {
    const m = baseModel()
    const [starting, cmds] = step(m, AppMessage.ClickedMonitorToggle())
    expect(starting.monitorState._tag).toBe("Starting")
    expect(cmds).toEqual([{ _tag: "MonitorStart", mode: "auto", sinkId: "" }])
    // A second click during startup requests stop but never lies about being off.
    const [stopping, cmds2] = step(starting, AppMessage.ClickedMonitorToggle())
    expect(stopping.monitorState._tag).toBe("Starting")
    expect(cmds2).toEqual([{ _tag: "MonitorStop" }])
    const [on] = step(stopping, AppMessage.MonitorStateChanged({ state: onState() }))
    expect(on.monitorState._tag).toBe("On")
    const [off, stopCmd] = step(on, AppMessage.ClickedMonitorToggle())
    expect(off.monitorState._tag).toBe("On") // still on until service confirms Off
    expect(stopCmd).toEqual([{ _tag: "MonitorStop" }])
    const [reallyOff] = step(off, AppMessage.MonitorStateChanged({ state: { _tag: "Off" } }))
    expect(reallyOff.monitorState._tag).toBe("Off")
  })
  test("mode and sink selection apply + persist", () => {
    const m = baseModel()
    const [m2, c1] = step(m, AppMessage.SelectedMonitorMode({ mode: "safe" }))
    expect(m2.monitorMode).toBe("safe")
    expect(tags(c1)).toEqual(["MonitorSetMode", "SavePref"])
    const [m3, c2] = step(m, AppMessage.SelectedMonitorSink({ sinkId: "speaker" }))
    expect(m3.monitorSink).toBe("speaker")
    expect(c2[0]).toEqual({ _tag: "MonitorSetSink", sinkId: "speaker" })
    expect(c2[1]).toEqual({ _tag: "SavePref", key: "monitorSink", value: "speaker" })
  })
})

describe("surface, canvas pointers and shortcuts", () => {
  test("switching surface releases notes, persists and refreshes lp for pads", () => {
    const base = baseModel()
    const [held] = step(base, AppMessage.ShortcutKeyDown({ key: "a", semitone: 0 }))
    expect(held.keyboard.activeUi).toEqual([48])
    const [pads, cmds] = step(held, AppMessage.ClickedSurface({ surface: "pads" }))
    expect(pads.surface).toBe("pads")
    expect(pads.keyboard.activeUi).toEqual([])
    expect(tags(cmds)).toEqual(["MidiSynth", "SavePref", "FetchLp"])
    expect(cmds[0]).toEqual({ _tag: "MidiSynth", bytes: [0x80, 48, 0] })
    expect(step(base, AppMessage.ClickedSurface({ surface: "keys" }))).toEqual([base, []])
  })

  test("octave shift releases notes, clamps and persists", () => {
    const base = baseModel()
    const [m, cmds] = step(base, AppMessage.ClickedOctaveShift({ delta: 12 }))
    expect(m.octave).toBe(60)
    expect(tags(cmds)).toEqual(["SavePref"])
    expect(cmds[0]).toEqual({ _tag: "SavePref", key: "octave", value: "60" })
    const [low] = step({ ...base, octave: 12 }, AppMessage.ClickedOctaveShift({ delta: -12 }))
    expect(low.octave).toBe(12)
    const [high] = step({ ...base, octave: 96 }, AppMessage.ShortcutOctaveShift({ delta: 12 }))
    expect(high.octave).toBe(96)
  })

  test("canvas pad pointers emit LpAction on/off and border buttons", () => {
    const m: AppModel = { ...compact(baseModel()), surface: "pads", canvas: { width: 1000, height: 400 } }
    const geom = padGeom(1000, 400)
    const c = padCenter(geom, 9)
    const [down, c1] = step(m, AppMessage.CanvasPointerDown({ pointerId: 1, x: c.x + c.s / 2, y: c.y + c.s / 2 }))
    expect(down.keyboard.pointers[0]?.target).toEqual({ _tag: "Pad", index: 9 })
    expect(c1).toEqual([{ _tag: "LpAction", action: { _tag: "Pad", i: 9, on: true, vel: 100 } }])
    const [up, c2] = step(down, AppMessage.CanvasPointerUp({ pointerId: 1 }))
    expect(up.keyboard.pointers).toEqual([])
    expect(c2).toEqual([{ _tag: "LpAction", action: { _tag: "Pad", i: 9, on: false, vel: 0 } }])
    const top = topCenter(geom, 5)
    expect(step(m, AppMessage.CanvasPointerDown({ pointerId: 2, x: top.cx, y: top.cy }))[1]).toEqual([
      { _tag: "LpAction", action: { _tag: "Top", t: 5 } },
    ])
    // No pointer was stored for a border press.
    expect(step(m, AppMessage.CanvasPointerUp({ pointerId: 2 }))).toEqual([m, []])
    const geomK = hitSurface("keys", 48, { width: 1000, height: 400 }, -50, -50)
    expect(geomK).toEqual({ _tag: "None" })
  })

  test("canvas key press, glissando and release send MIDI", () => {
    const m: AppModel = { ...baseModel(), canvas: { width: 1000, height: 400 } }
    const [down, c1] = step(m, AppMessage.CanvasPointerDown({ pointerId: 1, x: 5, y: 300 }))
    expect(down.keyboard.activeUi).toEqual([48])
    expect(c1[0]?._tag).toBe("MidiSynth")
    if (c1[0]?._tag === "MidiSynth") {
      expect(c1[0].bytes[0]).toBe(0x90)
      expect(c1[0].bytes[1]).toBe(48)
    }
    // move to the key around x=200: computes a new note and releases the old
    const [moved, c2] = step(down, AppMessage.CanvasPointerMove({ pointerId: 1, x: 200, y: 250 }))
    expect(c2.length).toBe(2)
    expect(c2[0]).toMatchObject({ _tag: "MidiSynth", bytes: [0x80, 48, 0] })
    expect(moved.keyboard.activeUi.length).toBe(1)
    const active = moved.keyboard.activeUi[0] ?? 0
    expect(active).not.toBe(48)
    const [up, c3] = step(moved, AppMessage.CanvasPointerUp({ pointerId: 1 }))
    expect(up.keyboard.activeUi).toEqual([])
    expect(c3[0]).toMatchObject({ _tag: "MidiSynth", bytes: [0x80, active, 0] })
    // moving without a pointer or on pads is a no-op
    expect(step(m, AppMessage.CanvasPointerMove({ pointerId: 9, x: 100, y: 100 }))).toEqual([m, []])
    const pad = { ...m, surface: "pads" as const, keyboard: { ...m.keyboard, pointers: [{ pointerId: 1, target: { _tag: "Pad" as const, index: 0 } }] } }
    expect(step(pad, AppMessage.CanvasPointerMove({ pointerId: 1, x: 100, y: 100 }))).toEqual([pad, []])
  })

  test("computer keyboard notes, hold dedupe and release", () => {
    const base = baseModel()
    const [down, c1] = step(base, AppMessage.ShortcutKeyDown({ key: "a", semitone: 0 }))
    expect(down.keyboard.heldKeys).toEqual(["a"])
    expect(down.keyboard.activeUi).toEqual([48])
    expect(c1).toEqual([{ _tag: "MidiSynth", bytes: [0x90, 48, 100] }])
    // duplicated down ignored by update too
    expect(step(down, AppMessage.ShortcutKeyDown({ key: "a", semitone: 0 }))).toEqual([down, []])
    const [up, c2] = step(down, AppMessage.ShortcutKeyUp({ key: "a" }))
    expect(up.keyboard.heldKeys).toEqual([])
    expect(up.keyboard.activeUi).toEqual([])
    expect(c2).toEqual([{ _tag: "MidiSynth", bytes: [0x80, 48, 0] }])
    expect(step(up, AppMessage.ShortcutKeyUp({ key: "a" }))).toEqual([up, []])
    // high semitone keys still play within the 2.5-octave keyboard range
    const [high, c3] = step({ ...base, octave: 72 }, AppMessage.ShortcutKeyDown({ key: "p", semitone: 15 }))
    expect(high.keyboard.heldKeys).toEqual(["p"])
    expect(high.keyboard.activeUi).toEqual([87])
    expect(c3).toEqual([{ _tag: "MidiSynth", bytes: [0x90, 87, 100] }])
  })

  test("panic and window blur release all UI notes", () => {
    const [held] = step(baseModel(), AppMessage.ShortcutKeyDown({ key: "a", semitone: 0 }))
    const [blurred, c1] = step(held, AppMessage.WindowBlurred())
    expect(blurred.keyboard.activeUi).toEqual([])
    expect(blurred.keyboard.heldKeys).toEqual([])
    expect(c1).toEqual([{ _tag: "MidiSynth", bytes: [0x80, 48, 0] }])
    const [panicked, c2] = step(held, AppMessage.ClickedPanicButton())
    expect(panicked.keyboard.activeUi).toEqual([])
    expect(tags(c2)).toEqual(["MidiPanic", "MidiSynth"])
  })

  test("pad controls build Lp set commands; pad mode also switches surface", () => {
    const m = baseModel()
    expect(step(m, AppMessage.SelectedPadMixFn({ mixFn: "volume" }))[1]).toEqual([
      { _tag: "LpAction", action: { _tag: "Set", padMode: null, mixFn: "volume", armedChan: null, armedDeck: null, root: null, scale: null, octave: null, padPage: null, rollBase: null, setlistPage: null } },
    ])
    expect(step(m, AppMessage.SelectedPadRoot({ root: 5 }))[1][0]).toMatchObject({ _tag: "LpAction", action: { _tag: "Set", root: 5 } })
    expect(step(m, AppMessage.SelectedPadScale({ scale: "major" }))[1][0]).toMatchObject({ _tag: "LpAction", action: { _tag: "Set", scale: "major" } })
    expect(step(m, AppMessage.ClickedPadNav({ top: 0 }))[1]).toEqual([{ _tag: "LpAction", action: { _tag: "Top", t: 0 } }])
    const [mode, cmds] = step(baseModel(), AppMessage.SelectedPadMode({ padMode: "roll" }))
    expect(mode.surface).toBe("pads")
    expect(tags(cmds)).toContain("FetchLp")
    expect(cmds[cmds.length - 1]).toMatchObject({ _tag: "LpAction", action: { _tag: "Set", padMode: "roll" } })
    expect(step(baseModel(), AppMessage.ShortcutTogglePadMode())).toEqual([baseModel(), []])
    const padM = { ...baseModel(), surface: "pads" as const }
    expect(step(padM, AppMessage.ShortcutTogglePadMode())[1][0]).toMatchObject({ _tag: "LpAction", action: { _tag: "Set", padMode: "roll" } })
    expect(step({ ...padM, lp: { ...padM.lp, padMode: "roll" } }, AppMessage.ShortcutTogglePadMode())[1][0]).toMatchObject({ _tag: "LpAction", action: { _tag: "Set", padMode: "notes" } })
    const [setlistMode, setlistCmds] = step(baseModel(), AppMessage.SelectedPadMode({ padMode: "setlist" }))
    expect(setlistMode.surface).toBe("pads")
    expect(setlistCmds[setlistCmds.length - 1]).toMatchObject({ _tag: "LpAction", action: { _tag: "Set", padMode: "setlist" } })
    expect(step(padM, AppMessage.RequestedLpAction({ action: makeLpSet({ setlistPage: 1 }) }))[1][0]).toMatchObject({ _tag: "LpAction", action: { _tag: "Set", setlistPage: 1 } })
  })
})

describe("compact navigation and history", () => {
  test("tab navigation pushes history and loads sound presets", () => {
    const m = compact(baseModel())
    const [sound, cmds] = step(m, AppMessage.ClickedNavTab({ tab: "sound" }))
    expect(sound.location).toEqual({ hash: "#/sound/presets", historySheet: null, from: "#/play" })
    expect(tags(cmds)).toEqual(["HistoryPush", "LoadSoundPresets", "FetchFavorites"])
    expect(sound.sound.presets._tag).toBe("Loading")
    // same tab/route is a no-op
    expect(step(sound, AppMessage.ClickedNavTab({ tab: "sound" }))).toEqual([sound, []])
  })

  test("sound subtab replaces history state with {app:true} (no from)", () => {
    const m = compact(baseModel(), "#/sound/presets")
    const [m2, cmds] = step(m, AppMessage.ClickedSoundSubTab({ tab: "fx" }))
    expect(m2.location).toEqual({ hash: "#/sound/fx", historySheet: null, from: null })
    expect(cmds[0]).toEqual({ _tag: "HistoryReplace", hash: "#/sound/fx", sameUrl: false, historySheet: null, from: null })
  })

  test("sheet open pushes same-URL history, close goes back", () => {
    const m = compact(baseModel())
    const [open, c1] = step(m, AppMessage.ClickedDeckPill())
    expect(open.sheet._tag).toBe("Decks")
    expect(open.location.historySheet).toBe("decks")
    expect(c1).toEqual([{ _tag: "HistoryPush", hash: "#/play", sameUrl: true, historySheet: "decks", from: null }])
    const [closed, c2] = step(open, AppMessage.ClickedSheetClose())
    expect(closed.sheet._tag).toBe("Closed")
    expect(c2).toEqual([{ _tag: "HistoryBack" }])
    const [byBack] = step(open, AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/play", historySheet: null, from: null } }))
    expect(byBack.sheet._tag).toBe("Closed")
    expect(byBack.location.historySheet).toBeNull()
  })

  test("scrim, escape and monitor/LP help sheets", () => {
    const m = compact(baseModel())
    expect(step(m, AppMessage.ClickedMonitorPill())[0].sheet._tag).toBe("Monitor")
    expect(step(m, AppMessage.ClickedLpHelp())[0].sheet._tag).toBe("LpHelp")
    const open = step(m, AppMessage.ClickedDeckPill())[0]
    expect(step(open, AppMessage.ClickedSheetScrim())[0].sheet._tag).toBe("Closed")
    expect(step(open, AppMessage.ShortcutCloseSheet())[0].sheet._tag).toBe("Closed")
    const desktop = baseModel()
    const [lpHelp] = step(desktop, AppMessage.ClickedLpHelp())
    expect(lpHelp.browserOverlay._tag).toBe("LpHelp")
    // desktop popstate syncs route/location and starts workspace fetches without touching overlays
    const [jumped, jumpCmds] = step(
      lpHelp,
      AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/seq", historySheet: null, from: "#/play" } }),
    )
    expect(jumped.location).toEqual({ hash: "#/seq", historySheet: null, from: "#/play" })
    expect(jumped.browserOverlay._tag).toBe("LpHelp")
    expect(tags(jumpCmds)).toEqual([
      "FetchSeqScenes",
      "FetchSeqTiming",
      "FetchSeqRecord",
      "FetchSeqArrangement",
    ])
  })

  test("More routes, breadcrumb back, device page fetch and popstate", () => {
    const m = compact(baseModel(), "#/more")
    const [devices] = step(m, AppMessage.ClickedMoreItem({ page: "devices" }))
    expect(devices.location.hash).toBe("#/more/devices")
    expect(devices.location.from).toBe("#/more")
    const [dev, cmds] = step(devices, AppMessage.ClickedMoreDevice({ name: "LPK25 MIDI 1" }))
    expect(dev.location.hash).toBe("#/more/device/LPK25%20MIDI%201")
    expect(dev.location.from).toBe("#/more/devices")
    expect(dev.routes._tag).toBe("Loading")
    expect(tags(cmds)).toEqual(["HistoryPush", "FetchRoutes"])
    // device-route parent is devices, and back calls history.back when from matches
    expect(step(dev, AppMessage.ClickedMoreBack())).toEqual([dev, [{ _tag: "HistoryBack" }]])
    // popstate delivers the previous history entry
    const [back] = step(dev, AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/more/devices", historySheet: null, from: "#/more" } }))
    expect(back.location.hash).toBe("#/more/devices")
    // A direct entry with no matching from is replaced with parent
    const direct = compact(baseModel(), "#/more/device/LPK25%20MIDI")
    const [parent, c2] = step(direct, AppMessage.ClickedMoreBack())
    expect(parent.location.hash).toBe("#/more/devices")
    expect(c2[0]).toMatchObject({ _tag: "HistoryReplace", hash: "#/more/devices" })
  })

  test("screen route derives VNC visibility and closes it on navigation", () => {
    const m = compact(baseModel(), "#/more/screen")
    const [synced] = step(compact(baseModel(), "#/more"), AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/more/screen", historySheet: null, from: "#/more" } }))
    expect(synced.vnc._tag).toBe("Connecting")
    const [away] = step(synced, AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/more", historySheet: null, from: "#/more/screen" } }))
    expect(away.vnc._tag).toBe("Closed")
    const [closed] = step(m, AppMessage.ClickedVncClose())
    expect(closed.location.hash).toBe("#/more")
    expect(closed.location.from).toBe("#/more/screen")
    const desktop = baseModel()
    const [opened] = step(desktop, AppMessage.ClickedDesktopScreenButton())
    expect(opened.desktopVncOpen).toBe(true)
    expect(opened.vnc._tag).toBe("Connecting")
    const [closedDesk] = step(opened, AppMessage.ClickedDesktopScreenButton())
    expect(closedDesk.desktopVncOpen).toBe(false)
    expect(closedDesk.vnc._tag).toBe("Closed")
  })

  test("WindowResized enters/leaves compact cleanly", () => {
    const desktop: AppModel = {
      ...baseModel(),
      browserOverlay: { _tag: "LpHelp" },
      mixerOpen: true,
      desktopVncOpen: true,
      vnc: { _tag: "Connected" },
      snapshot: { _tag: "Loading" },
    }
    const [small, c1] = step(desktop, AppMessage.WindowResized({ width: 390, height: 844 }))
    expect(small.viewport).toEqual({ width: 390, height: 844 })
    expect(small.browserOverlay._tag).toBe("Closed")
    expect(small.mixerOpen).toBe(false)
    expect(small.desktopVncOpen).toBe(false)
    expect(small.vnc._tag).toBe("Closed")
    expect(small.location.hash).toBe("#/play")
    expect(c1[0]).toEqual({ _tag: "HistoryReplace", hash: "#/play", sameUrl: false, historySheet: null, from: null })
    const openSheet = compact(baseModel())
    const withSheet = step(openSheet, AppMessage.ClickedDeckPill())[0]
    const [large] = step(withSheet, AppMessage.WindowResized({ width: 1400, height: 900 }))
    expect(large.viewport).toEqual({ width: 1400, height: 900 })
    expect(large.sheet._tag).toBe("Closed")
    expect(large.location.historySheet).toBeNull()
    // same compactness just updates viewport
    const [same] = step(compact(baseModel()), AppMessage.WindowResized({ width: 400, height: 800 }))
    expect(same.viewport).toEqual({ width: 400, height: 800 })
  })
})

describe("decks, rack, mixer, knobs", () => {
  test("deck card focus releases UI notes, persists focus and resets sound", () => {
    const held = step(compact(baseModel()), AppMessage.ShortcutKeyDown({ key: "a", semitone: 0 }))[0]
    const [m, cmds] = step(held, AppMessage.ClickedDeckCard({ deckId: 3 }))
    expect(m.focusDeckId).toBe(3)
    expect(m.selectedProcId).toBeNull()
    expect(m.sound.engineMode).toBe("presets")
    expect(m.keyboard.activeUi).toEqual([])
    expect(tags(cmds)).toEqual(["MidiSynth", "SavePref", "ControlFocus"])
    expect(cmds[1]).toEqual({ _tag: "SavePref", key: "focusDeck", value: "3" })
    expect(cmds[2]).toEqual({ _tag: "ControlFocus", deckId: 3 })
    expect(step(baseModel(), AppMessage.ClickedDeckCard({ deckId: 999 }))[0].focusDeckId).toBe(2)
  })

  test("deck rail FX chip and + fx focus the deck and open the shared picker", () => {
    const base = baseModel()
    const [fx, fxCmds] = step(base, AppMessage.ClickedDeckCardFx({ deckId: 2, procId: 202 }))
    expect(fx.focusDeckId).toBe(2)
    expect(fx.selectedProcId).toBe(202)
    expect(tags(fxCmds)).toContain("ControlFocus")

    const [added, addCmds] = step(base, AppMessage.ClickedDeckCardFxAdd({ deckId: 3 }))
    expect(added.focusDeckId).toBe(3)
    expect(added.sound.fx.add).toEqual({ _tag: "Open", query: "" })
    expect(tags(addCmds)).toContain("LoadEngineCatalog")
    expect(tags(addCmds)).toContain("ControlFocus")
    expect(addCmds).toContainEqual({ _tag: "SavePref", key: "focusDeck", value: "3" })
    // No synth on a deck: + fx is a no-op.
    const noSynth: AppModel = {
      ...base,
      z: { ...base.z, chains: base.z.chains.map((c) => (c.id === 3 ? { ...c, processors: [] } : c)) },
    }
    expect(step(noSynth, AppMessage.ClickedDeckCardFxAdd({ deckId: 3 }))[1]).toEqual([])
  })

  test("deck sheet row focuses and dismisses sheet history", () => {
    const m = compact(baseModel())
    const open = step(m, AppMessage.ClickedDeckPill())[0]
    const [row, cmds] = step(open, AppMessage.ClickedDeckSheetRow({ deckId: 4 }))
    expect(row.focusDeckId).toBe(4)
    expect(row.sheet._tag).toBe("Closed")
    expect(tags(cmds)).toContain("HistoryReplace")
    expect(tags(cmds)).toContain("ControlFocus")
  })

  test("add deck opens overlay and loads engine catalog; retries failed", () => {
    const m: AppModel = { ...compact(baseModel()), engineCatalog: { _tag: "Failed", message: "offline" } }
    const [m2, cmds] = step(m, AppMessage.ClickedAddDeckButton())
    expect(m2.browserOverlay).toEqual({ _tag: "Engines", deckId: null, query: "" })
    expect(m2.engineCatalog).toEqual({ _tag: "Loading" })
    expect(tags(cmds)).toEqual(["LoadEngineCatalog"])
    const [query] = step(m2, AppMessage.UpdatedOverlayEngineQuery({ query: "surge" }))
    expect(query.browserOverlay).toMatchObject({ query: "surge" })
    const [pick, pickCmds] = step(query, AppMessage.ClickedOverlayEngine({ engineCode: "ZV" }))
    expect(pickCmds).toEqual([{ _tag: "AddDeck", engineCode: "ZV" }])
    const [setEng, setCmds] = step(
      { ...query, browserOverlay: { _tag: "Engines", deckId: 2, query: "" } },
      AppMessage.ClickedOverlayEngine({ engineCode: "ZY" }),
    )
    expect(setEng.browserOverlay).toMatchObject({ deckId: 2 })
    expect(setCmds).toEqual([{ _tag: "SetDeckEngine", deckId: 2, engineCode: "ZY" }])
  })

  test("deck operation results update state, overlays and sheet errors", () => {
    const m = baseModel()
    const renamedState = { ...m.z, chains: m.z.chains.map((c) => (c.id === 2 ? { ...c, title: "New" } : c)) }
    const renaming: AppModel = {
      ...m,
      browserOverlay: { _tag: "RenameDeck", deckId: 2, value: "New", error: null },
      sheet: { _tag: "Decks", edit: { _tag: "Rename", deckId: 2, value: "New", error: null } },
    }
    const [renamed] = step(renaming, AppMessage.DeckRenamed({ deckId: 2, title: "New", state: renamedState }))
    expect(renamed.browserOverlay._tag).toBe("Closed")
    expect(renamed.sheet).toEqual({ _tag: "Decks", edit: { _tag: "None" } })
    expect(renamed.z.chains.find((c) => c.id === 2)?.title).toBe("New")
    const [failed] = step(renaming, AppMessage.DeckActionFailed({ operation: "rename", deckId: 2, message: "nope" }))
    expect(failed.browserOverlay).toMatchObject({ _tag: "RenameDeck", error: "nope" })
    expect(failed.sheet).toMatchObject({ _tag: "Decks", edit: { _tag: "Rename", error: "nope" } })
    // Delete focused deck switches focus and notifies the box
    const without2 = { ...m.z, chains: m.z.chains.filter((c) => c.id !== 2) }
    const [deleted, dc] = step(
      { ...m, browserOverlay: { _tag: "DeleteDeck", deckId: 2 }, sheet: { _tag: "Decks", edit: { _tag: "ConfirmDelete", deckId: 2 } } },
      AppMessage.DeckDeleted({ deckId: 2, state: without2 }),
    )
    expect(deleted.focusDeckId).toBe(3)
    expect(deleted.browserOverlay._tag).toBe("Closed")
    expect(tags(dc)).toEqual(["SavePref", "ControlFocus"])
    // Delete non-focused deck keeps focus
    const [deletedOther] = step(m, AppMessage.DeckDeleted({ deckId: 4, state: { ...m.z, chains: m.z.chains.filter((c) => c.id !== 4) } }))
    expect(deletedOther.focusDeckId).toBe(2)
    const [added] = step(m, AppMessage.DeckAdded({ engineCode: "ZY", state: m.z }))
    expect(added.browserOverlay._tag).toBe("Closed")
    const [engine] = step(
      { ...m, browserOverlay: { _tag: "Engines", deckId: 2, query: "" }, selectedProcId: 102 },
      AppMessage.DeckEngineSet({ deckId: 2, engineCode: "ZY", state: m.z }),
    )
    expect(engine.browserOverlay._tag).toBe("Closed")
    expect(engine.selectedProcId).toBeNull()
    expect(engine.sound.engineMode).toBe("presets")
  })

  test("rename dialog input validation and keyboard helpers", () => {
    const m: AppModel = { ...baseModel(), browserOverlay: { _tag: "RenameDeck", deckId: 2, value: "   ", error: null } }
    expect(step(m, AppMessage.ClickedSaveRenameDialog({ deckId: 2 }))[0].browserOverlay).toMatchObject({ error: "Enter a name" })
    const good: AppModel = { ...m, browserOverlay: { _tag: "RenameDeck", deckId: 2, value: " Lead ", error: null } }
    expect(step(good, AppMessage.SubmittedRenameDialog())[1]).toEqual([{ _tag: "RenameDeck", deckId: 2, title: "Lead" }])
    expect(step(good, AppMessage.CancelledRenameDialog())[0].browserOverlay._tag).toBe("Closed")
    const sheet: AppModel = { ...compact(baseModel()), sheet: { _tag: "Decks", edit: { _tag: "Rename", deckId: 2, value: "X", error: null } } }
    expect(step(sheet, AppMessage.UpdatedDeckSheetRename({ value: "New" }))[0].sheet).toMatchObject({ edit: { value: "New", error: null } })
    expect(step(sheet, AppMessage.SubmittedDeckSheetRename())[1]).toEqual([{ _tag: "RenameDeck", deckId: 2, title: "X" }])
    const emptySheet: AppModel = { ...compact(baseModel()), sheet: { _tag: "Decks", edit: { _tag: "Rename", deckId: 2, value: "", error: null } } }
    expect(step(emptySheet, AppMessage.ClickedDeckSheetRenameSave({ deckId: 2 }))[0].sheet).toMatchObject({ edit: { error: "Enter a name" } })
    expect(step(sheet, AppMessage.ClickedDeckSheetDelete({ deckId: 2 }))[0].sheet).toEqual({ _tag: "Decks", edit: { _tag: "ConfirmDelete", deckId: 2 } })
    expect(step({ ...sheet, sheet: { _tag: "Decks", edit: { _tag: "ConfirmDelete", deckId: 2 } } }, AppMessage.ClickedDeckSheetDeleteCancel())[0].sheet).toEqual({ _tag: "Decks", edit: { _tag: "None" } })
  })

  test("knob interactions update the controller optimistically and emit SetParam", () => {
    const m = baseModel()
    const [down] = step(m, AppMessage.KnobPointerDown({ procId: 102, symbol: "volume", pointerId: 7, y: 100 }))
    expect(down.knobDrag).toEqual({ procId: 102, symbol: "volume", pointerId: 7, startY: 100, startValue: 96 })
    const [moved, cmds] = step(down, AppMessage.KnobPointerMove({ pointerId: 7, y: 60, shift: false }))
    expect(tags(cmds)).toEqual(["SetParam"])
    const value = moved.z.chains.find((c) => c.id === 2)?.processors[0]?.controllers[0]?.value ?? 0
    expect(value).toBeCloseTo(96 + (40 / 220) * 127, 2)
    expect(cmds[0]).toMatchObject({ _tag: "SetParam", chainId: 2, procId: 102, symbol: "volume", value })
    expect(step(moved, AppMessage.KnobPointerMove({ pointerId: 7, y: 60, shift: false }))).toEqual([moved, []])
    expect(step(moved, AppMessage.KnobPointerUp({ pointerId: 7 }))[0].knobDrag).toBeNull()
    expect(step(moved, AppMessage.KnobPointerMove({ pointerId: 8, y: 10, shift: false }))).toEqual([moved, []])
    // click toggles controllers; non-toggle click no-op
    const [toggled, tc] = step(m, AppMessage.KnobClicked({ procId: 102, symbol: "bypass" }))
    expect(toggled.z.chains.find((c) => c.id === 2)?.processors[0]?.controllers[5]?.value).toBe(1)
    expect(tc).toEqual([{ _tag: "SetParam", chainId: 2, procId: 102, symbol: "bypass", value: 1 }])
    expect(step(m, AppMessage.KnobClicked({ procId: 102, symbol: "volume" }))).toEqual([m, []])
    const [reset, rc] = step(toggled, AppMessage.KnobDoubleClicked({ procId: 102, symbol: "attack" }))
    expect(reset.z.chains.find((c) => c.id === 2)?.processors[0]?.controllers[3]?.value).toBe(0)
    expect(rc[0]).toMatchObject({ _tag: "SetParam", value: 0 })
    // no default -> no-op
    const noDefault = {
      ...m,
      z: { ...m.z, chains: m.z.chains.map((c) => c.id === 2 ? { ...c, processors: c.processors.map((p) => p.id === 102 ? { ...p, controllers: p.controllers.map((x) => x.symbol === "attack" ? { ...x, default: null } : x) } : p) } : c) },
    }
    expect(step(noDefault, AppMessage.KnobDoubleClicked({ procId: 102, symbol: "attack" }))).toEqual([noDefault, []])
    // rack selections
    expect(step(m, AppMessage.SelectedRackProc({ procId: 202 }))[0].selectedProcId).toBe(202)
    const [page, pc] = step(m, AppMessage.SelectedRackPage({ page: "Env" }))
    expect(page.rackPage).toBe("Env")
    expect(pc).toEqual([{ _tag: "SavePref", key: "rackPage", value: "Env" }])
  })

  test("mixer controls clamp, update optimistically and emit MixerSet", () => {
    const m = baseModel()
    const [lvl, c1] = step(m, AppMessage.UpdatedMixerLevel({ chainId: 2, level: 1.5 }))
    expect(lvl.z.chains.find((c) => c.id === 2)?.mixer.level).toBe(1)
    expect(c1).toEqual([{ _tag: "MixerSet", chainId: 2, field: { _tag: "Level", value: 1 } }])
    const [bal] = step(m, AppMessage.UpdatedMixerBalance({ chainId: 2, balance: -9 }))
    expect(bal.z.chains.find((c) => c.id === 2)?.mixer.balance).toBe(-1)
    const [muted, c2] = step(m, AppMessage.ClickedMixerMute({ chainId: 2 }))
    expect(muted.z.chains.find((c) => c.id === 2)?.mixer.mute).toBe(true)
    expect(c2).toEqual([{ _tag: "MixerSet", chainId: 2, field: { _tag: "Mute", value: true } }])
    const [soloed] = step(m, AppMessage.ClickedMixerSolo({ chainId: 2 }))
    expect(soloed.z.chains.find((c) => c.id === 2)?.mixer.solo).toBe(true)
    expect(step(m, AppMessage.ClickedMixerMute({ chainId: 999 }))).toEqual([m, []])
    expect(step(m, AppMessage.ClickedMixerSolo({ chainId: 999 }))).toEqual([m, []])
    const [resetL] = step({ ...m, z: { ...m.z, chains: m.z.chains.map((c) => c.id === 2 ? { ...c, mixer: { ...c.mixer, level: 0.1 } } : c) } }, AppMessage.ResetMixerLevel({ chainId: 2 }))
    expect(resetL.z.chains.find((c) => c.id === 2)?.mixer.level).toBe(0.8)
    const [resetB] = step({ ...m, z: { ...m.z, chains: m.z.chains.map((c) => c.id === 2 ? { ...c, mixer: { ...c.mixer, balance: 0.5 } } : c) } }, AppMessage.ResetMixerBalance({ chainId: 2 }))
    expect(resetB.z.chains.find((c) => c.id === 2)?.mixer.balance).toBe(0)
    expect(step(m, AppMessage.ClickedMixerButton())[0].mixerOpen).toBe(true)
    expect(step(m, AppMessage.ClickedCloseMixer())[0].mixerOpen).toBe(false)
  })
})

describe("sequencer UI transitions", () => {
  test("play toggles transport optimistically and queues commands", () => {
    const m = baseModel()
    const [playing, c1] = step(m, AppMessage.ClickedSeqPlay())
    expect(playing.seq.playing).toBe(true)
    expect(playing.seq.pending).toBe(1)
    expect(c1).toEqual([{ _tag: "SeqEdit", request: { _tag: "Transport", action: "start" } }])
    const [stopped, c2] = step(playing, AppMessage.ClickedSeqPlay())
    expect(stopped.seq.playing).toBe(false)
    expect(stopped.seq.pending).toBe(2)
    expect(c2).toEqual([{ _tag: "SeqEdit", request: { _tag: "Transport", action: "stop" } }])
  })

  test("tempo draft survives a poll and commits on change", () => {
    const m = baseModel()
    const [draft, dc] = step(m, AppMessage.UpdatedSeqTempoDraft({ value: "96" }))
    expect(dc).toEqual([])
    expect(draft.seq.tempoDraft).toBe("96")
    const [polled, pc] = step(draft, AppMessage.SeqStatePolled({ state: seqStateFixture({ tempo: 120 }) }))
    expect(pc).toEqual([])
    expect(polled.seq.tempoDraft).toBe("96")
    expect(polled.seq.tempo).toBe(120)
    const [committed, cc] = step(polled, AppMessage.UpdatedSeqTempo({ value: "96" }))
    expect(committed.seq.tempoDraft).toBeNull()
    expect(committed.seq.tempo).toBe(96)
    expect(cc).toEqual([{ _tag: "SeqEdit", request: { _tag: "Tempo", bpm: 96 } }])
  })

  test("tempo, length, row note, cell, roll cell and clear", () => {
    const m = baseModel()
    expect(step(m, AppMessage.UpdatedSeqTempo({ value: "abc" }))).toEqual([m, []])
    const [t, tc] = step(m, AppMessage.UpdatedSeqTempo({ value: "130.555" }))
    expect(t.seq.tempo).toBe(130.56)
    expect(tc[0]).toEqual({ _tag: "SeqEdit", request: { _tag: "Tempo", bpm: 130.56 } })
    const [len, lc] = step(m, AppMessage.UpdatedSeqLength({ steps: 8 }))
    expect(lc[0]).toEqual({ _tag: "SeqEdit", request: { _tag: "Length", phrase: 0, chan: 0, steps: 8 } })
    expect(len.seq.pending).toBe(1)
    const [pref] = step(m, AppMessage.UpdatedSeqRowNote({ deckId: 2, value: "67" }))
    expect(pref.seq.notePrefs).toEqual([{ chan: 0, note: 67 }])
    const [cell, cc] = step(pref, AppMessage.ClickedSeqCell({ deckId: 2, step: 0 }))
    expect(cc).toEqual([{ _tag: "SeqEdit", request: { _tag: "NoteAdd", phrase: 0, chan: 0, step: 0, note: 67, velocity: 100, duration: 1 } }])
    expect(cell.seq.pending).toBe(1)
    const [roll, rc] = step(m, AppMessage.ClickedSeqRollCell({ deckId: 2, step: 2, note: 70 }))
    expect(rc[0]).toEqual({ _tag: "SeqEdit", request: { _tag: "NoteAdd", phrase: 0, chan: 0, step: 2, note: 70, velocity: 100, duration: 1 } })
    // clear is two-step on every viewport: the first click only arms the button
    const c = compact(baseModel())
    const [armed, ac] = step(c, AppMessage.ClickedSeqClear())
    expect(armed.seqClearArmed).toBe(true)
    expect(ac).toEqual([])
    expect(step(armed, AppMessage.SeqClearTimerElapsed())[0].seqClearArmed).toBe(false)
    const [cleared, clc] = step(armed, AppMessage.ClickedSeqClear())
    expect(cleared.seqClearArmed).toBe(false)
    expect(clc).toEqual([{ _tag: "SeqEdit", request: { _tag: "Clear", phrase: 0, chan: null } }])
    // desktop clear arms on the first click and clears on the second
    const [deskArmed, deskArmCmds] = step(m, AppMessage.ClickedSeqClear())
    expect(deskArmed.seqClearArmed).toBe(true)
    expect(deskArmCmds).toEqual([])
    expect(deskArmed.seq.pending).toBe(m.seq.pending)
    expect(step(deskArmed, AppMessage.SeqClearTimerElapsed())[0].seqClearArmed).toBe(false)
    const [deskClear, dc] = step(deskArmed, AppMessage.ClickedSeqClear())
    expect(deskClear.seqClearArmed).toBe(false)
    expect(dc).toEqual([{ _tag: "SeqEdit", request: { _tag: "Clear", phrase: 0, chan: null } }])
  })

  test("seq workspace route fetches scenes/timing once and close returns to play", () => {
    const m = baseModel()
    expect("seqCollapsed" in m).toBe(false)
    const [entered, enterCmds] = step(m, AppMessage.ClickedNavTab({ tab: "seq" }))
    expect(entered.location.hash).toBe("#/seq")
    expect(entered.location.from).toBe("#/play")
    expect(enterCmds[0]).toEqual({
      _tag: "HistoryPush",
      hash: "#/seq",
      sameUrl: false,
      historySheet: null,
      from: "#/play",
    })
    expect(tags(enterCmds).filter((t) => t === "FetchSeqScenes")).toEqual(["FetchSeqScenes"])
    expect(tags(enterCmds).filter((t) => t === "FetchSeqTiming")).toEqual(["FetchSeqTiming"])
    expect(tags(enterCmds).filter((t) => t === "FetchSeqRecord")).toEqual(["FetchSeqRecord"])
    expect(tags(enterCmds).filter((t) => t === "FetchSeqArrangement")).toEqual([
      "FetchSeqArrangement",
    ])
    // close/back for the workspace pushes #/play like normal navigation
    const loaded: AppModel = {
      ...entered,
      seq: {
        ...entered.seq,
        scenesLoaded: true,
        timingLoaded: true,
        arrangement: { ...entered.seq.arrangement, loaded: true },
      },
    }
    const [closed, closeCmds] = step(loaded, AppMessage.ClickedNavTab({ tab: "play" }))
    expect(closed.location.hash).toBe("#/play")
    expect(closeCmds).toEqual([
      { _tag: "HistoryPush", hash: "#/play", sameUrl: false, historySheet: null, from: "#/seq" },
    ])
    // re-entering does not re-fetch already loaded scenes/timing/arrangement;
    // the recorder status is refreshed on every entry.
    const [reentered, reenterCmds] = step(closed, AppMessage.ClickedNavTab({ tab: "seq" }))
    expect(reentered.location.hash).toBe("#/seq")
    expect(tags(reenterCmds)).toEqual(["HistoryPush", "FetchSeqRecord"])
  })

  test("desktop history back/forward switches #/play ↔ #/seq and fetches scenes once", () => {
    const m = baseModel()
    // Browser Forward onto the route-driven desktop workspace entry opens it and fetches once.
    const [opened, openCmds] = step(
      m,
      AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/seq", historySheet: null, from: "#/play" } }),
    )
    expect(opened.location).toEqual({ hash: "#/seq", historySheet: null, from: "#/play" })
    expect(mtabOfModel(opened)).toBe("seq")
    expect(tags(openCmds)).toEqual([
      "FetchSeqScenes",
      "FetchSeqTiming",
      "FetchSeqRecord",
      "FetchSeqArrangement",
    ])
    const loaded: AppModel = {
      ...opened,
      seq: { ...opened.seq, scenesLoaded: true, timingLoaded: true },
    }
    // Browser Back to #/play closes the workspace; Forward reopens it without refetching.
    const [closed, closeCmds] = step(
      loaded,
      AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/play", historySheet: null, from: "#/seq" } }),
    )
    expect(closed.location).toEqual({ hash: "#/play", historySheet: null, from: "#/seq" })
    expect(mtabOfModel(closed)).toBe("play")
    expect(closeCmds).toEqual([])
    const [reopened, reopenCmds] = step(
      closed,
      AppMessage.PlatformHistoryChanged({ snapshot: { hash: "#/seq", historySheet: null, from: "#/play" } }),
    )
    expect(reopened.location).toEqual({ hash: "#/seq", historySheet: null, from: "#/play" })
    expect(mtabOfModel(reopened)).toBe("seq")
    expect(tags(reopenCmds)).toEqual(["FetchSeqRecord", "FetchSeqArrangement"])
  })

  test("seq view persists and polling/failed/completed results reconcile", () => {
    const m = baseModel()
    const [view, vc] = step(m, AppMessage.ClickedSeqView({ view: "roll" }))
    expect(view.seqView).toBe("roll")
    expect(vc).toEqual([{ _tag: "SavePref", key: "seqView", value: "roll" }])
    const state = seqStateFixture()
    const [polled] = step(m, AppMessage.SeqStatePolled({ state }))
    expect(polled.seq.loaded).toBe(true)
    const pending = { ...polled, seq: { ...polled.seq, pending: 1 } }
    expect(step(pending, AppMessage.SeqStatePolled({ state }))[0].seq.loaded).toBe(true) // ignored (same seq)
    const [started] = step(polled, AppMessage.ClickedSeqPlay())
    const [ph] = step(
      { ...started, seq: { ...started.seq, pending: 0 } },
      AppMessage.SeqPlayheadPolled({
        phrase: 0,
        playhead: {
          ok: true,
          beat: 2,
          playing: true,
          playingSequences: 1,
          step: 4,
          position: 4.25,
          tempo: 120,
          bpb: 4,
          stepsPerBeat: 4,
          decks: [{ chan: 0, playState: 1, playStep: 4, position: 4.25 }],
        },
        atMs: 1000,
        rttMs: 0,
      }),
    )
    expect(ph.seq.clock).toMatchObject({
      playing: true,
      synced: true,
      atMs: 1000,
      stepMs: 125,
    })
    expect(ph.seq.clock.anchors[0]).toMatchObject({ chan: 0, step: 4.25 })
    // A later poll with negligible drift keeps the original anchor (smooth
    // free-running cursor) while still updating the integer step.
    const [ph2] = step(
      ph,
      AppMessage.SeqPlayheadPolled({
        phrase: 0,
        playhead: {
          ok: true,
          beat: 4,
          playing: true,
          playingSequences: 1,
          step: 12,
          position: 12.25,
          tempo: 120,
          bpb: 4,
          stepsPerBeat: 4,
          decks: [{ chan: 0, playState: 1, playStep: 12, position: 12.25 }],
        },
        atMs: 2000,
        rttMs: 0,
      }),
    )
    expect(ph2.seq.clock.atMs).toBe(1000)
    expect(ph2.seq.clock.anchors[0]?.step).toBeCloseTo(4.25, 6)
    expect(ph2.seq.step).toBe(12)
    expect(ph.seq.step).toBe(4)
    expect(ph.seq.playing).toBe(true)
    // while an edit is pending the poll is ignored
    expect(step(started, AppMessage.SeqPlayheadPolled({ phrase: 0, playhead: { ok: true, beat: 2, playing: true, playingSequences: 1, step: 4, decks: [] } }))[0].seq.pending).toBe(1)
    const [fail] = step(m, AppMessage.SeqPollFailed({ message: "engine down" }))
    expect(fail.seq.error).toBe("engine down")
    const [done] = step({ ...started, seq: { ...started.seq, pending: 1 } }, AppMessage.SeqEditCompleted({ state }))
    expect(done.seq.pending).toBe(0)
    expect(done.seq.loaded).toBe(true)
    const [editFail] = step(started, AppMessage.SeqEditFailed({ message: "rejected" }))
    expect(editFail.seq.pending).toBe(0)
    expect(editFail.seq.error).toBe("rejected")
  })
})

describe("sequencer roll editor (issue 024)", () => {
  test("roll drag start/enter preview a paint stroke locally and release commits one batch", () => {
    const base = baseModel()
    const m: AppModel = {
      ...base,
      seq: { ...base.seq, rollVelocity: 110, rollDuration: 4 },
    }
    const [started, startCmds] = step(
      m,
      AppMessage.SeqRollDragStart({ deckId: 2, step: 0, note: 60, pointerId: 5 }),
    )
    expect(startCmds).toEqual([])
    expect(started.seq.pending).toBe(0)
    expect(started.seq.rollDrag).toEqual({
      _tag: "Paint",
      deckId: 2,
      pointerId: 5,
      base: [],
      baseSelection: [],
    })

    // Same cell, covered tail, wrong pointer or wrong deck: no change.
    expect(
      step(started, AppMessage.SeqRollDragEnter({ deckId: 2, step: 0, note: 60, pointerId: 5 })),
    ).toEqual([started, []])
    expect(
      step(started, AppMessage.SeqRollDragEnter({ deckId: 2, step: 2, note: 60, pointerId: 5 })),
    ).toEqual([started, []])
    expect(
      step(started, AppMessage.SeqRollDragEnter({ deckId: 2, step: 4, note: 62, pointerId: 6 })),
    ).toEqual([started, []])
    expect(
      step(started, AppMessage.SeqRollDragEnter({ deckId: 3, step: 4, note: 62, pointerId: 5 })),
    ).toEqual([started, []])

    const [extended, extendCmds] = step(
      started,
      AppMessage.SeqRollDragEnter({ deckId: 2, step: 4, note: 63, pointerId: 5 }),
    )
    expect(extendCmds).toEqual([])
    expect(extended.seq.pending).toBe(0)
    expect(extended.seq.lanes.flatMap((lane) => lane.meta ?? []).map((n) => [n.step, n.note])).toEqual([
      [0, 60],
      [4, 63],
    ])

    // Starting a paint drag on a covered cell is a no-op (notes move/resize instead).
    expect(
      step(started, AppMessage.SeqRollDragStart({ deckId: 2, step: 2, note: 60, pointerId: 6 })),
    ).toEqual([started, []])

    // Wrong pointer end keeps the drag; the matching pointer commits one batch.
    expect(step(extended, AppMessage.SeqRollDragEnd({ pointerId: 99 }))).toEqual([extended, []])
    const [ended, endCmds] = step(extended, AppMessage.SeqRollDragEnd({ pointerId: 5 }))
    expect(ended.seq.rollDrag).toBeNull()
    expect(ended.seq.pending).toBe(1)
    expect(endCmds).toEqual([
      {
        _tag: "SeqEdit",
        request: {
          _tag: "Notes",
          phrase: 0,
          chan: 0,
          notes: [
            { step: 0, note: 60, velocity: 110, duration: 4 },
            { step: 4, note: 63, velocity: 110, duration: 4 },
          ],
        },
      },
    ])

    // Window blur cancels the draft and restores the pre-paint lane.
    const [blurred, blurCmds] = step(started, AppMessage.WindowBlurred())
    expect(blurred.seq.rollDrag).toBeNull()
    expect(blurred.seq.pending).toBe(0)
    expect(blurred.seq.lanes.flatMap((lane) => lane.meta ?? [])).toEqual([])
    expect(blurCmds).toEqual([])

    // Drag start is ignored while scene mutations are in flight.
    const busy: AppModel = { ...m, seq: { ...m.seq, scenesBusy: true } }
    expect(
      step(busy, AppMessage.SeqRollDragStart({ deckId: 2, step: 0, note: 60, pointerId: 5 })),
    ).toEqual([busy, []])
  })

  test("roll move/resize gestures preview then emit one Notes batch; selection actions and space transport", () => {
    const base = baseModel()
    const loaded: AppModel = {
      ...base,
      seq: applySeqState(base.seq, seqStateFixture(), decksOf(base)),
    }
    // Move: start -> enter -> end emits one atomic batch and clears the drag.
    const [moveStart, moveStartCmds] = step(
      loaded,
      AppMessage.SeqRollMoveStart({ deckId: 2, step: 0, note: 60, pointerId: 3 }),
    )
    expect(moveStartCmds).toEqual([])
    expect(moveStart.seq.rollDrag?._tag).toBe("Move")
    const [movePreview, movePreviewCmds] = step(
      moveStart,
      AppMessage.SeqRollDragEnter({ deckId: 2, step: 1, note: 61, pointerId: 3 }),
    )
    expect(movePreviewCmds).toEqual([])
    expect(seqLaneNotes(laneOr(movePreview.seq, decksOf(base), 0))[0]).toEqual({
      step: 1,
      note: 61,
      velocity: 100,
      duration: 1,
    })
    const [moved, moveCmds] = step(movePreview, AppMessage.SeqRollDragEnd({ pointerId: 3 }))
    expect(moveCmds).toEqual([
      {
        _tag: "SeqEdit",
        request: {
          _tag: "Notes",
          phrase: 0,
          chan: 0,
          notes: [
            { step: 0, note: 60, remove: true },
            { step: 1, note: 61, velocity: 100, duration: 1 },
          ],
        },
      },
    ])
    expect(moved.seq.pending).toBe(loaded.seq.pending + 1)

    // Resize another note: enter edits the duration preview, end commits.
    const loaded2: AppModel = {
      ...base,
      seq: applySeqState(base.seq, seqStateFixture(), decksOf(base)),
    }
    const [resizeStart] = step(
      loaded2,
      AppMessage.SeqRollResizeStart({ deckId: 2, step: 2, note: 67, pointerId: 4 }),
    )
    const [resizePreview, resizeCmds] = step(
      resizeStart,
      AppMessage.SeqRollDragEnter({ deckId: 2, step: 4, note: 67, pointerId: 4 }),
    )
    expect(resizeCmds).toEqual([])
    expect(seqLaneNotes(laneOr(resizePreview.seq, decksOf(base), 0))[1]?.duration).toBe(3)
    const [, resizeEndCmds] = step(resizePreview, AppMessage.SeqRollDragEnd({ pointerId: 4 }))
    expect(resizeEndCmds[0]).toMatchObject({
      _tag: "SeqEdit",
      request: {
        _tag: "Notes",
        notes: [
          { step: 2, note: 67, remove: true },
          { step: 2, note: 67, velocity: 90, duration: 3 },
        ],
      },
    })

    // Erase drag: start removes the touched note from the preview; dragging
    // across the second note removes it too; release commits one Notes batch.
    const [eraseStart, eraseStartCmds] = step(
      loaded,
      AppMessage.SeqRollEraseStart({ deckId: 2, step: 0, note: 60, pointerId: 5 }),
    )
    expect(eraseStartCmds).toEqual([])
    expect(seqLaneNotes(laneOr(eraseStart.seq, decksOf(base), 0))).toHaveLength(1)
    const [erasePreview, erasePreviewCmds] = step(
      eraseStart,
      AppMessage.SeqRollDragEnter({ deckId: 2, step: 2, note: 67, pointerId: 5 }),
    )
    expect(erasePreviewCmds).toEqual([])
    expect(seqLaneNotes(laneOr(erasePreview.seq, decksOf(base), 0))).toEqual([])
    const [, eraseEndCmds] = step(erasePreview, AppMessage.SeqRollDragEnd({ pointerId: 5 }))
    expect(eraseEndCmds[0]).toMatchObject({
      _tag: "SeqEdit",
      request: {
        _tag: "Notes",
        notes: [
          { step: 0, note: 60, remove: true },
          { step: 2, note: 67, remove: true },
        ],
      },
    })

    // Tool, select-all, invert, copy, paste, delete wiring.
    const [tool] = step(loaded, AppMessage.ClickedSeqRollTool({ tool: "select" }))
    expect(tool.seq.rollTool).toBe("select")
    const [eraseTool] = step(loaded, AppMessage.ClickedSeqRollTool({ tool: "erase" }))
    expect(eraseTool.seq.rollTool).toBe("erase")
    const [inverted, invertCmds] = step(loaded, AppMessage.ClickedSeqRollInvertSelection())
    expect(invertCmds).toEqual([])
    expect(inverted.seq.rollSelection).toHaveLength(2)
    const [all, allCmds] = step(loaded, AppMessage.ClickedSeqRollSelectAll())
    expect(allCmds).toEqual([])
    expect(all.seq.rollSelection).toHaveLength(2)
    const [copy] = step(all, AppMessage.ClickedSeqRollCopy())
    expect(copy.seq.rollClipboard).toHaveLength(2)
    const copiedWithRange: AppModel = {
      ...copy,
      seq: { ...copy.seq, rollTimeRange: { start: 8, end: 8 } },
    }
    const [pasted, pasteCmds] = step(copiedWithRange, AppMessage.ClickedSeqRollPaste())
    expect(pasteCmds[0]).toMatchObject({ _tag: "SeqEdit", request: { _tag: "Notes" } })
    expect(pasted.seq.pending).toBe(loaded.seq.pending + 1)
    const [deleted, deleteCmds] = step(all, AppMessage.ClickedSeqRollDelete())
    expect(deleteCmds[0]).toMatchObject({
      _tag: "SeqEdit",
      request: { _tag: "Notes" },
    })
    expect(deleted.seq.rollSelection).toEqual([])

    // Space toggles the sequencer transport; Ctrl+H still panics.
    const [play, playCmds] = step(base, AppMessage.ShortcutToggleSeqPlay())
    expect(play.seq.playing).toBe(true)
    expect(playCmds).toEqual([{ _tag: "SeqEdit", request: { _tag: "Transport", action: "start" } }])
    const [stop, stopCmds] = step(play, AppMessage.ShortcutToggleSeqPlay())
    expect(stop.seq.playing).toBe(false)
    expect(stopCmds).toEqual([{ _tag: "SeqEdit", request: { _tag: "Transport", action: "stop" } }])
  })

  test("roll velocity and gate messages clamp/validate, save prefs and feed new notes", () => {
    const m = baseModel()
    const [v, vc] = step(m, AppMessage.UpdatedSeqRollVelocity({ value: "110" }))
    expect(v.seq.rollVelocity).toBe(110)
    expect(vc).toEqual([{ _tag: "SavePref", key: "seqRollVelocity", value: "110" }])

    const [hi, hic] = step(m, AppMessage.UpdatedSeqRollVelocity({ value: "999" }))
    expect(hi.seq.rollVelocity).toBe(127)
    expect(hic).toEqual([{ _tag: "SavePref", key: "seqRollVelocity", value: "127" }])
    const [lo] = step(m, AppMessage.UpdatedSeqRollVelocity({ value: "0" }))
    expect(lo.seq.rollVelocity).toBe(1)
    expect(step(m, AppMessage.UpdatedSeqRollVelocity({ value: "abc" }))).toEqual([m, []])
    expect(step(m, AppMessage.UpdatedSeqRollVelocity({ value: "" }))).toEqual([m, []])
    expect(step(m, AppMessage.UpdatedSeqRollVelocity({ value: "100" }))).toEqual([m, []])

    const [d, dc] = step(m, AppMessage.UpdatedSeqRollDuration({ value: 4 }))
    expect(d.seq.rollDuration).toBe(4)
    expect(dc).toEqual([{ _tag: "SavePref", key: "seqRollDuration", value: "4" }])
    expect(step(m, AppMessage.UpdatedSeqRollDuration({ value: 3 }))).toEqual([m, []])
    expect(step(m, AppMessage.UpdatedSeqRollDuration({ value: 1 }))).toEqual([m, []])

    // Horizontal zoom clamps to the offered levels and persists.
    const [zoomOut, zoomOutCmds] = step(m, AppMessage.ClickedSeqRollZoom({ delta: -1 }))
    expect(zoomOut.seq.rollZoom).toBe(2)
    expect(zoomOutCmds).toEqual([{ _tag: "SavePref", key: "seqRollZoom", value: "2" }])
    const atMin: AppModel = { ...m, seq: { ...m.seq, rollZoom: 0 } }
    expect(step(atMin, AppMessage.ClickedSeqRollZoom({ delta: -1 }))).toEqual([atMin, []])
    const atMax: AppModel = { ...m, seq: { ...m.seq, rollZoom: 6 } }
    expect(step(atMax, AppMessage.ClickedSeqRollZoom({ delta: 1 }))).toEqual([atMax, []])
    const [zoomIn, zoomInCmds] = step(m, AppMessage.ClickedSeqRollZoom({ delta: 1 }))
    expect(zoomIn.seq.rollZoom).toBe(4)
    expect(zoomInCmds).toEqual([{ _tag: "SavePref", key: "seqRollZoom", value: "4" }])

    // New roll and step notes use the changed defaults.
    const [roll, rc] = step(v, AppMessage.ClickedSeqRollCell({ deckId: 2, step: 2, note: 70 }))
    expect(rc[0]).toEqual({
      _tag: "SeqEdit",
      request: {
        _tag: "NoteAdd",
        phrase: 0,
        chan: 0,
        step: 2,
        note: 70,
        velocity: 110,
        duration: 1,
      },
    })
    expect(roll.seq.pending).toBe(1)
    const withGate: AppModel = { ...v, seq: { ...v.seq, rollDuration: 4 } }
    const [, stepCmds] = step(withGate, AppMessage.ClickedSeqCell({ deckId: 2, step: 0 }))
    expect(stepCmds[0]).toEqual({
      _tag: "SeqEdit",
      request: {
        _tag: "NoteAdd",
        phrase: 0,
        chan: 0,
        step: 0,
        note: 60,
        velocity: 110,
        duration: 4,
      },
    })
  })

  test("clear clears the focused lane in roll view and all lanes in steps view", () => {
    const m = baseModel()
    const add = (cur: AppModel, deckId: number, stepNo: number, note: number): AppModel =>
      step(cur, AppMessage.ClickedSeqRollCell({ deckId, step: stepNo, note }))[0]
    const withNotes = add(add(m, 2, 0, 60), 3, 2, 65)
    expect(laneOr(withNotes.seq, decksOf(withNotes), 0).notes).toEqual([{ step: 0, notes: [60] }])
    expect(laneOr(withNotes.seq, decksOf(withNotes), 1).notes).toEqual([{ step: 2, notes: [65] }])

    const roll: AppModel = { ...withNotes, seqView: "roll" }
    const [armed, armCmds] = step(roll, AppMessage.ClickedSeqClear())
    expect(armed.seqClearArmed).toBe(true)
    expect(armCmds).toEqual([])
    const [cleared, clearCmds] = step(armed, AppMessage.ClickedSeqClear())
    expect(cleared.seqClearArmed).toBe(false)
    expect(clearCmds).toEqual([
      { _tag: "SeqEdit", request: { _tag: "Clear", phrase: 0, chan: 0 } },
    ])
    expect(laneOr(cleared.seq, decksOf(cleared), 0).notes).toEqual([])
    expect(laneOr(cleared.seq, decksOf(cleared), 1).notes).toEqual([{ step: 2, notes: [65] }])

    const stepsView: AppModel = { ...withNotes, seqView: "steps" }
    const [stepsArmed, stepsArmCmds] = step(stepsView, AppMessage.ClickedSeqClear())
    expect(stepsArmCmds).toEqual([])
    const [stepsCleared, stepsCmds] = step(stepsArmed, AppMessage.ClickedSeqClear())
    expect(stepsCmds).toEqual([
      { _tag: "SeqEdit", request: { _tag: "Clear", phrase: 0, chan: null } },
    ])
    expect(laneOr(stepsCleared.seq, decksOf(stepsCleared), 0).notes).toEqual([])
    expect(laneOr(stepsCleared.seq, decksOf(stepsCleared), 1).notes).toEqual([])
  })

  test("view, scene and route changes reset clear arming and roll drag state", () => {
    const base = baseModel()
    const dragging: AppModel = {
      ...base,
      seqClearArmed: true,
      seq: {
        ...base.seq,
        scenes: seqScenesFixture(),
        rollDrag: { deckId: 2, pointerId: 5, mode: "paint" },
      },
    }

    const [viewChanged, viewCmds] = step(dragging, AppMessage.ClickedSeqView({ view: "roll" }))
    expect(viewChanged.seqView).toBe("roll")
    expect(viewChanged.seqClearArmed).toBe(false)
    expect(viewChanged.seq.rollDrag).toBeNull()
    expect(viewCmds).toEqual([{ _tag: "SavePref", key: "seqView", value: "roll" }])

    const [sceneChanged, sceneCmds] = step(dragging, AppMessage.ClickedSeqScene({ index: 1 }))
    expect(sceneChanged.seqScene).toBe(1)
    expect(sceneChanged.seqClearArmed).toBe(false)
    expect(sceneChanged.seq.rollDrag).toBeNull()
    expect(sceneCmds).toEqual([{ _tag: "SeqSceneLoad", index: 1 }])

    const [loaded] = step(dragging, AppMessage.SeqSceneLoaded({ state: seqStateFixture({ phrase: 0 }) }))
    expect(loaded.seqClearArmed).toBe(false)
    expect(loaded.seq.rollDrag).toBeNull()

    const onSeq: AppModel = { ...dragging, location: { ...base.location, hash: "#/seq" } }
    const [left] = step(onSeq, AppMessage.ClickedNavTab({ tab: "play" }))
    expect(left.seqClearArmed).toBe(false)
    expect(left.seq.rollDrag).toBeNull()
  })
})

describe("sound: presets, engine picker and FX", () => {
  const withRoute = (m: AppModel = baseModel()) => compact(m, "#/sound/presets")
  const loadedPresets = (m = withRoute()) => {
    const [loading] = step(m, AppMessage.SoundPresetsLoaded({
      deckId: 2,
      synthName: "ZynAddSubFX",
      banks: [{ index: 0, name: "Bank A" }, { index: 1, name: "Bank B" }],
      presets: [{ index: 0, name: "Brass" }, { index: 1, name: "Lead" }],
      bank: 0,
    }))
    return loading
  }
  test("presets load, bank select, query, select, step and failure preserve data", () => {
    const m = loadedPresets()
    expect(m.sound.presets._tag).toBe("Ready")
    const [q] = step(m, AppMessage.UpdatedSoundPresetQuery({ query: "le" }))
    expect(q.sound.presets).toMatchObject({ query: "le" })
    const [bank, bc] = step(q, AppMessage.SelectedSoundBank({ bank: 1 }))
    expect(bank.sound.presets).toMatchObject({ _tag: "Loading", bank: 1, query: "le" })
    expect(bc).toEqual([{ _tag: "LoadSoundBank", deckId: 2, synthName: "ZynAddSubFX", bank: 1 }])
    const [bankLoaded] = step(bank, AppMessage.SoundBankLoaded({ deckId: 2, synthName: "ZynAddSubFX", bank: 1, presets: [{ index: 0, name: "Bells" }] }))
    expect(bankLoaded.sound.presets).toMatchObject({ _tag: "Ready", bank: 1, query: "le", presets: [{ index: 0, name: "Bells" }] })
    const [pick, pc] = step(m, AppMessage.ClickedSoundPreset({ index: 1 }))
    expect(pc).toEqual([
      { _tag: "ChooseSoundPreset", deckId: 2, synthName: "ZynAddSubFX", bank: 0, index: 1 },
      { _tag: "RecordRecent", engine: "ZynAddSubFX", bank: "Bank A", preset: "Lead", name: "Bank A/Lead" },
    ])
    expect(step(m, AppMessage.ClickedSoundPresetPrev())[1]).toEqual([{ _tag: "PresetStep", deckId: 2, synthName: "ZynAddSubFX", step: -1 }])
    expect(step(m, AppMessage.ClickedSoundPresetNext())[1]).toEqual([{ _tag: "PresetStep", deckId: 2, synthName: "ZynAddSubFX", step: 1 }])
    const [chosen] = step(pick, AppMessage.SoundPresetChosen({ state: m.z }))
    expect(chosen.sound.presets._tag).toBe("Ready")
    const [stepped] = step(pick, AppMessage.PresetStepped({ state: m.z }))
    expect(stepped.sound.presets._tag).toBe("Ready")
    const [failed] = step(q, AppMessage.SoundPresetActionFailed({ deckId: 2, synthName: "ZynAddSubFX", message: "bad" }))
    expect(failed.sound.presets).toMatchObject({ _tag: "Failed", message: "bad", banks: [{ index: 0, name: "Bank A" }, { index: 1, name: "Bank B" }], query: "le" })
    const [loadedFail] = step(bank, AppMessage.SoundPresetsFailed({ deckId: 2, synthName: "ZynAddSubFX", message: "offline" }))
    expect(loadedFail.sound.presets).toMatchObject({ _tag: "Failed", message: "offline", query: "le" })
    const [retry, rcmd] = step(m, AppMessage.ClickedSoundPresetRetry())
    expect(retry.sound.presets._tag).toBe("Loading")
    expect(rcmd[0]).toEqual({ _tag: "LoadSoundPresets", deckId: 2, synthName: "ZynAddSubFX" })
    // stale target ignored
    expect(step(m, AppMessage.SoundPresetsLoaded({ deckId: 3, synthName: "RipplerX", banks: [], presets: [], bank: 0 }))[0].sound.presets).toEqual(m.sound.presets)
  })

  test("focus change invalidates presets and engine picker loads catalog", () => {
    const loaded = loadedPresets()
    const [focused] = step(loaded, AppMessage.ClickedDeckCard({ deckId: 3 }))
    expect(focused.sound.presets).toMatchObject({ _tag: "Loading", deckId: 3, synthName: "RipplerX" })
    const [picker, c1] = step(loaded, AppMessage.ClickedSoundChangeInstrument())
    expect(picker.sound.engineMode).toBe("engines")
    expect(picker.sound.presets._tag).toBe("Ready")
    expect(picker.engineCatalog._tag).toBe("Loading")
    expect(c1).toEqual([{ _tag: "LoadEngineCatalog" }])
    const [engineLoaded] = step(picker, AppMessage.EngineCatalogLoaded({ engines: [{ code: "ZY", name: "ZynAddSubFX", cat: "Synth", type: "Synth" }] }))
    expect(engineLoaded.engineCatalog._tag).toBe("Ready")
    const [query] = step(engineLoaded, AppMessage.UpdatedSoundEngineQuery({ query: "zy" }))
    expect(query.sound.engineQuery).toBe("zy")
    const [pickEngine, pe] = step(query, AppMessage.ClickedSoundEngine({ engineCode: "ZY" }))
    expect(pe).toEqual([{ _tag: "ChooseSoundEngine", deckId: 2, engineCode: "ZY" }])
    const [chosen] = step(pickEngine, AppMessage.SoundEngineChosen({ deckId: 2, engineCode: "ZY", state: query.z }))
    expect(chosen.sound.engineMode).toBe("presets")
    const [back] = step(query, AppMessage.ClickedSoundBackToPresets())
    expect(back.sound.engineMode).toBe("presets")
    const [failedEng] = step(query, AppMessage.SoundEngineActionFailed({ message: "nope" }))
    expect(failedEng.sound.engineError).toBe("nope")
    const failedCatalog: AppModel = { ...query, engineCatalog: { _tag: "Failed", message: "down" } }
    const [retry] = step(failedCatalog, AppMessage.ClickedRetrySoundEngines())
    expect(retry.sound.engineError).toBeNull()
    expect(retry.engineCatalog._tag).toBe("Loading")
    const [catFail] = step(query, AppMessage.EngineCatalogFailed({ message: "down" }))
    expect(catFail.engineCatalog).toEqual({ _tag: "Failed", message: "down" })
    const retryCat = step(catFail, AppMessage.ClickedRetryEngineCatalog())
    expect(retryCat[0].engineCatalog._tag).toBe("Loading")
    expect(retryCat[1]).toEqual([{ _tag: "LoadEngineCatalog" }])
  })

  test("FX add/remove flow, busy/error and catalog loading", () => {
    const m = withRoute()
    const [open, c1] = step(m, AppMessage.ClickedFxAdd())
    expect(open.sound.fx.add).toEqual({ _tag: "Open", query: "" })
    expect(open.engineCatalog._tag).toBe("Loading")
    expect(c1).toEqual([{ _tag: "LoadEngineCatalog" }])
    const [query] = step({ ...open, engineCatalog: { _tag: "Ready", engines: [] } }, AppMessage.UpdatedFxQuery({ query: "rev" }))
    expect(query.sound.fx.add).toEqual({ _tag: "Open", query: "rev" })
    const [adding, c2] = step(query, AppMessage.ClickedFxAddEngine({ deckId: 2, engineCode: "Reverb", engineName: "Reverb" }))
    expect(adding.sound.fx.busy).toBe(true)
    expect(c2).toEqual([{ _tag: "AddFx", deckId: 2, engineCode: "Reverb", engineName: "Reverb", before: 1 }])
    const stateWithFx = { ...query.z, chains: query.z.chains.map((c) => c.id === 2 ? { ...c, processors: [...c.processors, { ...c.processors[0]!, id: 999, kind: "fx" as const, name: "Delay" }] } : c) }
    const [added] = step(adding, AppMessage.FxAdded({ deckId: 2, engineName: "Reverb", before: 1, state: stateWithFx }))
    expect(added.sound.fx.busy).toBe(false)
    expect(added.sound.fx.add._tag).toBe("Closed")
    expect(added.sound.fx.error).toBeNull()
    expect(added.z.chains.find((c) => c.id === 2)?.processors.length).toBe(3)
    const [notAdded] = step(adding, AppMessage.FxAdded({ deckId: 2, engineName: "Reverb", before: 1, state: adding.z }))
    expect(notAdded.sound.fx.busy).toBe(false)
    expect(notAdded.sound.fx.add._tag).toBe("Open")
    expect(notAdded.sound.fx.error).toContain("could not add Reverb")
    const [pending] = step(open, AppMessage.ClickedFxRemove({ procId: 201 }))
    expect(pending.sound.fx.pendingRemove).toBe(201)
    expect(step(pending, AppMessage.ClickedFxRemove({ procId: 201 }))[0].sound.fx.pendingRemove).toBeNull()
    expect(step(pending, AppMessage.ClickedFxRemoveCancel())[0].sound.fx.pendingRemove).toBeNull()
    const [confirm, c3] = step(pending, AppMessage.ClickedFxRemoveConfirm({ deckId: 2, procId: 201 }))
    expect(confirm.sound.fx.busy).toBe(true)
    expect(confirm.sound.fx.pendingRemove).toBeNull()
    expect(c3).toEqual([{ _tag: "RemoveFx", deckId: 2, procId: 201, before: 1 }])
    const [removed] = step(confirm, AppMessage.FxRemoved({ deckId: 2, before: 1, state: { ...confirm.z, chains: confirm.z.chains.map((c) => c.id === 2 ? { ...c, processors: c.processors.filter((p) => p.kind === "synth") } : c) } }))
    expect(removed.sound.fx.busy).toBe(false)
    expect(removed.sound.fx.error).toBeNull()
    const [notRemoved] = step(confirm, AppMessage.FxRemoved({ deckId: 2, before: 1, state: confirm.z }))
    expect(notRemoved.sound.fx.error).toContain("could not remove")
    const [failed] = step(open, AppMessage.FxActionFailed({ operation: "add", deckId: 2, message: "nope" }))
    expect(failed.sound.fx).toMatchObject({ busy: false, error: "nope", pendingRemove: null })
    expect(step(open, AppMessage.ClickedFxAddCancel())[0].sound.fx.add._tag).toBe("Closed")
    const [params] = step(open, AppMessage.ClickedFxParams({ procId: 202 }))
    expect(params.selectedProcId).toBe(202)
    expect(params.sound.tab).toBe("params")
  })
})

describe("snapshots and ZS3", () => {
  const compactSnapshots = () => {
    const m = compact(baseModel(), "#/more/snapshots")
    const [loading, cmd] = step(m, AppMessage.ClickedMoreItem({ page: "snapshots" }))
    expect(cmd).toContainEqual({ _tag: "FetchSnapshots" })
    const [open] = step(loading, AppMessage.SnapshotsFetched({
      view: { snapshots: ["a.zss", "song.zss"], current: "a.zss", zs3: [{ id: "zs3-1", title: "Verse", index: 0 }], currentZs3: null },
    }))
    return open
  }
  test("open, fetch, save validation, overwrite, load confirm and restore", () => {
    const m = compactSnapshots()
    expect(m.snapshot._tag).toBe("Open")
    if (m.snapshot._tag !== "Open") throw new Error()
    expect(m.snapshot.state.view.snapshots).toEqual(["a.zss", "song.zss"])
    const invalid = step(m, AppMessage.UpdatedSnapshotSaveName({ value: "../bad" }))
    const [bad] = step(invalid[0], AppMessage.ClickedSnapshotSave())
    expect(bad.snapshot).toMatchObject({ _tag: "Open", state: { error: "invalid name: letters, digits, space, . _ - only (max 64 chars, .zss)" } })
    const empty = step(m, AppMessage.ClickedSnapshotSave())[0]
    expect(empty.snapshot).toMatchObject({ _tag: "Open", state: { error: "enter a snapshot name" } })
    const named = step(m, AppMessage.UpdatedSnapshotSaveName({ value: "newset" }))[0]
    const [saving, sc] = step(named, AppMessage.ClickedSnapshotSave())
    expect(saving.snapshot).toMatchObject({ _tag: "Open", state: { busy: "saving", saveName: "newset.zss", pending: { _tag: "None" } } })
    expect(sc).toEqual([{ _tag: "SaveSnapshot", name: "newset.zss", overwrite: false }])
    const [saved] = step(saving, AppMessage.SnapshotSaved({ view: { snapshots: ["a.zss", "newset.zss"], current: "newset.zss", zs3: [], currentZs3: null }, saved: "newset.zss" }))
    expect(saved.snapshot).toMatchObject({ _tag: "Open", state: { busy: "idle", notice: "saved newset.zss", saveName: "" } })
    // conflict path
    const conflict = step(m, AppMessage.UpdatedSnapshotSaveName({ value: "song.zss" }))[0]
    const [pending, pc] = step(conflict, AppMessage.ClickedSnapshotSave())
    expect(pc).toEqual([])
    expect(pending.snapshot).toMatchObject({ _tag: "Open", state: { pending: { _tag: "Overwrite", name: "song.zss" } } })
    const cancelled = step(pending, AppMessage.ClickedSnapshotCancelOverwrite())[0]
    expect(cancelled.snapshot).toMatchObject({ state: { pending: { _tag: "None" } } })
    const [overwriting, oc] = step(pending, AppMessage.ClickedSnapshotOverwriteConfirm())
    expect(oc).toEqual([{ _tag: "SaveSnapshot", name: "song.zss", overwrite: true }])
    expect(overwriting.snapshot).toMatchObject({ state: { busy: "saving", pending: { _tag: "None" } } })
    // load confirm + restore
    const [loadingPrompt] = step(m, AppMessage.ClickedSnapshotLoad({ name: "song.zss" }))
    expect(loadingPrompt.snapshot).toMatchObject({ state: { pending: { _tag: "Load", name: "song.zss" } } })
    const cancelledLoad = step(loadingPrompt, AppMessage.ClickedSnapshotLoadCancel())[0]
    expect(cancelledLoad.snapshot).toMatchObject({ state: { pending: { _tag: "None" } } })
    const [confirmLoad, lc] = step(loadingPrompt, AppMessage.ClickedSnapshotLoadConfirm({ name: "song.zss" }))
    expect(lc).toEqual([{ _tag: "LoadSnapshot", name: "song.zss" }])
    expect(confirmLoad.snapshot).toMatchObject({ state: { busy: "loading" } })
    const [loaded, restore] = step(confirmLoad, AppMessage.SnapshotLoaded({
      view: { snapshots: ["a.zss", "song.zss"], current: "song.zss", zs3: [], currentZs3: null },
      loaded: "song.zss",
    }))
    expect(loaded.snapshot).toMatchObject({ _tag: "Open", state: { busy: "idle", notice: "loaded song.zss", view: { current: "song.zss" } } })
    expect(loaded.selectedProcId).toBeNull()
    expect(loaded.sound.engineMode).toBe("presets")
    expect(restore).toEqual([{ _tag: "RefreshAll", reason: "restore" }])
    const [actionFailed] = step(confirmLoad, AppMessage.SnapshotActionFailed({ message: "timeout" }))
    expect(actionFailed.snapshot).toMatchObject({ state: { busy: "idle", error: "timeout", pending: { _tag: "None" } } })
    expect(step({ ...m, snapshot: { _tag: "Loading" } }, AppMessage.SnapshotsFetchFailed({ message: "down" }))[0].snapshot).toEqual({ _tag: "Failed", message: "down" })
    const retry = step(confirmLoad, AppMessage.ClickedRetrySnapshots())
    expect(retry[1]).toEqual([{ _tag: "FetchSnapshots" }])
    const closed = step(m, AppMessage.ClickedCloseSnapshots())
    expect(closed[0].snapshot._tag).toBe("Closed")
  })

  test("ZS3 save/load/step notices and restore", () => {
    const m = compactSnapshots()
    const [titled] = step(m, AppMessage.UpdatedZs3Title({ value: "Chorus" }))
    const [saving, sc] = step(titled, AppMessage.ClickedZs3Save())
    expect(sc).toEqual([{ _tag: "SaveZs3", title: "Chorus" }])
    expect(saving.snapshot).toMatchObject({ state: { busy: "zs3_saving" } })
    const view2 = { snapshots: ["a.zss", "song.zss"], current: "a.zss", zs3: [{ id: "zs3-1", title: "Verse", index: 0 }, { id: "zs3-2", title: "Chorus", index: 1 }], currentZs3: null }
    const [saved] = step(saving, AppMessage.Zs3Saved({ view: view2, savedZs3: "zs3-2", title: "Chorus" }))
    expect(saved.snapshot).toMatchObject({ state: { busy: "idle", zs3Title: "", notice: "saved ZS3 zs3-2 (Chorus)" } })
    const [loading, lc] = step(m, AppMessage.ClickedZs3Load({ id: "zs3-1" }))
    expect(lc).toEqual([{ _tag: "LoadZs3", id: "zs3-1" }])
    expect(loading.snapshot).toMatchObject({ state: { busy: "zs3_loading" } })
    const [loaded, rest] = step(loading, AppMessage.Zs3Loaded({ view: view2, loadedZs3: "zs3-1", requestedId: "zs3-1" }))
    expect(loaded.snapshot).toMatchObject({ state: { busy: "idle", notice: "loaded ZS3 Verse", view: view2 } })
    expect(rest).toEqual([{ _tag: "RefreshAll", reason: "restore" }])
    const [stepBusy, stc] = step(m, AppMessage.ClickedZs3Step({ forward: true }))
    expect(stc).toEqual([{ _tag: "StepZs3", forward: true }])
    const [stepped] = step(stepBusy, AppMessage.Zs3Stepped({ view: { ...view2, currentZs3: "zs3-1" }, changed: false, loadedZs3: null, message: null, forward: true }))
    expect(stepped.snapshot).toMatchObject({ state: { busy: "idle", notice: "no next ZS3" } })
    const [steppedChanged, rest2] = step(stepBusy, AppMessage.Zs3Stepped({ view: { ...view2, currentZs3: "zs3-1" }, changed: true, loadedZs3: "zs3-1", message: null, forward: false }))
    expect(steppedChanged.snapshot).toMatchObject({ state: { notice: "loaded ZS3 Verse" } })
    expect(rest2).toEqual([{ _tag: "RefreshAll", reason: "restore" }])
    const [failed] = step(saving, AppMessage.SnapshotActionFailed({ message: "nope" }))
    expect(failed.snapshot).toMatchObject({ state: { busy: "idle", error: "nope" } })
  })

  test("desktop snapshots button toggles panel and loading", () => {
    const m = baseModel()
    const [loading, c1] = step(m, AppMessage.ClickedSnapshotsButton())
    expect(loading.snapshot._tag).toBe("Loading")
    expect(c1).toEqual([{ _tag: "FetchSnapshots" }])
    const [closed] = step(loading, AppMessage.ClickedSnapshotsButton())
    expect(closed.snapshot._tag).toBe("Closed")
  })
})

describe("device routing", () => {
  test("open routing sheets, load a rule as one zone, edit zones and apply", () => {
    const m = baseModel()
    const [info] = step(m, AppMessage.ClickedDeviceChip({ name: "Launchpad X LPX DAW" }))
    expect(info.browserOverlay).toEqual({ _tag: "DeviceInfo", name: "Launchpad X LPX DAW" })
    const [route, c1] = step(m, AppMessage.ClickedDeviceChip({ name: "LPK25 MIDI 1" }))
    expect(route.browserOverlay).toEqual({ _tag: "DeviceRoute", name: "LPK25 MIDI 1" })
    expect(route.routes._tag).toBe("Loading")
    expect(c1).toEqual([{ _tag: "FetchRoutes" }])
    const [loaded] = step(route, AppMessage.RoutesLoaded({ rules: [{ dev: 1, lo: 36, hi: 60, chan: 1 }] }))
    expect(loaded.routes._tag).toBe("Ready")
    expect(loaded.routeDrafts).toEqual([{ dev: 1, zones: [{ lo: "36", hi: "60", chan: 1 }] }])
    // Existing single rule is editable as one zone; hi=0 is valid.
    const [lo] = step(loaded, AppMessage.UpdatedRouteLo({ dev: 1, zone: 0, value: "0" }))
    const [hi] = step(lo, AppMessage.UpdatedRouteHi({ dev: 1, zone: 0, value: "0" }))
    expect(hi.routeDrafts).toEqual([{ dev: 1, zones: [{ lo: "0", hi: "0", chan: 1 }] }])
    const [apply, ac] = step(hi, AppMessage.ClickedRouteApply({ deviceName: "LPK25 MIDI 1", capture: 1, zmip: 0 }))
    expect(ac).toEqual([{
      _tag: "ConfigureDeviceZones",
      deviceName: "LPK25 MIDI 1",
      capture: 1,
      zmip: 0,
      zones: [{ lo: 0, hi: 0, chan: 1 }],
      context: "overlay",
    }])
    expect(apply.routeDraftError).toBeNull()
    // Add a second zone, edit its range and target deck, then remove it.
    const [added] = step(hi, AppMessage.ClickedRouteAddZone({ dev: 1 }))
    expect(added.routeDrafts[0]?.zones).toHaveLength(2)
    const [z1lo] = step(added, AppMessage.UpdatedRouteLo({ dev: 1, zone: 1, value: "61" }))
    const [z1hi] = step(z1lo, AppMessage.UpdatedRouteHi({ dev: 1, zone: 1, value: "127" }))
    const [z1deck] = step(z1hi, AppMessage.SelectedRouteZoneDeck({ dev: 1, zone: 1, chan: 2 }))
    expect(z1deck.routeDrafts[0]?.zones[1]).toEqual({ lo: "61", hi: "127", chan: 2 })
    const [removed] = step(z1deck, AppMessage.ClickedRouteRemoveZone({ dev: 1, zone: 1 }))
    expect(removed.routeDrafts[0]?.zones).toEqual([{ lo: "0", hi: "0", chan: 1 }])
    // The last zone cannot be removed.
    expect(step(removed, AppMessage.ClickedRouteRemoveZone({ dev: 1, zone: 0 }))[0].routeDrafts).toEqual(removed.routeDrafts)
    // Cap at 8 zones.
    let capped = added
    for (let i = 0; i < 10; i++) capped = step(capped, AppMessage.ClickedRouteAddZone({ dev: 1 }))[0]
    expect(capped.routeDrafts[0]?.zones).toHaveLength(8)
  })

  test("mode switches, zone validation errors and compact page context", () => {
    const loaded: AppModel = {
      ...baseModel(),
      routes: { _tag: "Ready", rules: [{ dev: 1, lo: 36, hi: 60, chan: 1 }] },
      routeDrafts: [{ dev: 1, zones: [{ lo: "36", hi: "60", chan: 1 }] }],
    }
    const compactPage: AppModel = compact({ ...loaded, routeDrafts: [], browserOverlay: { _tag: "Closed" } }, "#/more/device/LPK25%20MIDI")
    // Selecting zones creates a default draft from the loaded rules.
    const [zonesMode, zc] = step(compactPage, AppMessage.SelectedDeviceRouteMode({ deviceName: "LPK25 MIDI 1", capture: 1, zmip: 0, mode: { _tag: "Zones" } }))
    expect(zc).toEqual([])
    expect(zonesMode.routeDrafts).toEqual([{ dev: 1, zones: [{ lo: "36", hi: "60", chan: 1 }] }])
    // A capture with no rules gets one default full-range zone on the first deck channel.
    const [fresh] = step(compactPage, AppMessage.SelectedDeviceRouteMode({ deviceName: "LPK25 MIDI 1", capture: 4, zmip: 0, mode: { _tag: "Zones" } }))
    expect(fresh.routeDrafts).toEqual([{ dev: 4, zones: [{ lo: "0", hi: "127", chan: 0 }] }])
    // Follow/Native configure immediately with compact page context.
    const [pageMode, c3] = step(compactPage, AppMessage.SelectedDeviceRouteMode({ deviceName: "LPK25 MIDI 1", capture: 1, zmip: 0, mode: { _tag: "Follow" } }))
    expect(c3).toEqual([{
      _tag: "ConfigureDevice",
      deviceName: "LPK25 MIDI 1",
      capture: 1,
      zmip: 0,
      mode: { _tag: "Follow" },
      context: "page",
    }])
    expect(pageMode.routeDraftError).toBeNull()
    const [native, c4] = step(loaded, AppMessage.SelectedDeviceRouteMode({ deviceName: "LPK25 MIDI 1", capture: 1, zmip: 0, mode: { _tag: "Native" } }))
    expect(c4[0]).toMatchObject({ _tag: "ConfigureDevice", mode: { _tag: "Native" }, context: "overlay" })
    void native
    // Invalid drafts (bad number, lo > hi, duplicate exact tuple) never send a command.
    const invalidCases: ReadonlyArray<ReadonlyArray<{ lo: string; hi: string; chan: number }>> = [
      [{ lo: "", hi: "60", chan: 1 }],
      [{ lo: "70", hi: "60", chan: 1 }],
      [{ lo: "0", hi: "127", chan: 1 }, { lo: "0", hi: "127", chan: 1 }],
    ]
    for (const zones of invalidCases) {
      const bad: AppModel = { ...loaded, routeDrafts: [{ dev: 1, zones }] }
      const [state, cmds] = step(bad, AppMessage.ClickedRouteApply({ deviceName: "LPK25 MIDI 1", capture: 1, zmip: 0 }))
      expect(cmds).toEqual([])
      expect(state.routeDraftError).not.toBeNull()
    }
    // Overlapping layers on different channels are valid.
    const layered: AppModel = {
      ...loaded,
      routeDrafts: [{ dev: 1, zones: [{ lo: "0", hi: "127", chan: 1 }, { lo: "48", hi: "72", chan: 2 }] }],
    }
    const [, layeredCmds] = step(layered, AppMessage.ClickedRouteApply({ deviceName: "LPK25 MIDI 1", capture: 1, zmip: 0 }))
    expect(layeredCmds[0]).toMatchObject({
      _tag: "ConfigureDeviceZones",
      zones: [{ lo: 0, hi: 127, chan: 1 }, { lo: 48, hi: 72, chan: 2 }],
    })
  })

  test("configured applies routes, devFollow persistence and closes overlay only there", () => {
    const base = baseModel()
    const overlay: AppModel = { ...base, browserOverlay: { _tag: "DeviceRoute", name: "LPK25 MIDI 1" }, routes: { _tag: "Ready", rules: [] } }
    const [follow, cf] = step(overlay, AppMessage.DeviceConfigured({
      deviceName: "LPK25 MIDI 1",
      capture: 1,
      zmip: 0,
      mode: { _tag: "Follow" },
      context: "overlay",
      rules: [{ dev: 1, lo: 0, hi: 127, chan: 0 }],
      state: null,
    }))
    expect(follow.browserOverlay._tag).toBe("Closed")
    expect(follow.devFollow).toEqual([0])
    expect(cf).toEqual([{ _tag: "SavePref", key: "devFollow", value: '{"0":true}' }])
    expect(follow.routes).toEqual({ _tag: "Ready", rules: [{ dev: 1, lo: 0, hi: 127, chan: 0 }] })
    expect(follow.routeDrafts).toEqual([{ dev: 1, zones: [{ lo: "0", hi: "127", chan: 0 }] }])
    const [followAgain] = step(follow, AppMessage.DeviceConfigured({
      deviceName: "LPK25 MIDI 1",
      capture: 1,
      zmip: 0,
      mode: { _tag: "Native" },
      context: "page",
      rules: [],
      state: null,
    }))
    expect(followAgain.devFollow).toEqual([])
    expect(followAgain.routeDrafts).toEqual([])
    expect(followAgain.browserOverlay._tag).toBe("Closed")
    const failed = step(overlay, AppMessage.DeviceConfigureFailed({ deviceName: "LPK25 MIDI 1", message: "nope" }))
    expect(failed[0].status.tone).toBe("err")
    expect(failed[0].routes).toEqual({ _tag: "Failed", message: "nope" })
    expect(step(overlay, AppMessage.ClickedRetryRoutes())[1]).toEqual([{ _tag: "FetchRoutes" }])
  })
})

describe("desktop overlays and presets", () => {
  test("presets overlay load, bank select, choose and failure", () => {
    const m = baseModel()
    const [opened, c1] = step(m, AppMessage.ClickedDeckCardPresets({ deckId: 2 }))
    expect(opened.browserOverlay).toMatchObject({ _tag: "Presets", deckId: 2, loading: true })
    expect(c1).toEqual([{ _tag: "LoadOverlayPresetBanks", deckId: 2 }, { _tag: "FetchFavorites" }])
    const [loaded] = step(opened, AppMessage.OverlayPresetBanksLoaded({ deckId: 2, banks: [{ index: 0, name: "A" }], bank: 0, presets: [{ index: 0, name: "P" }] }))
    expect(loaded.browserOverlay).toMatchObject({ _tag: "Presets", loading: false, presets: [{ index: 0, name: "P" }] })
    expect(step(loaded, AppMessage.SelectedOverlayBank({ bank: 1 }))[1]).toEqual([{ _tag: "LoadOverlayPresetBank", deckId: 2, bank: 1 }])
    const [bankLoaded] = step(step(loaded, AppMessage.SelectedOverlayBank({ bank: 1 }))[0], AppMessage.OverlayPresetBankLoaded({ deckId: 2, bank: 1, presets: [{ index: 3, name: "Q" }] }))
    expect(bankLoaded.browserOverlay).toMatchObject({ _tag: "Presets", bank: 1, presets: [{ index: 3, name: "Q" }] })
    expect(step(loaded, AppMessage.ClickedOverlayPreset({ index: 0 }))[1]).toEqual([
      { _tag: "ChooseOverlayPreset", deckId: 2, bank: 0, index: 0 },
      { _tag: "RecordRecent", engine: "ZynAddSubFX", bank: "A", preset: "P", name: "A/P" },
    ])
    const [chosen] = step(loaded, AppMessage.OverlayPresetChosen({ state: loaded.z }))
    expect(chosen.browserOverlay._tag).toBe("Closed")
    const failed = step(loaded, AppMessage.OverlayPresetsFailed({ deckId: 2, message: "nope" }))
    expect(failed[0].browserOverlay).toMatchObject({ _tag: "Presets", loading: false, error: "nope" })
    const [noSynth] = step(m, AppMessage.ClickedDeckCardPresets({ deckId: 3 }))
    void noSynth
    const noDeckSyn = { ...m, z: { ...m.z, chains: m.z.chains.map((c) => c.id === 3 ? { ...c, processors: [] } : c) } }
    const [engFallback, ef] = step(noDeckSyn, AppMessage.ClickedDeckCardPresets({ deckId: 3 }))
    expect(engFallback.browserOverlay).toMatchObject({ _tag: "Engines", deckId: 3 })
    expect(tags(ef)).toEqual(["LoadEngineCatalog"])
  })

  test("deck sheet sound actions navigate with replace history and load appropriate panes", () => {
    const m = compact(baseModel(), "#/play")
    const open = step(m, AppMessage.ClickedDeckPill())[0]
    const [presets, c1] = step(open, AppMessage.ClickedDeckSheetPresets({ deckId: 3 }))
    expect(presets.focusDeckId).toBe(3)
    expect(presets.sheet._tag).toBe("Closed")
    expect(presets.location.hash).toBe("#/sound/presets")
    expect(presets.sound.presets).toMatchObject({ _tag: "Loading", deckId: 3, synthName: "RipplerX" })
    expect(tags(c1)).toContain("HistoryReplace")
    expect(tags(c1)).toContain("ControlFocus")
    expect(tags(c1)).toContain("LoadSoundPresets")
    const [instrument, c2] = step(open, AppMessage.ClickedDeckSheetInstrument({ deckId: 3 }))
    expect(instrument.sound.engineMode).toBe("engines")
    expect(instrument.location.hash).toBe("#/sound/presets")
    const fi = c2.find((c): c is Extract<CoreCmd, { _tag: "LoadSoundPresets" }> => c._tag === "LoadSoundPresets")
    expect(fi).toBeUndefined()
    expect(tags(c2)).toContain("LoadEngineCatalog")
    const [fx] = step(open, AppMessage.ClickedDeckSheetFx({ deckId: 3 }))
    expect(fx.location.hash).toBe("#/sound/fx")
    expect(fx.sound.tab).toBe("fx")
  })

  test("follow focus, panics and misc topbar state", async () => {
    const m = baseModel()
    const [follow, fc] = step(m, AppMessage.ClickedFollowButton())
    expect(follow.followFocus).toBe(true)
    expect(fc).toEqual([{ _tag: "ControlFollow", on: true, zmip: null }, { _tag: "SavePref", key: "followFocus", value: "1" }])
    const [full] = step(m, AppMessage.ClickedFullscreenButton())
    expect(full).toEqual(m)
    expect(step(m, AppMessage.ClickedFullscreenButton())[1]).toEqual([{ _tag: "ToggleFullscreen" }])
    const [fs] = step(m, AppMessage.ClickedDeckCard({ deckId: 2 }))
    expect(fs.focusDeckId).toBe(2)
    expect(step(m, AppMessage.ClickedCloseBrowserOverlay())[0].browserOverlay._tag).toBe("Closed")
    expect(step(m, AppMessage.SelectedRackProc({ procId: 202 }))[0].selectedProcId).toBe(202)
  })

  test("Escape closes each overlay kind and is a no-op when nothing is open", () => {
    const press = (overrides: Partial<AppModel> = {}) => {
      const m: AppModel = { ...baseModel(), ...overrides }
      const msg = keyDownMessage(m, {
        key: "Escape",
        code: "Escape",
        editable: false,
        repeat: false,
      })
      return msg === undefined ? m : step(m, msg)[0]
    }
    expect(press({ browserOverlay: { _tag: "LpHelp" } }).browserOverlay._tag).toBe("Closed")
    expect(press({ mixerOpen: true }).mixerOpen).toBe(false)
    expect(press({ snapshot: { _tag: "Loading" } }).snapshot._tag).toBe("Closed")
    expect(
      press({ seqSceneDialog: { _tag: "Rename", index: 1, value: "Verse", error: null } })
        .seqSceneDialog,
    ).toEqual({ _tag: "None" })
    expect(press({ seqSceneDialog: { _tag: "ConfirmRemove", index: 1 } }).seqSceneDialog).toEqual({
      _tag: "None",
    })
    expect(press({ healthOpen: true }).healthOpen).toBe(false)
    expect(press({ setlistOpen: true }).setlistOpen).toBe(false)
    expect(press({ sheet: { _tag: "Monitor" } }).sheet).toEqual({ _tag: "Closed" })
    const idle = baseModel()
    expect(press()).toEqual(idle)
  })
})

describe("server push messages", () => {
  test("SeqRecordPushed ignores status that races a pending action", () => {
    const m = { ...baseModel(), seq: { ...baseModel().seq, record: { ...baseModel().seq.record, pending: 1 } } }
    const status = seqRecordStatusFixture({ recording: true, phrase: 0, quantize: 0.5 })
    expect(step(m, AppMessage.SeqRecordPushed({ status }))).toEqual([m, []])
    const idle = baseModel()
    const [next] = step(idle, AppMessage.SeqRecordPushed({ status }))
    expect(next.seq.record.recording).toBe(true)
    expect(next.seq.record.quantize).toBe(0.5)
  })

  test("SeqScenesPushed refreshes scenes unless a scene mutation is loading", () => {
    const m = baseModel()
    const [next, cmds] = step(m, AppMessage.SeqScenesPushed())
    expect(next).toBe(m)
    expect(tags(cmds)).toEqual(["FetchSeqScenes"])
    const busy = { ...m, seq: { ...m.seq, scenesBusy: true } }
    expect(step(busy, AppMessage.SeqScenesPushed())).toEqual([busy, []])
  })

  test("EventsReconnected resyncs pushed resources", () => {
    const m = baseModel()
    const [next, cmds] = step(m, AppMessage.EventsReconnected())
    expect(next).toBe(m)
    expect(tags(cmds)).toEqual([
      "RefreshAll",
      "FetchSeqScenes",
      "FetchSeqTiming",
      "FetchSeqRecord",
      "FetchSeqArrangement",
    ])
  })

  test("stale seq snapshots cannot overwrite a newer applied revision", () => {
    const base = baseModel()
    const state = { ...base.seq, ...seqStateFixture(), stateRev: 0 }
    const m = { ...base, seq: state }
    const newer = applySeqState(m.seq, { ...seqStateFixture({ tempo: 99 }), rev: 10 }, decksOf(m))
    expect(newer.stateRev).toBe(10)
    const older = applySeqState(newer, { ...seqStateFixture({ tempo: 120 }), rev: 9 }, decksOf(m))
    expect(older).toBe(newer)
    expect(older.tempo).toBe(99)
  })
})
