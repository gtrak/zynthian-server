// Browser integration suite (desktop + compact + landscape).
//
// Requires Chromium via helpers.findChromium().  When unavailable the browser
// tests are skipped with a clear notice and the API suite still runs; set
// INTEGRATION_REQUIRE_BROWSER=1 to fail instead.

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

const open = (viewport: { width: number; height: number }, hash = "#/play") =>
  H.openApp(requireBrowser(), viewport, hash)

const setNumberField = async (page: any, selector: string, value: number) => {
  await page.locator(selector).evaluate((el: Element, v: number) => {
    const input = el as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
    if (setter) setter.call(input, String(v))
    else input.value = String(v)
    input.dispatchEvent(new Event("change", { bubbles: true }))
  }, value)
}

const focusedDeckInfo = async () => {
  const state = await H.getState()
  const deck = H.focusedDeckOf(state)
  if (!deck) throw new Error("no focused deck available")
  return { state, deck, title: H.deckTitle(deck), synth: H.synthOfDeck(deck) }
}

const octaveRoundTrip = async (page: any) => {
  await H.waitVisible(page, "#oct-down")
  await H.waitVisible(page, "#oct-up")
  await H.waitVisible(page, "#oct-label")
  await H.waitVisible(page, "#lp-help-btn")
  const before = await page.locator("#oct-label").innerText()
  await page.locator("#oct-up").click()
  await page.waitForFunction(
    (prev) => (document.querySelector("#oct-label")?.textContent ?? "") !== prev,
    before,
    { timeout: 4000 },
  )
  const after = await page.locator("#oct-label").innerText()
  expect(after).not.toBe(before)
  await page.locator("#oct-down").click()
  await page.waitForFunction(
    (prev) => (document.querySelector("#oct-label")?.textContent ?? "") === prev,
    before,
    { timeout: 4000 },
  )
  expect(await page.locator("#oct-label").innerText()).toBe(before)
}

// ---------------------------------------------------------------------------

browserTest("layout smoke: desktop/compact/landscape render without overflow or errors", async () => {
  // Desktop 1280x800: octave +/- and Launchpad help on the shared surface bar.
  {
    const handle = await open(H.VIEWPORTS.desktop, "#/play")
    try {
      const { page } = handle
      await octaveRoundTrip(page)
      expect(await page.locator("#decks .deck").count()).toBeGreaterThan(0)

      const { deck, title } = await focusedDeckInfo()
      expect(await page.evaluate(() => (window as any).webui?.app?.focusDeckId)).toBe(deck.id)
      expect(await page.locator("#decks .deck.focused .name").innerText()).toContain(title)

      expect(await H.horizontalOverflow(page)).toBe(false)
      expect(handle.errors).toEqual([])
    } finally {
      await handle.close()
    }
  }

  // Desktop 1024x768 and compact landscape 844x390: render/no overflow/errors.
  for (const [name, viewport] of [
    ["desktop 1024x768", H.VIEWPORTS.desktopNarrow],
    ["landscape 844x390", H.VIEWPORTS.landscape],
  ] as const) {
    const handle = await open(viewport, "#/play")
    try {
      const { page } = handle
      expect(await page.locator("#decks .deck").count(), name).toBeGreaterThan(0)
      expect(await H.horizontalOverflow(page), name).toBe(false)
      expect(handle.errors, name).toEqual([])
    } finally {
      await handle.close()
    }
  }

  // Compact 390x844: mobile shell, octave +/- and help, focus title sync.
  {
    const handle = await open(H.VIEWPORTS.compact, "#/play")
    try {
      const { page } = handle
      expect(await page.locator("#topbar").isVisible()).toBe(false)
      await H.waitVisible(page, "#m-header")
      await H.waitVisible(page, "#m-nav")
      await H.waitVisible(page, "#m-deck-pill")
      await octaveRoundTrip(page)

      const { deck, title } = await focusedDeckInfo()
      expect(await page.evaluate(() => (window as any).webui?.app?.focusDeckId)).toBe(deck.id)
      expect(await page.locator("#m-deck-label").innerText()).toContain(title)

      expect(await H.horizontalOverflow(page)).toBe(false)
      expect(handle.errors).toEqual([])
    } finally {
      await handle.close()
    }
  }
})

browserTest("presets, preset stepper and FX add picker work on desktop and compact", async () => {
  // Desktop
  {
    const handle = await open(H.VIEWPORTS.desktop, "#/play")
    try {
      const { page } = handle
      const { deck, synth } = await focusedDeckInfo()
      if (!synth) throw new Error("focused deck has no synth")
      const baseline = H.isSim ? await H.captureDeckBaseline(deck.id) : null

      const prev = page.locator('#decks .deck.focused .deck-actions button[aria-label="previous preset"]')
      const next = page.locator('#decks .deck.focused .deck-actions button[aria-label="next preset"]')
      await H.waitVisible(page, '#decks .deck.focused .deck-actions button[aria-label="previous preset"]')
      await H.waitVisible(page, '#decks .deck.focused .deck-actions button[aria-label="next preset"]')
      expect(await prev.isDisabled()).toBe(false)
      expect(await next.isDisabled()).toBe(false)

      // Presets overlay: search + close.
      await page.locator("#decks .deck.focused .deck-actions button", { hasText: "presets" }).click()
      await H.waitVisible(page, "#browser-overlay")
      await H.waitText(page, "#browser-overlay-title", "Presets")
      const search = page.locator('#browser-overlay input[aria-label="search presets"]')
      await search.waitFor({ state: "visible", timeout: 6000 })
      await search.fill("a")
      expect(await search.inputValue()).toBe("a")
      await search.fill("")
      await page.locator("#browser-overlay .modal-head button", { hasText: "close" }).click()
      await H.waitHidden(page, "#browser-overlay")

      // Desktop rack add-effect picker: open, catalog loads, cancel.
      await page.locator('#rack button[aria-label="add effect"]').click()
      await H.waitVisible(page, "#rack .rack-fx-add")
      await H.waitVisible(page, '#rack .rack-fx-add input[aria-label="search effects"]')
      await page.locator("#rack .rack-fx-add .browser-item").first().waitFor({ state: "visible", timeout: 8000 })
      expect(await page.locator("#rack .rack-fx-add .browser-item").count()).toBeGreaterThan(0)
      await page.locator("#rack .rack-fx-add button", { hasText: "cancel" }).click()
      await H.waitVisible(page, '#rack button[aria-label="add effect"]')

      // Simulator-only preset stepper round-trip (restored via API).
      if (H.isSim && baseline !== null && baseline.preset !== null) {
        try {
          await next.click()
          await H.waitState(
            "desktop next preset applied",
            (s) => (H.synthOfDeck(H.findDeck(s, deck.id))?.preset ?? null) !== baseline.preset,
          )
          await prev.click()
          await H.waitState(
            "desktop prev preset applied",
            (s) => (H.synthOfDeck(H.findDeck(s, deck.id))?.preset ?? null) === baseline.preset,
          )
        } finally {
          await H.restoreDeckPreset(baseline).catch(() => {})
        }
      }

      expect(await H.horizontalOverflow(page)).toBe(false)
      expect(handle.errors).toEqual([])
    } finally {
      await handle.close()
    }
  }

  // Compact
  {
    const handle = await open(H.VIEWPORTS.compact, "#/play")
    try {
      const { page } = handle
      await page.locator('#m-nav button[data-mtab="sound"]').click()
      await H.waitVisible(page, "#m-sound")
      await H.waitVisible(page, "#m-sound-presets")
      await H.waitVisible(page, '#m-sound-presets button[aria-label="previous preset"]')
      await H.waitVisible(page, '#m-sound-presets button[aria-label="next preset"]')
      await page.locator("#m-sound-preset-list .preset-row").first().waitFor({
        state: "visible",
        timeout: 8000,
      })
      expect(await page.locator("#m-sound-preset-list .preset-row").count()).toBeGreaterThan(0)

      await page.locator('#m-sound .m-subtabs button[data-soundtab="fx"]').click()
      await H.waitVisible(page, "#m-sound-fx")
      await page.locator('#m-sound-fx button[aria-label="add effect"]').click()
      await H.waitVisible(page, '#m-sound-fx input[aria-label="search effects"]')
      await page.locator("#m-sound-fx .browser-item").first().waitFor({ state: "visible", timeout: 8000 })
      expect(await page.locator("#m-sound-fx .browser-item").count()).toBeGreaterThan(0)
      await page.locator("#m-sound-fx button", { hasText: "cancel" }).click()
      await H.waitVisible(page, '#m-sound-fx button[aria-label="add effect"]')

      expect(await H.horizontalOverflow(page)).toBe(false)
      expect(handle.errors).toEqual([])
    } finally {
      await handle.close()
    }
  }
})

browserTest("knob and mixer values hold after 2s and the SPA stops polling endpoints", async () => {
  // Desktop: knob drag + hold + stale poll + mixer.
  {
    const handle = await open(H.VIEWPORTS.desktop, "#/play")
    try {
      const { page } = handle
      const { deck, synth } = await focusedDeckInfo()
      if (!synth) throw new Error("focused deck has no synth")
      const baseline = await H.captureDeckBaseline(deck.id)
      const ctrl = (baseline.controllers.find(
        (c) => c.labels === null && !c.toggle && c.max > c.min,
      ) ?? baseline.controllers.find((c) => !c.toggle && c.max > c.min) ?? baseline.controllers[0]) as
        | H.ControllerBaseline
        | undefined
      if (!ctrl) throw new Error("focused deck has no controller")

      const knob = page.locator("#rack .knob").filter({ hasText: ctrl.name }).first()
      try {
        await knob.waitFor({ state: "visible", timeout: 6000 })
        const box = await knob.boundingBox()
        if (!box) throw new Error("knob has no bounding box")
        const cx = box.x + box.width / 2
        const cy = box.y + box.height / 2
        const originalValue = ctrl.value

        // Drag knob up to change the value.
        await page.mouse.move(cx, cy)
        await page.mouse.down()
        await page.mouse.move(cx, cy - 40, { steps: 6 })
        await page.mouse.up()
        const firstState = await H.waitState("knob drag applied", (s) => {
          const current = H.findController(H.findDeck(s, baseline.id), ctrl.symbol, ctrl.procId)
          return current !== null && !H.numClose(current.ctrl.value, originalValue, 0.001)
        })
        const firstValue = Number(
          H.findController(H.findDeck(firstState, baseline.id), ctrl.symbol, ctrl.procId)?.ctrl
            .value,
        )
        // Push architecture: after the action settles, idle time must not issue
        // any state/LP/MPK/seq/playhead/record/arrangement polling requests.
        const polled: string[] = []
        const onRequest = (req: { url: () => string }): void => {
          try {
            const path = new URL(req.url()).pathname
            if (
              path === "/api/state" ||
              path === "/api/lp/state" ||
              path === "/api/mpk/state" ||
              path.startsWith("/api/seq/state") ||
              path.startsWith("/api/seq/scene/") ||
              path === "/api/seq/playhead" ||
              path === "/api/seq/record" ||
              path === "/api/seq/arrangement"
            ) {
              polled.push(path)
            }
          } catch {
            /* ignore */
          }
        }
        page.on("request", onRequest)
        await Bun.sleep(2200)
        page.off("request", onRequest)
        expect(polled).toEqual([])
        const valText = await knob.locator(".val").innerText()
        expect(Number(valText)).not.toBeNaN()
        // Live engines may quantize a controller value (e.g. to an integer), so
        // the pending optimistic value can sit a fraction off the server value
        // until the mismatch window settles; it must never snap back.
        expect(Math.abs(Number(valText) - firstValue)).toBeLessThan(1)
        expect(Math.abs(Number(valText) - originalValue)).toBeGreaterThan(1)

        // A second interaction still lands through the action reply/push path.
        await page.mouse.move(cx, cy)
        await page.mouse.down()
        await page.mouse.move(cx, cy - 30, { steps: 5 })
        await page.mouse.up()
        await H.waitState("second knob drag applied", (s) => {
          const current = H.findController(H.findDeck(s, baseline.id), ctrl.symbol, ctrl.procId)
          return current !== null && !H.numClose(current.ctrl.value, firstValue, 0.001)
        })
        await Bun.sleep(300)
        const afterSecond = await knob.locator(".val").innerText()
        expect(Number(afterSecond)).not.toBeNaN()
        expect(Math.abs(Number(afterSecond) - firstValue)).toBeGreaterThan(1)
      } finally {
        await H.restoreDeckController(baseline, ctrl.symbol).catch(() => {})
      }

      // Mixer overlay fader hold.
      const newLevel = baseline.mixer.level > 0.5 ? 0.42 : 0.73
      await page.locator("#mixer-btn").click()
      await H.waitVisible(page, "#mixer-overlay")
      const strip = page
        .locator("#mixer-overlay .strip")
        .filter({ hasText: H.deckTitle(deck) })
        .first()
      await strip.waitFor({ state: "visible", timeout: 6000 })
      try {
        await strip.locator("input.fader").evaluate((el: HTMLInputElement, value: number) => {
          el.value = String(value)
          el.dispatchEvent(new Event("input", { bubbles: true }))
        }, newLevel)
        await H.waitState("mixer fader applied", (s) =>
          H.numClose(H.findDeck(s, baseline.id)?.mixer?.level, newLevel),
        )
        await Bun.sleep(2200)
        const levelText = await strip.locator(".strip-level").innerText()
        expect(levelText).toBe(`${Math.round(newLevel * 100)}%`)
        const currentState = await H.getState()
        expect(H.numClose(H.findDeck(currentState, baseline.id)?.mixer?.level, newLevel)).toBe(true)
      } finally {
        await H.restoreDeckMixer(baseline).catch(() => {})
      }
      await page.locator("#mixer-overlay .modal-head button", { hasText: "close" }).click()
      await H.waitHidden(page, "#mixer-overlay")

      expect(await H.horizontalOverflow(page)).toBe(false)
      expect(handle.errors).toEqual([])
    } finally {
      await handle.close()
    }
  }

  // Compact Mix tab fader hold.
  {
    const handle = await open(H.VIEWPORTS.compact, "#/play")
    try {
      const { page } = handle
      const { deck } = await focusedDeckInfo()
      const baseline = await H.captureDeckBaseline(deck.id)
      const newLevel = baseline.mixer.level > 0.5 ? 0.37 : 0.71
      await page.locator('#m-nav button[data-mtab="mix"]').click()
      await H.waitVisible(page, "#m-mix")
      const strip = page.locator("#m-mix .strip").filter({ hasText: H.deckTitle(deck) }).first()
      await strip.waitFor({ state: "visible", timeout: 6000 })
      try {
        await strip.locator("input.fader").evaluate((el: HTMLInputElement, value: number) => {
          el.value = String(value)
          el.dispatchEvent(new Event("input", { bubbles: true }))
        }, newLevel)
        await H.waitState("compact mixer fader applied", (s) =>
          H.numClose(H.findDeck(s, baseline.id)?.mixer?.level, newLevel),
        )
        await Bun.sleep(2200)
        expect(await strip.locator(".strip-level").innerText()).toBe(
          `${Math.round(newLevel * 100)}%`,
        )
        const currentState = await H.getState()
        expect(H.numClose(H.findDeck(currentState, baseline.id)?.mixer?.level, newLevel)).toBe(true)
      } finally {
        await H.restoreDeckMixer(baseline).catch(() => {})
      }
      expect(await H.horizontalOverflow(page)).toBe(false)
      expect(handle.errors).toEqual([])
    } finally {
      await handle.close()
    }
  }
})

browserTest("piano roll paints, moves, resizes, selects/copies/pastes, erases and clears", async () => {
  const scene0Before = await H.seqSceneSignature(0)
  const scenesBefore = await H.getSeqScenes()
  const scene0Name = scenesBefore.scenes.find((s: any) => s.index === 0)?.name
  const temp = await H.createTempScene("RollUI")
  const { deck } = await focusedDeckInfo()
  const chan = H.deckChannel(deck)

  const selectSceneAndRoll = async (page: any) => {
    await H.waitVisible(page, "#seq")
    await H.waitVisible(page, "#seq-grid")
    const refresh = page.locator("#seq-scenes-refresh")
    await refresh.click()
    const sceneButton = page.locator("#seq-scenes .seq-scene", { hasText: temp.name }).first()
    await sceneButton.waitFor({ state: "visible", timeout: 8000 })
    await sceneButton.click()
    await H.waitText(page, ".seq-editor-name", temp.name)
    // Wait for the scene state round-trip to settle (scenesBusy guards edits).
    await page.waitForFunction(
      () => {
        const list = document.querySelector("#seq-scenes .seq-scene-list")
        return list !== null && list.getAttribute("aria-busy") !== "true"
      },
      null,
      { timeout: 8000 },
    )
    await page.locator("#seq-roll-btn").click()
    await H.waitVisible(page, "#seq-grid.roll")
    await H.waitVisible(page, "#seq-roll-range")
    await H.waitVisible(page, "#seq-roll-oct-down")
    await H.waitVisible(page, "#seq-roll-oct-up")
    await H.waitVisible(page, "#seq-roll-velocity")
    await H.waitVisible(page, "#seq-roll-gate")
  }

  const choosePitch = async (page: any): Promise<number> => {
    const notes = (await page
      .locator("#seq-grid .roll-cell")
      .evaluateAll((els: Element[]) =>
        Array.from(new Set(els.map((el) => Number((el as HTMLElement).dataset.note)))),
      )) as number[]
    if (notes.length === 0) throw new Error("roll grid has no cells")
    return notes.slice().sort((a, b) => Math.abs(a - 60) - Math.abs(b - 60) || a - b)[0]
  }

  const cellLocator = (page: any, step: number, note: number) =>
    page.locator(`#seq-grid .roll-cell[data-step="${step}"][data-note="${note}"]`).first()

  const dragCells = async (page: any, pitch: number, steps: number[]) => {
    const first = cellLocator(page, steps[0], pitch)
    await first.scrollIntoViewIfNeeded()
    const centers: Array<{ x: number; y: number }> = []
    for (const step of steps) {
      const box = await cellLocator(page, step, pitch).boundingBox()
      if (!box) throw new Error(`roll cell step ${step} has no box`)
      centers.push({ x: box.x + box.width / 2, y: box.y + box.height / 2 })
    }
    await page.mouse.move(centers[0].x, centers[0].y)
    await page.mouse.down()
    for (const c of centers.slice(1)) {
      await page.mouse.move(c.x, c.y, { steps: 4 })
    }
    await page.mouse.up()
  }

  const waitCellClasses = async (page: any, pitch: number, expected: string[]) => {
    await H.waitFor(`roll cell classes ${expected.join("/")}`, async () => {
      const classes = await Promise.all(
        [0, 1, 2].map((step) => cellLocator(page, step, pitch).getAttribute("class")),
      )
      return expected.every((cls, i) => (classes[i] ?? "").includes(cls))
    })
  }

  const laneNotes = (state: any, channel: number) =>
    ((state.decks ?? []) as any[]).find((d) => d.chan === channel)?.notes ?? []

  let desktop: Awaited<ReturnType<typeof open>> | null = null
  let compact: Awaited<ReturnType<typeof open>> | null = null
  try {
    // Desktop full flow.
    desktop = await open(H.VIEWPORTS.desktop, "#/seq")
    {
      const { page } = desktop
      await selectSceneAndRoll(page)

      // Space starts/stops the selected scene even while a roll button has focus.
      await page.locator("#seq-roll-draw").click()
      await page.keyboard.press("Space")
      await H.waitFor(
        "space started scene transport",
        async () => (await H.getJson<any>(`/api/seq/scene/${temp.index}`)).playing === true,
      )
      await page.keyboard.press("Space")
      await H.waitFor(
        "space stopped scene transport",
        async () => (await H.getJson<any>(`/api/seq/scene/${temp.index}`)).playing === false,
      )

      // Horizontal zoom changes step-column width and returns to 100%.
      await H.waitFor(
        "roll cell width 30px at 100%",
        async () => {
          const box = await page.locator("#seq-grid .roll-cell").first().boundingBox()
          return box !== null && Math.abs(box.width - 30) < 1
        },
      )
      await page.locator("#seq-roll-zoom-out").click()
      await H.waitText(page, "#seq-roll-zoom", "80%")
      await H.waitFor(
        "roll zoom out narrowed cells",
        async () => {
          const box = await page.locator("#seq-grid .roll-cell").first().boundingBox()
          return box !== null && box.width < 26
        },
      )
      await page.locator("#seq-roll-zoom-in").click()
      await H.waitText(page, "#seq-roll-zoom", "100%")
      // Ctrl+wheel over the grid zooms without triggering browser page zoom.
      const wheelCell = page.locator("#seq-grid .roll-cell").first()
      const wheelBox = await wheelCell.boundingBox()
      if (!wheelBox) throw new Error("roll cell has no box for wheel zoom")
      await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2)
      await page.keyboard.down("Control")
      await page.mouse.wheel(0, -100)
      await page.keyboard.up("Control")
      await H.waitText(page, "#seq-roll-zoom", "125%")
      await page.keyboard.down("Control")
      await page.mouse.wheel(0, 100)
      await page.keyboard.up("Control")
      await H.waitText(page, "#seq-roll-zoom", "100%")

      // Pitch octave +/- round-trip.
      const rangeBefore = await page.locator("#seq-roll-range").innerText()
      await page.locator("#seq-roll-oct-up").click()
      await page.waitForFunction(
        (prev) => (document.querySelector("#seq-roll-range")?.textContent ?? "") !== prev,
        rangeBefore,
        { timeout: 4000 },
      )
      await page.locator("#seq-roll-oct-down").click()
      await page.waitForFunction(
        (prev) => (document.querySelector("#seq-roll-range")?.textContent ?? "") === prev,
        rangeBefore,
        { timeout: 4000 },
      )

      // New-note velocity/gate controls.
      await setNumberField(page, "#seq-roll-velocity", 90)
      await page.locator("#seq-roll-gate").selectOption("2")

      const pitch = await choosePitch(page)
      await dragCells(page, pitch, [0, 1, 2])
      await H.waitSeq(
        "roll drag painted notes at steps 0 and 2",
        (s) => {
          const notes = laneNotes(s, chan)
          return (
            notes.some(
              (n: any) =>
                n.step === 0 &&
                n.note === pitch &&
                n.velocity === 90 &&
                Number(n.duration) === 2,
            ) &&
            notes.some(
              (n: any) =>
                n.step === 2 &&
                n.note === pitch &&
                n.velocity === 90 &&
                Number(n.duration) === 2,
            ) &&
            !notes.some((n: any) => n.step === 1 && n.note === pitch)
          )
        },
        temp.index,
      )
      await waitCellClasses(page, pitch, ["on", "tail", "on"])

      // Translate the second note by dragging its body to step 4, pitch + 1.
      const targetPitch = pitch + 1
      const moveFrom = cellLocator(page, 2, pitch)
      const moveTo = cellLocator(page, 4, targetPitch)
      await moveFrom.scrollIntoViewIfNeeded()
      const moveFromBox = await moveFrom.boundingBox()
      const moveToBox = await moveTo.boundingBox()
      if (!moveFromBox || !moveToBox) throw new Error("move cells have no box")
      await page.mouse.move(moveFromBox.x + moveFromBox.width * 0.3, moveFromBox.y + moveFromBox.height / 2)
      await page.mouse.down()
      await page.mouse.move(
        moveToBox.x + moveToBox.width * 0.3,
        moveToBox.y + moveToBox.height / 2,
        { steps: 6 },
      )
      await page.mouse.up()
      await H.waitSeq(
        "roll move translated the note",
        (s) => {
          const notes = laneNotes(s, chan)
          return (
            notes.some((n: any) => n.step === 4 && n.note === targetPitch && Number(n.duration) === 2) &&
            !notes.some((n: any) => n.step === 2 && n.note === pitch)
          )
        },
        temp.index,
      )

      // Resize the first note from 2 to 4 steps by dragging its right-edge handle.
      const resizeHandle = page
        .locator(`#seq-grid .roll-resize[data-resize-step="0"][data-resize-note="${pitch}"]`)
        .first()
      await resizeHandle.scrollIntoViewIfNeeded()
      const handleBox = await resizeHandle.boundingBox()
      const endBox = await cellLocator(page, 3, pitch).boundingBox()
      if (!handleBox || !endBox) throw new Error("resize handle or end cell has no box")
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
      await page.mouse.down()
      await page.mouse.move(endBox.x + endBox.width / 2, endBox.y + endBox.height / 2, { steps: 6 })
      await page.mouse.up()
      await H.waitSeq(
        "roll resize changed the note length",
        (s) =>
          laneNotes(s, chan).some(
            (n: any) => n.step === 0 && n.note === pitch && Number(n.duration) === 4,
          ),
        temp.index,
      )

      // Select all, copy, set a pasting range on the ruler, paste, delete the pasted selection.
      await page.locator("#seq-roll-select-all").click()
      await page.locator("#seq-roll-copy").click()
      const ruler = page.locator(`#seq-grid .roll-ruler-cell[data-step="8"]`).first()
      await ruler.scrollIntoViewIfNeeded()
      await ruler.click()
      await page.locator("#seq-roll-paste").click()
      await H.waitSeq(
        "roll paste placed notes at the range start",
        (s) => {
          const notes = laneNotes(s, chan)
          return (
            notes.some((n: any) => n.step === 8 && n.note === pitch && Number(n.duration) === 4) &&
            notes.some((n: any) => n.step === 12 && n.note === targetPitch && Number(n.duration) === 2)
          )
        },
        temp.index,
      )
      await page.locator("#seq-roll-delete").click()
      await H.waitSeq(
        "roll delete removed the pasted selection",
        (s) => {
          const notes = laneNotes(s, chan)
          return (
            notes.some((n: any) => n.step === 0 && n.note === pitch) &&
            notes.some((n: any) => n.step === 4 && n.note === targetPitch) &&
            !notes.some((n: any) => n.step === 8 || n.step === 12)
          )
        },
        temp.index,
      )

      // Two-step clear deck confirm clears the focused lane.
      await page.locator("#seq-clear").click()
      await H.waitText(page, "#seq-clear", "confirm clear deck?")
      await page.locator("#seq-clear").click()
      await H.waitSeq("clear deck emptied the lane", (s) => laneNotes(s, chan).length === 0, temp.index)

      // Paint one note, undo -> empty, redo -> back, then clear.
      await cellLocator(page, 0, pitch).click()
      await H.waitSeq(
        "single roll note painted",
        (s) => laneNotes(s, chan).some((n: any) => n.step === 0 && n.note === pitch),
        temp.index,
      )
      await page.locator("#seq-undo").click()
      await H.waitSeq("undo cleared the note", (s) => laneNotes(s, chan).length === 0, temp.index)
      await page.locator("#seq-redo").click()
      await H.waitSeq(
        "redo restored the note",
        (s) => laneNotes(s, chan).some((n: any) => n.step === 0 && n.note === pitch),
        temp.index,
      )
      // A plain left click selects the note without deleting it (FL Draw tool).
      await cellLocator(page, 0, pitch).click()
      await H.waitFor("left click selected the note", async () => {
        const state = await H.getJson<any>(`/api/seq/scene/${temp.index}`)
        const classes = await cellLocator(page, 0, pitch).getAttribute("class")
        return (
          laneNotes(state, chan).some((n: any) => n.step === 0 && n.note === pitch) &&
          (classes ?? "").includes("selected")
        )
      })
      // Right-click erases the note under the pointer.
      await cellLocator(page, 0, pitch).click({ button: "right" })
      await H.waitSeq("right-click erased the note", (s) => laneNotes(s, chan).length === 0, temp.index)

      // Right-drag erases every note the pointer crosses as one atomic edit.
      await cellLocator(page, 0, pitch).click()
      await H.waitSeq(
        "painted first erase-drag note",
        (s) => laneNotes(s, chan).some((n: any) => n.step === 0 && n.note === pitch),
        temp.index,
      )
      await cellLocator(page, 4, pitch).click()
      await H.waitSeq(
        "painted second erase-drag note",
        (s) => laneNotes(s, chan).some((n: any) => n.step === 4 && n.note === pitch),
        temp.index,
      )
      const rightDragFrom = await cellLocator(page, 0, pitch).boundingBox()
      const rightDragTo = await cellLocator(page, 4, pitch).boundingBox()
      if (!rightDragFrom || !rightDragTo) throw new Error("roll cells have no boxes for erase drag")
      await page.mouse.move(rightDragFrom.x + rightDragFrom.width / 2, rightDragFrom.y + rightDragFrom.height / 2)
      await page.mouse.down({ button: "right" })
      await page.mouse.move(rightDragTo.x + rightDragTo.width / 2, rightDragTo.y + rightDragTo.height / 2, {
        steps: 6,
      })
      await page.mouse.up({ button: "right" })
      await H.waitSeq("right-drag erased both notes", (s) => laneNotes(s, chan).length === 0, temp.index)
      await page.locator("#seq-undo").click()
      await H.waitSeq(
        "undo restored both right-drag erased notes",
        (s) => {
          const notes = laneNotes(s, chan)
          return (
            notes.some((n: any) => n.step === 0 && n.note === pitch) &&
            notes.some((n: any) => n.step === 4 && n.note === pitch)
          )
        },
        temp.index,
      )
      await page.locator("#seq-redo").click()
      await H.waitSeq("redo re-erased both notes", (s) => laneNotes(s, chan).length === 0, temp.index)
      expect(await H.horizontalOverflow(page)).toBe(false)
      expect(desktop.errors).toEqual([])
    }
    await desktop.close()
    desktop = null

    // Compact paint/resize/delete + controls.
    compact = await open(H.VIEWPORTS.compact, "#/seq")
    {
      const { page } = compact
      await selectSceneAndRoll(page)
      const rangeBefore = await page.locator("#seq-roll-range").innerText()
      await page.locator("#seq-roll-oct-up").click()
      await page.waitForFunction(
        (prev) => (document.querySelector("#seq-roll-range")?.textContent ?? "") !== prev,
        rangeBefore,
        { timeout: 4000 },
      )
      await page.locator("#seq-roll-oct-down").click()
      await page.waitForFunction(
        (prev) => (document.querySelector("#seq-roll-range")?.textContent ?? "") === prev,
        rangeBefore,
        { timeout: 4000 },
      )

      await setNumberField(page, "#seq-roll-velocity", 95)
      await page.locator("#seq-roll-gate").selectOption("2")

      const pitch = await choosePitch(page)
      await dragCells(page, pitch, [0, 1, 2])
      await H.waitSeq(
        "compact roll drag painted notes",
        (s) => {
          const notes = laneNotes(s, chan)
          return (
            notes.some(
              (n: any) =>
                n.step === 0 &&
                n.note === pitch &&
                n.velocity === 95 &&
                Number(n.duration) === 2,
            ) &&
            notes.some(
              (n: any) =>
                n.step === 2 &&
                n.note === pitch &&
                n.velocity === 95 &&
                Number(n.duration) === 2,
            )
          )
        },
        temp.index,
      )
      await waitCellClasses(page, pitch, ["on", "tail", "on"])

      // Compact resize via the note-end handle, then select all + delete.
      const resizeHandle = page
        .locator(`#seq-grid .roll-resize[data-resize-step="0"][data-resize-note="${pitch}"]`)
        .first()
      await resizeHandle.scrollIntoViewIfNeeded()
      const handleBox = await resizeHandle.boundingBox()
      const endBox = await cellLocator(page, 3, pitch).boundingBox()
      if (!handleBox || !endBox) throw new Error("compact resize handle or end cell has no box")
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
      await page.mouse.down()
      await page.mouse.move(endBox.x + endBox.width / 2, endBox.y + endBox.height / 2, { steps: 6 })
      await page.mouse.up()
      await H.waitSeq(
        "compact roll resize changed the note length",
        (s) =>
          laneNotes(s, chan).some(
            (n: any) => n.step === 0 && n.note === pitch && Number(n.duration) === 4,
          ),
        temp.index,
      )
      await page.locator("#seq-roll-select-all").click()
      await page.locator("#seq-roll-delete").click()
      await H.waitSeq("compact roll delete emptied the lane", (s) => laneNotes(s, chan).length === 0, temp.index)
      expect(await H.horizontalOverflow(page)).toBe(false)
      expect(compact.errors).toEqual([])
    }
    await compact.close()
    compact = null
  } finally {
    if (desktop) await desktop.close()
    if (compact) await compact.close()
    await H.removeTempSceneByName(temp.name).catch(() => {})
  }

  expect(await H.findSceneByName(temp.name)).toBeNull()
  expect((await H.getSeqScenes()).scenes.find((s: any) => s.index === 0)?.name).toBe(scene0Name)
  expect(await H.seqSceneSignature(0)).toEqual(scene0Before)
})

browserTest("piano roll records keyboard notes quantized to the selected grid", async () => {
  const temp = await H.createTempScene("RollRec")
  const { deck } = await focusedDeckInfo()
  const chan = H.deckChannel(deck)
  const laneNotes = (state: any, channel: number) =>
    ((state.decks ?? []) as any[]).find((d) => d.chan === channel)?.notes ?? []
  let desktop: Awaited<ReturnType<typeof open>> | null = null
  try {
    desktop = await open(H.VIEWPORTS.desktop, "#/seq")
    const { page } = desktop
    await H.waitVisible(page, "#seq")
    await H.waitVisible(page, "#seq-grid")
    await page.locator("#seq-scenes-refresh").click()
    const sceneButton = page.locator("#seq-scenes .seq-scene", { hasText: temp.name }).first()
    await sceneButton.waitFor({ state: "visible", timeout: 8000 })
    await sceneButton.click()
    await H.waitText(page, ".seq-editor-name", temp.name)
    await page.waitForFunction(
      () => {
        const list = document.querySelector("#seq-scenes .seq-scene-list")
        return list !== null && list.getAttribute("aria-busy") !== "true"
      },
      null,
      { timeout: 8000 },
    )
    await page.locator("#seq-roll-btn").click()
    await H.waitVisible(page, "#seq-grid.roll")

    // Quantize to a beat (4 engine steps); R toggles recording FL-style.
    await page.locator("#seq-record-quantize").selectOption("4")
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    await page.keyboard.press("r")
    await H.waitFor(
      "record button active",
      async () => (await page.locator("#seq-record").getAttribute("aria-pressed")) === "true",
    )
    await H.waitFor(
      "recorder armed",
      async () => (await H.getJson<any>("/api/seq/record")).recording === true,
    )

    // The playhead is animated client-side at frame rate, not stepped by
    // server polls: sample its CSS transform across a short interval.
    await page.waitForFunction(
      () => (document.querySelector("#seq-playhead") as HTMLElement | null)?.style.opacity === "1",
      null,
      { timeout: 5000 },
    )
    const cursorX = async () =>
      (await page.locator("#seq-playhead").evaluate((el: Element) => {
        const transform = (el as HTMLElement).style.transform || getComputedStyle(el).transform
        const matrix = /matrix\(([^)]+)\)/.exec(transform)
        if (matrix) {
          const parts = matrix[1]!.split(",").map((v) => Number(v.trim()))
          return parts[4] ?? 0
        }
        return Number(transform.replace(/[^0-9.-]/g, "")) || 0
      })) as number
    const cursor0 = await cursorX()
    await page.waitForTimeout(80)
    const cursor1 = await cursorX()
    await page.waitForTimeout(160)
    const cursor2 = await cursorX()
    expect(cursor1 - cursor0).toBeGreaterThan(2)
    expect(cursor2 - cursor1).toBeGreaterThan(10)

    // Holding a computer-keyboard note shows its quantized live preview in
    // the focused roll lane while the take is in progress, aligned with the
    // client-side cursor.
    await page.keyboard.down("a")
    await page
      .locator("#seq-grid .roll-cell.preview")
      .first()
      .waitFor({ state: "visible", timeout: 5000 })
    const alignment = await page.evaluate(() => {
      const grid = document.querySelector("#seq-grid")
      const ph = document.querySelector("#seq-playhead") as HTMLElement | null
      const c0 = grid?.querySelector('[data-step="0"]') as HTMLElement | null
      const c1 = grid?.querySelector('[data-step="1"]') as HTMLElement | null
      if (!(grid instanceof HTMLElement) || ph === null || c0 === null || c1 === null) return null
      const g = grid.getBoundingClientRect()
      const r0 = c0.getBoundingClientRect()
      const r1 = c1.getBoundingClientRect()
      const matrix = /matrix\(([^)]+)\)/.exec(getComputedStyle(ph).transform)
      if (!matrix) return null
      const x = Number(matrix[1]!.split(",")[4]?.trim() ?? 0)
      const stride = r1.left - r0.left
      if (!(stride > 0)) return null
      const watch = Array.from(grid.querySelectorAll(".roll-cell")).map((el) =>
        Number((el as HTMLElement).dataset.step),
      )
      const len = Math.max(...watch.filter(Number.isFinite)) + 1
      const preview = grid.querySelector(".roll-cell.preview") as HTMLElement | null
      if (preview === null) return null
      const cursorStep = (x - (r0.left - g.left)) / stride
      return { cursorStep, previewStep: Number(preview.dataset.step), len }
    })
    if (alignment === null) throw new Error("could not measure playhead/preview alignment")
    const rawDiff = Math.abs(alignment.cursorStep - alignment.previewStep)
    const alignedDiff = Math.min(rawDiff, alignment.len - (rawDiff % alignment.len))
    expect(
      alignedDiff,
      `preview step ${alignment.previewStep} near cursor ${alignment.cursorStep.toFixed(2)}`,
    ).toBeLessThanOrEqual(2.6)
    await page.waitForTimeout(650)
    await page.keyboard.up("a")
    await page.waitForTimeout(200)
    await page.keyboard.down("s")
    await page.waitForTimeout(300)
    await page.keyboard.up("s")
    await page.waitForTimeout(200)

    // R again stops the take; playback continues and notes finalize.
    await page.keyboard.press("r")
    await H.waitFor(
      "record button inactive",
      async () => (await page.locator("#seq-record").getAttribute("aria-pressed")) === "false",
    )
    await H.waitSeq(
      "recorded keyboard notes landed",
      (s) => laneNotes(s, chan).length >= 2,
      temp.index,
    )
    const notes = laneNotes(await H.getJson<any>(`/api/seq/scene/${temp.index}`), chan)
    expect(notes.length).toBeGreaterThanOrEqual(2)
    expect(new Set(notes.map((n: any) => n.step)).size).toBeGreaterThanOrEqual(2)
    for (const note of notes) {
      expect(note.step % 4, `note start ${note.step} aligned to quantize 4`).toBe(0)
      expect(Number(note.duration) % 4, `note duration ${note.duration} aligned`).toBe(0)
      expect(Number(note.duration)).toBeGreaterThanOrEqual(4)
    }
    await H.waitFor(
      "recording preview cleared after stop",
      async () => (await page.locator("#seq-grid .roll-cell.preview").count()) === 0,
    )

    // The whole take is one undoable edit.
    await page.locator("#seq-undo").click()
    await H.waitSeq(
      "undo cleared the recorded take",
      (s) => laneNotes(s, chan).length === 0,
      temp.index,
    )
    await page.locator("#seq-redo").click()
    await H.waitSeq(
      "redo restored the recorded take",
      (s) => laneNotes(s, chan).length >= 2,
      temp.index,
    )
    const beforeFine = laneNotes(await H.getJson<any>(`/api/seq/scene/${temp.index}`), chan).length

    // Finer sub-step grid (1/32 note = half a step): Space saves the take
    // while recording and notes carry fractional offsets/durations.
    await page.locator("#seq-record-quantize").selectOption("0.5")
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    await page.keyboard.press("r")
    await H.waitFor(
      "record button active for fine grid",
      async () => (await page.locator("#seq-record").getAttribute("aria-pressed")) === "true",
    )
    await page.waitForTimeout(180)
    await page.keyboard.down("d")
    await page.waitForTimeout(360)
    await page.keyboard.up("d")
    await page.waitForTimeout(160)
    await page.keyboard.press("Space")
    await H.waitFor(
      "Space saved the take",
      async () => (await page.locator("#seq-record").getAttribute("aria-pressed")) === "false",
    )
    await H.waitSeq(
      "fine-grid note landed via Space save",
      (s) => laneNotes(s, chan).length > beforeFine,
      temp.index,
    )
    const fineNotes = laneNotes(await H.getJson<any>(`/api/seq/scene/${temp.index}`), chan)
    const fineTake = fineNotes.filter((n: any) => {
      const offset = Number(n.offset ?? 0)
      return Math.abs(offset * 2 - Math.round(offset * 2)) < 0.01
    })
    expect(fineTake.length).toBeGreaterThanOrEqual(beforeFine)
    for (const note of fineNotes) {
      const offset = Number(note.offset ?? 0)
      expect(offset, `offset ${offset} is a half-step multiple`).toBeGreaterThanOrEqual(0)
      expect(Math.abs(offset * 2 - Math.round(offset * 2))).toBeLessThan(0.01)
      expect(Number(note.duration)).toBeGreaterThanOrEqual(0.5)
      expect(Math.abs(Number(note.duration) * 2 - Math.round(Number(note.duration) * 2))).toBeLessThan(0.01)
    }
    expect(desktop.errors).toEqual([])
  } finally {
    if (desktop) await desktop.close()
    await H.http("POST", "/api/seq/scene/stop", {}).catch(() => {})
    await H.removeTempSceneByName(temp.name).catch(() => {})
  }
})

browserTest("overlays, compact pages, devices and backup hint render", async () => {
  if (H.isSim) {
    await H.injectSimDevices({ mpk: true, launchpad: true })
  }
  try {
    // Desktop overlays.
    {
      const handle = await open(H.VIEWPORTS.desktop, "#/play")
      try {
        const { page } = handle

        await page.locator("#snap-btn").click()
        await H.waitVisible(page, "#snap-overlay")
        await H.waitText(page, "#snap-overlay-title", "Snapshots")
        await page.locator("#snap-overlay .modal-head button", { hasText: "close" }).click()
        await H.waitHidden(page, "#snap-overlay")

        await page.locator("#setlist-btn").click()
        await H.waitVisible(page, "#setlist-overlay")
        await H.waitText(page, "#setlist-overlay-title", "Setlist")
        await H.waitVisible(page, "#setlist-close")
        await page.locator("#setlist-close").click()
        await H.waitHidden(page, "#setlist-overlay")

        await page.locator("#health-btn").click()
        await H.waitVisible(page, "#health-overlay")
        await H.waitText(page, "#health-overlay-title", "System health")
        await page
          .locator("#health-overlay .health-summary, #health-overlay .health-error")
          .first()
          .waitFor({ state: "visible", timeout: 8000 })
        expect(await page.locator("#health-overlay .backup-section .hint").innerText()).toContain(
          "decks + recovery snapshot",
        )
        await H.waitVisible(page, "#health-overlay #backup-download")
        await page.locator("#health-close").click()
        await H.waitHidden(page, "#health-overlay")

        expect(await H.horizontalOverflow(page)).toBe(false)
        expect(handle.errors).toEqual([])
      } finally {
        await handle.close()
      }
    }

    // Compact More pages.
    {
      const handle = await open(H.VIEWPORTS.compact, "#/play")
      try {
        const { page } = handle
        await page.locator('#m-nav button[data-mtab="more"]').click()
        await H.waitVisible(page, "#m-more")
        await H.waitText(page, "#m-more-title", "More")
        await page.locator("#m-more-body .m-more-item").first().waitFor({ state: "visible" })
        const rootItems = await page.locator("#m-more-body .m-more-item .m-more-txt b").allTextContents()
        for (const expected of ["Setlist", "Snapshots & ZS3", "Devices & routing", "About & status"]) {
          expect(rootItems).toContain(expected)
        }

        // Snapshots page.
        await page
          .locator("#m-more-body .m-more-item")
          .filter({ has: page.locator("b", { hasText: "Snapshots & ZS3" }) })
          .click()
        await H.waitText(page, "#m-more-title", "Snapshots & ZS3")
        await H.waitVisible(page, "#m-more-body .snap-body")
        await page.locator("#m-more-back").click()
        await H.waitText(page, "#m-more-title", "More")

        // Setlist page.
        await page
          .locator("#m-more-body .m-more-item")
          .filter({ has: page.locator("b", { hasText: "Setlist" }) })
          .click()
        await H.waitText(page, "#m-more-title", "Setlist")
        await H.waitVisible(page, "#m-more-body .setlist-body")
        await page.locator("#m-more-back").click()
        await H.waitText(page, "#m-more-title", "More")

        // Devices page + device detail pages (MPK/Launchpad conditional).
        await page
          .locator("#m-more-body .m-more-item")
          .filter({ has: page.locator("b", { hasText: "Devices & routing" }) })
          .click()
        await H.waitText(page, "#m-more-title", "Devices & routing")
        const bodyText = await page.locator("#m-more-body").innerText()
        expect(
          bodyText.includes("Follow focus") || bodyText.includes("No hardware MIDI inputs detected"),
        ).toBe(true)
        const deviceNames = (await page
          .locator("#m-more-body .m-more-item .m-more-txt b")
          .allTextContents()) as string[]

        const deviceItem = (name: string) =>
          page
            .locator("#m-more-body .m-more-item")
            .filter({ has: page.locator("b", { hasText: name }) })
            .first()

        const mpkName = deviceNames.find((n) => /mpk\s*mini\s*play/i.test(n))
        if (mpkName) {
          await deviceItem(mpkName).click()
          await H.waitText(page, "#m-more-title", mpkName)
          await H.waitVisible(page, "#mpk-keys-deck")
          await H.waitVisible(page, "#mpk-pads-deck")
          for (let i = 0; i < 8; i++) await H.waitVisible(page, `#mpk-knob-${i}`)
          await H.waitVisible(page, "#mpk-targets")
          await page.locator("#m-more-back").click()
          await H.waitText(page, "#m-more-title", "Devices & routing")
        }

        const lpName = deviceNames.find((n) => /launchpad/i.test(n))
        if (lpName) {
          await deviceItem(lpName).click()
          await H.waitText(page, "#m-more-title", lpName)
          expect(await page.locator("#m-more-body").innerText()).toContain(
            "Launchpad — owned by the Rust surface",
          )
          await page.locator("#m-more-back").click()
          await H.waitText(page, "#m-more-title", "Devices & routing")
        }

        const otherName = deviceNames.find((n) => n !== mpkName && n !== lpName)
        if (otherName) {
          await deviceItem(otherName).click()
          await H.waitText(page, "#m-more-title", otherName)
          await page.locator("#m-more-back").click()
          await H.waitText(page, "#m-more-title", "Devices & routing")
        }

        await page.locator("#m-more-back").click()
        await H.waitText(page, "#m-more-title", "More")

        // About page includes health + backup hint.
        await page
          .locator("#m-more-body .m-more-item")
          .filter({ has: page.locator("b", { hasText: "About & status" }) })
          .click()
        await H.waitText(page, "#m-more-title", "About & status")
        expect(await page.locator("#m-more-body").innerText()).toContain("Backup & restore")
        expect(await page.locator("#m-more-body .backup-section .hint").innerText()).toContain(
          "decks + recovery snapshot",
        )
        await H.waitVisible(page, "#backup-download")

        expect(await H.horizontalOverflow(page)).toBe(false)
        expect(handle.errors).toEqual([])
      } finally {
        await handle.close()
      }
    }
  } finally {
    if (H.isSim) await H.clearSimDevices()
  }
})
