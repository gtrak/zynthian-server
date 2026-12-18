import { describe, expect, test } from "bun:test"
import { DEFAULT_PROPS, EMPTY_MODEL, type AppModel, type HealthReport } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd } from "../domain/commands.js"
import { update } from "../core/update.js"
import { normalizeHealth, normalizeHealthLevel } from "../core/normalize.js"
import { healthButtonOf, healthDetailText } from "../core/selectors.js"
import { keyDownMessage } from "../core/shortcuts.js"
import { baseModel, bootstrappedMsg, healthReportFixture } from "./fixtures.js"

const tags = (cmds: ReadonlyArray<CoreCmd>) => cmds.map((c) => c._tag)
const step = (m: AppModel, msg: AppMessage) => update(m, msg)
const compact = (m: AppModel, hash = "#/play"): AppModel => ({
  ...m,
  viewport: { width: 390, height: 844 },
  location: { ...m.location, hash },
})

const bootWith = (
  health: HealthReport | null,
  healthError: string | null,
): AppMessage => {
  const base = bootstrappedMsg()
  if (base._tag !== "Bootstrapped") throw new Error("fixture must bootstrap")
  return AppMessage.Bootstrapped({ ...base, health, healthError })
}

describe("health normalization", () => {
  test("valid raw report keeps levels, summary, timestamp and checks", () => {
    const report = normalizeHealth({
      ok: true,
      summary: "ok with 1 warning: power",
      ts: 1700000123.7,
      checks: [
        { id: "jack", label: "JACK", level: "ok", detail: "2 device(s)" },
        { id: "power", label: "Power", level: "warn", detail: "throttled=0x50000" },
      ],
    })
    expect(report.ok).toBe(true)
    expect(report.summary).toBe("ok with 1 warning: power")
    expect(report.ts).toBe(1700000124)
    expect(report.checks).toEqual([
      { id: "jack", label: "JACK", level: "ok", detail: "2 device(s)" },
      { id: "power", label: "Power", level: "warn", detail: "throttled=0x50000" },
    ])
  })

  test("unknown or missing levels fall back to warn and ok derives from failures", () => {
    expect(normalizeHealthLevel("ok")).toBe("ok")
    expect(normalizeHealthLevel("warn")).toBe("warn")
    expect(normalizeHealthLevel("fail")).toBe("fail")
    expect(normalizeHealthLevel("bogus")).toBe("warn")
    expect(normalizeHealthLevel(undefined)).toBe("warn")

    const fallback = normalizeHealth({
      checks: [
        { id: "jack", level: "ok", detail: "ok" },
        { id: "", label: "", level: "unknown", detail: null },
        { level: "fail" },
      ],
    })
    expect(fallback.checks[1]).toEqual({
      id: "check-1",
      label: "check-1",
      level: "warn",
      detail: "",
    })
    expect(fallback.checks[2]).toEqual({
      id: "check-2",
      label: "check-2",
      level: "fail",
      detail: "",
    })
    // A fail anywhere forces ok=false even if the server claimed true.
    expect(fallback.ok).toBe(false)
    expect(fallback.summary).toBe("1 check failed")
    expect(fallback.ts).toBe(0)

    const warnsOnly = normalizeHealth({
      ok: false,
      checks: [{ id: "power", level: "nope" }],
    })
    expect(warnsOnly.ok).toBe(false)
    expect(warnsOnly.summary).toBe("ok with 1 warning")

    const noChecks = normalizeHealth({})
    expect(noChecks.ok).toBe(true)
    expect(noChecks.summary).toBe("all systems ok")
    expect(noChecks.checks).toEqual([])
  })

  test("health button label reflects state and levels", () => {
    expect(healthButtonOf({ _tag: "Idle" }).text).toBe("health")
    expect(healthButtonOf({ _tag: "Loading" }).text).toBe("health…")
    const failed = healthButtonOf({ _tag: "Failed", message: "down" })
    expect(failed.tone).toBe("fail")
    expect(failed.text).toBe("health ?")

    const warnReport = healthReportFixture({
      ok: true,
      summary: "ok with 1 warning: routes",
      checks: [
        { id: "jack", label: "JACK", level: "ok", detail: "" },
        { id: "routes", label: "Routes", level: "warn", detail: "" },
      ],
    })
    const warn = healthButtonOf({ _tag: "Ready", report: warnReport })
    expect(warn.tone).toBe("warn")
    expect(warn.text).toBe("health warn (1)")
    expect(warn.title).toBe("ok with 1 warning: routes")

    const failReport = healthReportFixture({
      ok: false,
      summary: "1 check failed: bridge",
      checks: [
        { id: "jack", label: "JACK", level: "ok", detail: "" },
        { id: "bridge", label: "Bridge", level: "fail", detail: "" },
      ],
    })
    const fail = healthButtonOf({ _tag: "Ready", report: failReport })
    expect(fail.tone).toBe("fail")
    expect(fail.text).toBe("health fail (1)")

    const ok = healthButtonOf({ _tag: "Ready", report: healthReportFixture() })
    expect(ok.tone).toBe("ok")
    expect(ok.text).toBe("health ok")

    // No device routes is the expected native channel-routing state, not an alarm.
    const benignRoutes = healthReportFixture({
      summary: "ok with 1 warning: routes",
      checks: [
        {
          id: "routes",
          label: "Routes",
          level: "warn",
          detail: "no device routes (native MIDI channel routing)",
        },
      ],
    })
    const benign = healthButtonOf({ _tag: "Ready", report: benignRoutes })
    expect(benign.tone).toBe("ok")
    expect(benign.text).toBe("health ok")
    expect(healthDetailText(benignRoutes.checks[0]!)).toContain("no action needed")
  })
})

describe("health update transitions", () => {
  test("bootstrap stores the health report or its error", () => {
    const model = baseModel()
    const report = healthReportFixture({ summary: "all systems ok" })
    const [ready, cmds] = step(model, bootWith(report, null))
    expect(ready.health).toEqual({ _tag: "Ready", report })
    expect(tags(cmds)).not.toContain("FetchHealth")

    const [failed] = step(model, bootWith(null, "health down"))
    expect(failed.health).toEqual({ _tag: "Failed", message: "health down" })

    const [idle] = step(model, bootWith(null, null))
    expect(idle.health._tag).toBe("Idle")
  })

  test("open/close/retry and escape drive health fetches", () => {
    const m = baseModel()
    const [opened, c1] = step(m, AppMessage.ClickedHealthButton())
    expect(opened.healthOpen).toBe(true)
    expect(opened.health._tag).toBe("Loading")
    expect(tags(c1)).toEqual(["FetchHealth"])

    // Second click toggles closed without discarding the stored state.
    const [closed, c2] = step(opened, AppMessage.ClickedHealthButton())
    expect(closed.healthOpen).toBe(false)
    expect(closed.health._tag).toBe("Loading")
    expect(c2).toEqual([])

    const [closedAgain] = step(closed, AppMessage.ClickedCloseHealth())
    expect(closedAgain).toEqual(closed)

    const [retried, c3] = step(baseModel(), AppMessage.ClickedRetryHealth())
    expect(retried.health._tag).toBe("Loading")
    expect(tags(c3)).toEqual(["FetchHealth"])

    const escape = keyDownMessage(opened, {
      key: "Escape",
      code: "Escape",
      editable: false,
      repeat: false,
    })
    expect(escape).toEqual(AppMessage.ClickedCloseHealth())
    const [closedByEsc] = step(opened, escape ?? AppMessage.ClickedCloseHealth())
    expect(closedByEsc.healthOpen).toBe(false)

    // Escape still closes an open sheet first.
    const withSheet: AppModel = { ...opened, sheet: { _tag: "LpHelp" } }
    const sheetEscape = keyDownMessage(withSheet, {
      key: "Escape",
      code: "Escape",
      editable: false,
      repeat: false,
    })
    expect(sheetEscape).toEqual(AppMessage.ShortcutCloseSheet())
  })

  test("fetched/failed results only apply while loading", () => {
    const report = healthReportFixture()
    const loading: AppModel = { ...baseModel(), healthOpen: true, health: { _tag: "Loading" } }
    const [ready] = step(loading, AppMessage.HealthFetched({ report }))
    expect(ready.health).toEqual({ _tag: "Ready", report })
    // Opened panel stays open after the result lands.
    expect(ready.healthOpen).toBe(true)

    const [failed] = step(loading, AppMessage.HealthFetchFailed({ message: "timeout" }))
    expect(failed.health).toEqual({ _tag: "Failed", message: "timeout" })

    // Stale results outside Loading are ignored.
    expect(step(failed, AppMessage.HealthFetched({ report }))).toEqual([failed, []])
    expect(step(ready, AppMessage.HealthFetchFailed({ message: "late" }))).toEqual([ready, []])
    const idle = baseModel()
    expect(step(idle, AppMessage.HealthFetched({ report }))).toEqual([idle, []])
  })

  test("compact More → About fetches health on entry without duplicating bootstrap", () => {
    const m = compact({ ...baseModel(), health: { _tag: "Ready", report: healthReportFixture() } }, "#/more")
    const [about, cmds] = step(m, AppMessage.ClickedMoreItem({ page: "about" }))
    expect(about.location.hash).toBe("#/more/about")
    expect(about.health._tag).toBe("Loading")
    expect(tags(cmds)).toContain("FetchHealth")

    // A deep link to About at boot relies on the Bootstrap fetch only.
    const deep = compact(EMPTY_MODEL(DEFAULT_PROPS), "#/more/about")
    const [booted, bootCmds] = step(deep, bootstrappedMsg())
    expect(booted.health._tag).toBe("Ready")
    expect(tags(bootCmds)).not.toContain("FetchHealth")
  })

  test("health panel panic button emits the shared panic command", () => {
    const [held] = step(baseModel(), AppMessage.ShortcutKeyDown({ key: "a", semitone: 0 }))
    const [panicked, cmds] = step(held, AppMessage.ClickedPanicButton())
    expect(panicked.keyboard.activeUi).toEqual([])
    expect(tags(cmds)).toEqual(["MidiPanic", "MidiSynth"])
  })
})
