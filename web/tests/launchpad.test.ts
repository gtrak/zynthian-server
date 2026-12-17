import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { EMPTY_LP, type LpState } from "../domain/model.js"
import { RawLpState, normalizeLpState } from "../core/normalize.js"
import {
  SETLIST_PAGE_SIZE,
  activeSetlistIndex,
  isPlayheadCell,
  padHint,
  padModeLabel,
  padTitle,
  padsHeaderText,
  setlistActiveTitle,
  setlistSlotIndex,
} from "../core/launchpad.js"

describe("launchpad setlist mirror state", () => {
  test("normalizes setlist page, active id and items defensively", () => {
    const raw = Schema.decodeUnknownSync(RawLpState)({
      ok: true,
      padMode: "setlist",
      mixFn: "none",
      setlistPage: 9,
      setlistActiveId: "sl-2",
      setlistItems: [
        { id: "sl-1", title: "Intro" },
        { id: "sl-2", title: "Verse" },
        { id: "", title: "blank" },
        { title: "no id" },
      ],
    })
    const lp = normalizeLpState(raw)
    expect(lp.padMode).toBe("setlist")
    expect(lp.setlistPage).toBe(1)
    expect(lp.setlistActiveId).toBe("sl-2")
    expect(lp.setlistItems).toEqual([
      { id: "sl-1", title: "Intro" },
      { id: "sl-2", title: "Verse" },
    ])

    const empty = normalizeLpState(Schema.decodeUnknownSync(RawLpState)({}))
    expect(empty.padMode).toBe("stepper")
    expect(empty.setlistPage).toBe(0)
    expect(empty.setlistActiveId).toBeNull()
    expect(empty.setlistItems).toEqual([])

    const low = normalizeLpState(
      Schema.decodeUnknownSync(RawLpState)({ padMode: "setlist", setlistPage: -3, setlistItems: [] }),
    )
    expect(low.setlistPage).toBe(0)
    expect(low.setlistActiveId).toBeNull()
  })

  test("maps slots pages and resolves the active item", () => {
    const lp: LpState = {
      ...EMPTY_LP,
      padMode: "setlist",
      setlistPage: 1,
      setlistActiveId: "sl-66",
      setlistItems: [
        { id: "sl-1", title: "Intro" },
        { id: "sl-66", title: "Finale" },
      ],
    }
    expect(setlistSlotIndex(lp, 0)).toBe(SETLIST_PAGE_SIZE)
    expect(setlistSlotIndex(lp, 63)).toBe(127)
    expect(activeSetlistIndex(lp)).toBe(1)
    expect(setlistActiveTitle(lp)).toBe("Finale")
    expect(activeSetlistIndex({ ...lp, setlistActiveId: null })).toBeNull()
    expect(setlistActiveTitle({ ...lp, setlistActiveId: "gone" })).toBeNull()
  })

  test("labels, header, hints and playhead reflect setlist mode", () => {
    const lp: LpState = {
      ...EMPTY_LP,
      padMode: "setlist",
      setlistPage: 1,
      setlistActiveId: "sl-66",
      setlistItems: [
        { id: "sl-1", title: "Intro" },
        { id: "sl-66", title: "Finale" },
      ],
    }
    expect(padModeLabel("setlist")).toBe("Setlist")
    expect(padModeLabel("roll")).toBe("Piano roll")
    expect(padTitle("none", "setlist")).toBe("SETLIST")
    expect(padTitle("volume", "setlist")).toBe("MIXER")

    const header = padsHeaderText(lp, "none", "setlist", false, null)
    expect(header.title).toBe("SETLIST")
    expect(header.detail).toContain("page 2/2")
    expect(header.detail).toContain("2 items")
    expect(header.detail).toContain("Finale")
    expect(header.state).toBe("○ setlist")
    expect(padsHeaderText({ ...lp, playing: true }, "none", "setlist", true, null).state).toBe("● playing")

    expect(padHint("setlist", "none")).toContain("recall item")

    // No playhead overlay in setlist mode; stepper/roll keep theirs.
    expect(isPlayheadCell({ ...lp, playing: true, step: 1, padPage: 0 }, 0)).toBe(false)
    expect(isPlayheadCell({ ...EMPTY_LP, padMode: "stepper", playing: true, step: 1, padPage: 0 }, 8)).toBe(true)
    expect(isPlayheadCell({ ...EMPTY_LP, padMode: "roll", playing: true, step: 1, padPage: 0 }, 1)).toBe(true)
    expect(isPlayheadCell({ ...EMPTY_LP, padMode: "notes", playing: true, step: 1, padPage: 0 }, 1)).toBe(false)
  })
})
