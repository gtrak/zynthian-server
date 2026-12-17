// Desktop/mobile capability parity matrix.
//
// The desktop shell (topbar + deck rail + rack + overlays) and the compact
// shell (bottom tabs + pushed More pages) expose the same product capabilities
// through deliberately different selectors.  This suite asserts that matrix
// against the simulator or a live box and checks there is no horizontal
// overflow at every standard viewport.

import { afterAll, beforeAll, expect, test } from "bun:test"
import type { Browser } from "playwright-core"
import * as H from "./helpers.js"

const browserTest = test.if(H.browserAvailable)
let browser: Browser | null = null

beforeAll(async () => {
  if (!H.browserAvailable) return
  await H.resetSim()
  browser = await H.launchBrowser()
})

afterAll(async () => {
  if (browser) await browser.close().catch(() => {})
  if (H.isSim) await H.resetSim()
})

const requireBrowser = (): Browser => {
  if (browser === null) throw new Error("Chromium browser was not launched")
  return browser
}

const IGNORED_DEVICE = /zynseq|zynsmf|CV\/Gate|webui|Router Feedback|Step Sequencer|MIDI player/i

const physicalDeviceNames = (state: any): string[] => {
  const names = new Set<string>()
  for (const device of (state?.zynthian?.devices ?? []) as any[]) {
    const raw = String(device.name ?? device.uid ?? "")
    if (raw === "" || IGNORED_DEVICE.test(raw)) continue
    const short = raw
      .replace(/\s+(LPX(\s+(DAW|MIDI))?)\s*\d*$/i, "")
      .replace(/\s+\d+$/, "")
      .trim()
    names.add(short || raw)
  }
  return [...names]
}

const moreItem = (page: any, label: string) =>
  page
    .locator("#m-more-body .m-more-item")
    .filter({ has: page.locator("b", { hasText: label }) })

browserTest("desktop and compact expose the full capability matrix", async () => {
  const state = await H.getState()
  const decks = H.decksOfState(state)
  const focused = H.focusedDeckOf(state)
  if (!focused) throw new Error("no focused deck available")
  const fxCount = H.fxOfDeck(focused).length
  const devices = physicalDeviceNames(state)

  const desktop = await H.openApp(requireBrowser(), H.VIEWPORTS.desktop, "#/play")
  const compact = await H.openApp(requireBrowser(), H.VIEWPORTS.compact, "#/play")
  try {
    // --- Shell differences -------------------------------------------------
    expect(await desktop.page.locator("#topbar").isVisible()).toBe(true)
    expect(await desktop.page.locator("#m-nav").isVisible()).toBe(false)
    expect(await desktop.page.locator("#m-header").isVisible()).toBe(false)
    expect(await compact.page.locator("#topbar").isVisible()).toBe(false)
    expect(await compact.page.locator("#m-nav").isVisible()).toBe(true)
    expect(await compact.page.locator("#m-header").isVisible()).toBe(true)
    expect(await compact.page.locator("#decks").isVisible()).toBe(false)
    expect(await compact.page.locator("#rack").isVisible()).toBe(false)
    // Desktop-only topbar buttons are hidden by the compact shell.
    for (const id of ["#mixer-btn", "#snap-btn", "#setlist-btn", "#health-btn", "#seq-btn"]) {
      expect(await compact.page.locator(id).isVisible(), `${id} hidden compact`).toBe(false)
    }

    // --- Octave +/- and Launchpad help ------------------------------------
    for (const page of [desktop.page, compact.page]) {
      await H.waitVisible(page, "#oct-down")
      await H.waitVisible(page, "#oct-up")
      await H.waitVisible(page, "#oct-label")
      await H.waitVisible(page, "#lp-help-btn")
    }

    // --- Presets path ------------------------------------------------------
    await H.waitVisible(
      desktop.page,
      '#decks .deck.focused .deck-actions button[aria-label="previous preset"]',
    )
    await H.waitVisible(
      desktop.page,
      '#decks .deck.focused .deck-actions button[aria-label="next preset"]',
    )
    await desktop.page
      .locator("#decks .deck.focused .deck-actions button", { hasText: "presets" })
      .click()
    await H.waitVisible(desktop.page, "#browser-overlay")
    await H.waitText(desktop.page, "#browser-overlay-title", "Presets")
    await H.waitVisible(desktop.page, '#browser-overlay input[aria-label="search presets"]')
    await desktop.page
      .locator("#browser-overlay .modal-head button", { hasText: "close" })
      .click()
    await H.waitHidden(desktop.page, "#browser-overlay")

    await compact.page.locator('#m-nav button[data-mtab="sound"]').click()
    await H.waitVisible(compact.page, "#m-sound-presets")
    await H.waitVisible(compact.page, '#m-sound-presets button[aria-label="previous preset"]')
    await H.waitVisible(compact.page, '#m-sound-presets button[aria-label="next preset"]')
    await compact.page
      .locator("#m-sound-preset-list .preset-row")
      .first()
      .waitFor({ state: "visible", timeout: 8000 })
    expect(await compact.page.locator("#m-sound-preset-list .preset-row").count()).toBeGreaterThan(0)

    // --- FX add/remove path ------------------------------------------------
    await H.waitVisible(desktop.page, '#rack button[aria-label="add effect"]')
    await desktop.page.locator('#rack button[aria-label="add effect"]').click()
    await H.waitVisible(desktop.page, "#rack .rack-fx-add")
    await H.waitVisible(desktop.page, '#rack .rack-fx-add input[aria-label="search effects"]')
    await desktop.page
      .locator("#rack .rack-fx-add .browser-item")
      .first()
      .waitFor({ state: "visible", timeout: 8000 })
    await desktop.page.locator("#rack .rack-fx-add button", { hasText: "cancel" }).click()
    await H.waitVisible(desktop.page, '#rack button[aria-label="add effect"]')
    if (fxCount > 0) {
      expect(await desktop.page.locator("#rack .rack-fx-item").count()).toBe(fxCount)
      expect(
        await desktop.page.locator('#rack .rack-fx-item button[aria-label^="remove"]').count(),
      ).toBe(fxCount)
    }

    await compact.page.locator('#m-sound .m-subtabs button[data-soundtab="fx"]').click()
    await H.waitVisible(compact.page, "#m-sound-fx")
    await H.waitVisible(compact.page, '#m-sound-fx button[aria-label="add effect"]')
    await compact.page.locator('#m-sound-fx button[aria-label="add effect"]').click()
    await H.waitVisible(compact.page, '#m-sound-fx input[aria-label="search effects"]')
    await compact.page
      .locator("#m-sound-fx .browser-item")
      .first()
      .waitFor({ state: "visible", timeout: 8000 })
    await compact.page.locator("#m-sound-fx button", { hasText: "cancel" }).click()
    await H.waitVisible(compact.page, '#m-sound-fx button[aria-label="add effect"]')
    if (fxCount > 0) {
      expect(await compact.page.locator("#m-sound-fx .m-card button", { hasText: "remove" }).count()).toBeGreaterThanOrEqual(1)
    }

    // --- Mixer -------------------------------------------------------------
    await desktop.page.locator("#mixer-btn").click()
    await H.waitVisible(desktop.page, "#mixer-overlay")
    expect(await desktop.page.locator("#mixer-overlay .strip").count()).toBe(decks.length)
    await desktop.page
      .locator("#mixer-overlay .modal-head button", { hasText: "close" })
      .click()
    await H.waitHidden(desktop.page, "#mixer-overlay")

    await compact.page.locator('#m-nav button[data-mtab="mix"]').click()
    await H.waitVisible(compact.page, "#m-mix")
    expect(await compact.page.locator("#m-mix .strip").count()).toBe(decks.length)

    // --- Sequencer steps/roll/clear/undo/redo ------------------------------
    await desktop.page.locator("#seq-btn").click()
    await H.waitVisible(desktop.page, "#seq")
    for (const id of [
      "#seq-steps-btn",
      "#seq-roll-btn",
      "#seq-clear",
      "#seq-undo",
      "#seq-redo",
      "#seq-scenes",
      "#seq-arrangement",
    ]) {
      await H.waitVisible(desktop.page, id)
    }
    await desktop.page.locator("#seq-grid .seq-cell").first().waitFor({ state: "visible" })
    expect(await desktop.page.locator("#seq-grid .seq-cell").count()).toBeGreaterThan(0)
    await desktop.page.locator("#seq-roll-btn").click()
    await H.waitVisible(desktop.page, "#seq-grid.roll")
    for (const id of [
      "#seq-roll-range",
      "#seq-roll-oct-down",
      "#seq-roll-oct-up",
      "#seq-roll-velocity",
      "#seq-roll-gate",
    ]) {
      await H.waitVisible(desktop.page, id)
    }
    expect(await desktop.page.locator("#seq-grid .roll-cell").count()).toBeGreaterThan(0)
    await desktop.page.locator("#seq-close").click()
    await H.waitVisible(desktop.page, "#main")

    await compact.page.locator('#m-nav button[data-mtab="seq"]').click()
    await H.waitVisible(compact.page, "#seq")
    for (const id of ["#seq-steps-btn", "#seq-roll-btn", "#seq-clear", "#seq-undo", "#seq-redo"]) {
      await H.waitVisible(compact.page, id)
    }
    await compact.page.locator("#seq-grid .seq-cell").first().waitFor({ state: "visible" })
    expect(await compact.page.locator("#seq-grid .seq-cell").count()).toBeGreaterThan(0)
    await compact.page.locator("#seq-roll-btn").click()
    await H.waitVisible(compact.page, "#seq-grid.roll")
    for (const id of [
      "#seq-roll-range",
      "#seq-roll-oct-down",
      "#seq-roll-oct-up",
      "#seq-roll-velocity",
      "#seq-roll-gate",
    ]) {
      await H.waitVisible(compact.page, id)
    }
    expect(await compact.page.locator("#seq-grid .roll-cell").count()).toBeGreaterThan(0)

    // --- Snapshots / setlist / health + backup -----------------------------
    await desktop.page.locator("#snap-btn").click()
    await H.waitVisible(desktop.page, "#snap-overlay")
    await H.waitText(desktop.page, "#snap-overlay-title", "Snapshots")
    await desktop.page
      .locator("#snap-overlay .modal-head button", { hasText: "close" })
      .click()
    await H.waitHidden(desktop.page, "#snap-overlay")

    await desktop.page.locator("#setlist-btn").click()
    await H.waitVisible(desktop.page, "#setlist-overlay")
    await H.waitText(desktop.page, "#setlist-overlay-title", "Setlist")
    await desktop.page.locator("#setlist-close").click()
    await H.waitHidden(desktop.page, "#setlist-overlay")

    await desktop.page.locator("#health-btn").click()
    await H.waitVisible(desktop.page, "#health-overlay")
    await H.waitText(desktop.page, "#health-overlay-title", "System health")
    await desktop.page
      .locator("#health-overlay .health-summary, #health-overlay .health-error")
      .first()
      .waitFor({ state: "visible", timeout: 8000 })
    expect(await desktop.page.locator("#health-overlay .backup-section .hint").innerText()).toContain(
      "decks + recovery snapshot",
    )
    await H.waitVisible(desktop.page, "#health-overlay #backup-download")
    await desktop.page.locator("#health-close").click()
    await H.waitHidden(desktop.page, "#health-overlay")

    // Devices (if present) on desktop topbar.
    const desktopChips = await desktop.page.locator("#inputs .chip").count()
    if (devices.length > 0) {
      expect(desktopChips).toBeGreaterThan(0)
    } else {
      expect(desktopChips).toBe(0)
    }

    // Compact More pages.
    await compact.page.locator('#m-nav button[data-mtab="more"]').click()
    await H.waitVisible(compact.page, "#m-more")
    await H.waitText(compact.page, "#m-more-title", "More")

    await moreItem(compact.page, "Snapshots & ZS3").click()
    await H.waitText(compact.page, "#m-more-title", "Snapshots & ZS3")
    await H.waitVisible(compact.page, "#m-more-body .snap-body")
    await compact.page.locator("#m-more-back").click()
    await H.waitText(compact.page, "#m-more-title", "More")

    await moreItem(compact.page, "Setlist").click()
    await H.waitText(compact.page, "#m-more-title", "Setlist")
    await H.waitVisible(compact.page, "#m-more-body .setlist-body")
    await compact.page.locator("#m-more-back").click()
    await H.waitText(compact.page, "#m-more-title", "More")

    await moreItem(compact.page, "Devices & routing").click()
    await H.waitText(compact.page, "#m-more-title", "Devices & routing")
    const compactDeviceNames = (await compact.page
      .locator("#m-more-body .m-more-item .m-more-txt b")
      .allTextContents()) as string[]
    if (devices.length > 0) {
      expect(compactDeviceNames.length).toBeGreaterThan(0)
    } else {
      await H.waitVisible(compact.page, "#m-more-body .m-empty")
    }
    await compact.page.locator("#m-more-back").click()
    await H.waitText(compact.page, "#m-more-title", "More")

    await moreItem(compact.page, "About & status").click()
    await H.waitText(compact.page, "#m-more-title", "About & status")
    await H.waitVisible(compact.page, "#m-more-body .backup-section")
    expect(await compact.page.locator("#m-more-body .backup-section .hint").innerText()).toContain(
      "decks + recovery snapshot",
    )
    await H.waitVisible(compact.page, "#backup-download")

    // --- No overflow / no console errors -----------------------------------
    expect(await H.horizontalOverflow(desktop.page)).toBe(false)
    expect(await H.horizontalOverflow(compact.page)).toBe(false)
    expect(desktop.errors).toEqual([])
    expect(compact.errors).toEqual([])
  } finally {
    await desktop.close()
    await compact.close()
  }
})

browserTest("no horizontal overflow at any standard viewport", async () => {
  for (const viewport of [
    H.VIEWPORTS.desktop,
    H.VIEWPORTS.desktopNarrow,
    H.VIEWPORTS.compact,
    H.VIEWPORTS.landscape,
  ]) {
    const handle = await H.openApp(requireBrowser(), viewport, "#/play")
    try {
      const label = `${viewport.width}x${viewport.height}`
      expect(await H.horizontalOverflow(handle.page), `${label} overflow`).toBe(false)
      expect(handle.errors, `${label} errors`).toEqual([])
    } finally {
      await handle.close()
    }
  }
})
