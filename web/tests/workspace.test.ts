import { describe, expect, test } from "bun:test"
import { DEFAULT_PROPS, EMPTY_MODEL } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { update } from "../core/update.js"
import { isCompactViewport, routeHash, routeOfHash, routeTab } from "../core/navigation.js"
import { mtabOfModel } from "../core/selectors.js"
import { baseModel } from "./fixtures.js"

const tags = (cmds: ReadonlyArray<{ readonly _tag: string }>) => cmds.map((c) => c._tag)
const step = (m: ReturnType<typeof baseModel>, msg: AppMessage) => update(m, msg)

describe("sequencer workspace", () => {
  test("collapse state and message are gone; visibility follows the seq route", () => {
    const empty = EMPTY_MODEL(DEFAULT_PROPS)
    expect("seqCollapsed" in empty).toBe(false)
    expect("ClickedSeqCollapseButton" in AppMessage).toBe(false)
    expect(mtabOfModel(baseModel())).toBe("play")
    expect(mtabOfModel({ ...baseModel(), location: { hash: "#/seq", historySheet: null, from: null } })).toBe("seq")
    expect(routeTab(routeOfHash("#/seq"))).toBe("seq")
    expect(routeHash({ _tag: "Seq" })).toBe("#/seq")
  })

  test("compact entry from another tab fetches scenes/timing once and back closes to play", () => {
    const compact = {
      ...baseModel(),
      viewport: { width: 390, height: 844 },
      location: { hash: "#/sound/presets", historySheet: null, from: "#/play" },
    }
    const [entered, enterCmds] = step(compact, AppMessage.ClickedNavTab({ tab: "seq" }))
    expect(entered.location.hash).toBe("#/seq")
    expect(entered.location.from).toBe("#/sound/presets")
    expect(tags(enterCmds)).toEqual([
      "HistoryPush",
      "FetchSeqScenes",
      "FetchSeqTiming",
      "FetchSeqRecord",
      "FetchSeqArrangement",
    ])
    const [closed, closeCmds] = step(entered, AppMessage.ClickedNavTab({ tab: "play" }))
    expect(closed.location.hash).toBe("#/play")
    expect(closed.location.from).toBe("#/seq")
    expect(closeCmds).toEqual([
      { _tag: "HistoryPush", hash: "#/play", sameUrl: false, historySheet: null, from: "#/seq" },
    ])
  })

  test("desktop workspace and compact strip use the viewport breakpoint", () => {
    expect(isCompactViewport({ width: 1400, height: 900 })).toBe(false)
    expect(isCompactViewport({ width: 900, height: 900 })).toBe(false)
    expect(isCompactViewport({ width: 899, height: 900 })).toBe(true)
    expect(isCompactViewport({ width: 390, height: 844 })).toBe(true)
    expect(isCompactViewport({ width: 932, height: 430 })).toBe(true)
  })
})
