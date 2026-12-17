// Shared helpers for the hardware-independent integration suite.
//
// Target selection:
//   INTEGRATION_TARGET=sim  (default)  SIM_URL / BASE_URL, default http://127.0.0.1:8099
//   INTEGRATION_TARGET=live            LIVE_URL / BASE_URL, default https://${ZHOST:-zynthian.local}:8443
//   INTEGRATION_TARGET=url             BASE_URL required (any deployment)
//
// Tests never require physical MIDI hardware.  Destructive writes are limited
// to the simulator unless INTEGRATION_ALLOW_DESTRUCTIVE=1 is set explicitly.

import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const target = (process.env.INTEGRATION_TARGET ?? "sim").trim().toLowerCase()
export const isSim = target === "sim"
export const isLive = target === "live"

const simUrl = process.env.SIM_URL ?? "http://127.0.0.1:8099"
const liveUrl =
  process.env.LIVE_URL ??
  (process.env.ZHOST ? `https://${process.env.ZHOST}:8443` : "https://zynthian.local:8443")
export const BASE_URL = (process.env.BASE_URL ?? (target === "live" ? liveUrl : simUrl)).replace(/\/+$/, "")
export const destructiveAllowed =
  isSim || process.env.INTEGRATION_ALLOW_DESTRUCTIVE === "1"

if (BASE_URL.startsWith("https://") && process.env.NODE_TLS_REJECT_UNAUTHORIZED === undefined) {
  // Self-signed certificate on the live box; run.sh also exports this.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
}

// ---------------------------------------------------------------------------
// HTTP helpers

export interface HttpResult<T = any> {
  readonly status: number
  readonly ok: boolean
  readonly body: T
  readonly text: string
  readonly headers: Headers
}

export async function http<T = any>(
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 20000,
): Promise<HttpResult<T>> {
  const url = path.startsWith("http") ? path : `${BASE_URL}${path}`
  const init: RequestInit = {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  }
  let res: Response
  try {
    res = await fetch(url, init)
  } catch (error) {
    throw new Error(`${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const text = await res.text()
  let parsed: any = null
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  return { status: res.status, ok: res.ok, body: parsed as T, text, headers: res.headers }
}

export function expectStatus<T>(result: HttpResult<T>, expected: number, context = ""): HttpResult<T> {
  if (result.status !== expected) {
    const prefix = context ? `${context}: ` : ""
    throw new Error(
      `${prefix}expected HTTP ${expected}, got ${result.status} (${result.text.slice(0, 300)})`,
    )
  }
  return result
}

export async function getJson<T = any>(path: string): Promise<T> {
  const res = await http<T>("GET", path)
  if (!res.ok) {
    throw new Error(`GET ${path} -> HTTP ${res.status}: ${res.text.slice(0, 300)}`)
  }
  return res.body
}

export async function postJson<T = any>(path: string, body: unknown = {}): Promise<T> {
  const res = await http<T>("POST", path, body)
  if (!res.ok) {
    throw new Error(`POST ${path} -> HTTP ${res.status}: ${res.text.slice(0, 300)}`)
  }
  return res.body
}

export async function waitFor<T>(
  label: string,
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 8000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value as T
    } catch (error) {
      lastError = error
    }
    await Bun.sleep(intervalMs)
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : ""
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}${suffix}`)
}

// ---------------------------------------------------------------------------
// Simulator-only helpers

export async function resetSim(): Promise<void> {
  if (!isSim) return
  await postJson("/__sim/reset", {})
}

export async function injectSimDevices(opts: { mpk?: boolean; launchpad?: boolean }): Promise<void> {
  if (!isSim) return
  await postJson("/__sim/devices", opts)
}

export async function clearSimDevices(): Promise<void> {
  if (!isSim) return
  await http("DELETE", "/__sim/devices")
}

export async function setSimDelayState(ms: number, times = 1): Promise<void> {
  if (!isSim) return
  await postJson("/__sim/delay_state", { ms, times })
}

// ---------------------------------------------------------------------------
// State / model helpers

export const getState = () => getJson<any>("/api/state")
export const getMpkState = () => getJson<any>("/api/mpk/state")
export const getLpState = () => getJson<any>("/api/lp/state")
export const getSeqState = (phrase = 0) =>
  getJson<any>(phrase === 0 ? "/api/seq/state" : `/api/seq/scene/${phrase}`)
export const getSeqScenes = () => getJson<any>("/api/seq/scenes")

export const decksOfState = (state: any): any[] =>
  ((state?.zynthian?.chains ?? []) as any[])
    .filter((c) => c.id !== 0)
    .slice()
    .sort((a, b) => a.id - b.id)

export const synthOfDeck = (deck: any): any | null =>
  ((deck?.processors ?? []) as any[]).find((p) => p.kind === "synth") ?? null

export const fxOfDeck = (deck: any): any[] =>
  ((deck?.processors ?? []) as any[]).filter((p) => p.kind === "fx" && p.eng_code !== "MI")

export const deckTitle = (deck: any): string =>
  deck?.title || `Deck ${deck?.id ?? "?"}`

export const deckChannel = (deck: any): number =>
  Number.isInteger(deck?.midi_chan) ? deck.midi_chan : 0

export const activeChainIdOf = (state: any): number | null =>
  typeof state?.zynthian?.active_chain_id === "number" ? state.zynthian.active_chain_id : null

export const focusedDeckOf = (state: any): any | null => {
  const decks = decksOfState(state)
  const active = activeChainIdOf(state)
  return decks.find((d) => d.id === active) ?? decks.find((d) => synthOfDeck(d) !== null) ?? decks[0] ?? null
}

export function chooseSynthDeck(
  state: any,
  opts: { excludeId?: number | null; preferPreset?: boolean } = {},
): any | null {
  const decks = decksOfState(state).filter(
    (d) => synthOfDeck(d) !== null && Number.isInteger(d.midi_chan) && d.id !== opts.excludeId,
  )
  if (decks.length === 0) return null
  if (opts.preferPreset !== false) {
    const withPreset = decks.find((d) => synthOfDeck(d)?.preset !== null && synthOfDeck(d)?.preset !== undefined)
    if (withPreset) return withPreset
  }
  return decks[0]
}

export function chooseNonFocusedDeck(state: any): any | null {
  return chooseSynthDeck(state, { excludeId: activeChainIdOf(state), preferPreset: true })
}

export const waitState = (
  label: string,
  predicate: (state: any) => boolean,
  timeoutMs = 6000,
) =>
  waitFor(label, async () => {
    const state = await getState()
    return predicate(state) ? state : null
  }, timeoutMs)

export const waitSeq = (
  label: string,
  predicate: (state: any) => boolean,
  phrase = 0,
  timeoutMs = 6000,
) =>
  waitFor(label, async () => {
    const state = await getSeqState(phrase)
    return predicate(state) ? state : null
  }, timeoutMs)

export const waitMpk = (
  label: string,
  predicate: (state: any) => boolean,
  timeoutMs = 6000,
) =>
  waitFor(label, async () => {
    const state = await getMpkState()
    return predicate(state) ? state : null
  }, timeoutMs)

export const waitLp = (
  label: string,
  predicate: (state: any) => boolean,
  timeoutMs = 6000,
) =>
  waitFor(label, async () => {
    const state = await getLpState()
    return predicate(state) ? state : null
  }, timeoutMs)

export const findDeck = (state: any, deckId: number): any | null =>
  decksOfState(state).find((d) => d.id === deckId) ?? null

export const findController = (
  deck: any,
  symbol: string,
  procId?: number | null,
): { proc: any; ctrl: any } | null => {
  for (const proc of deck?.processors ?? []) {
    if (procId !== undefined && procId !== null && proc.id !== procId) continue
    for (const ctrl of proc.controllers ?? []) {
      if (ctrl.symbol === symbol) return { proc, ctrl }
    }
  }
  return null
}

export const numClose = (a: number, b: number, epsilon = 1e-3): boolean =>
  Math.abs(Number(a) - Number(b)) <= epsilon

// ---------------------------------------------------------------------------
// Catalog / preset helpers

export async function loadEngines(): Promise<any[]> {
  await postJson("/api/cmd", { cmd: "engines" })
  const catalog = await getJson<any>("/api/catalog/engines")
  return catalog?.engines ?? []
}

export interface PresetLocation {
  readonly bank: number
  readonly bankName: string
  readonly index: number
  readonly preset: string
  readonly presetCount: number
}

export async function findPresetLocation(
  chainId: number,
  presetName: string | null | undefined,
  bankName?: string | null,
): Promise<PresetLocation | null> {
  if (!presetName) return null
  await postJson("/api/cmd", { cmd: "banks", chain_id: chainId })
  const bankCatalog = await getJson<any>("/api/catalog/banks")
  const banks = ((bankCatalog?.banks ?? []) as any[]).slice()
  if (bankName) {
    banks.sort((a, b) => Number(b.name === bankName) - Number(a.name === bankName))
  }
  for (const bank of banks) {
    await postJson("/api/cmd", { cmd: "presets", chain_id: chainId, bank: bank.index })
    const presetCatalog = await getJson<any>("/api/catalog/presets")
    const presets = ((presetCatalog?.presets ?? []) as any[]).slice()
    const found = presets.find((p) => p.name === presetName)
    if (found) {
      return {
        bank: bank.index,
        bankName: bank.name,
        index: found.index,
        preset: found.name,
        presetCount: presets.length,
      }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Baseline capture / restore (deck, MPK, LP, focus)

export interface ControllerBaseline {
  readonly procId: number
  readonly symbol: string
  readonly value: number
  readonly min: number
  readonly max: number
  readonly toggle: boolean
  readonly labels: ReadonlyArray<string> | null
  readonly name: string
}

export interface DeckBaseline {
  readonly id: number
  readonly title: string
  readonly chan: number | null
  readonly engine: string | null
  readonly preset: string | null
  readonly bank: string | null
  readonly presetLocation: PresetLocation | null
  readonly mixer: { level: number; balance: number; mute: boolean; solo: boolean }
  readonly synthProcId: number | null
  readonly controllers: ReadonlyArray<ControllerBaseline>
}

export async function captureDeckBaseline(deckId?: number): Promise<DeckBaseline> {
  const state = await getState()
  const decks = decksOfState(state)
  const deck =
    (deckId !== undefined ? decks.find((d) => d.id === deckId) : focusedDeckOf(state)) ??
    decks.find((d) => synthOfDeck(d) !== null) ??
    decks[0]
  if (!deck) throw new Error("no decks available to capture a baseline")
  const synth = synthOfDeck(deck)
  const controllers: ControllerBaseline[] = []
  for (const proc of deck.processors ?? []) {
    for (const ctrl of proc.controllers ?? []) {
      controllers.push({
        procId: proc.id,
        symbol: ctrl.symbol,
        value: Number(ctrl.value),
        min: Number(ctrl.min),
        max: Number(ctrl.max),
        toggle: ctrl.toggle === true,
        labels: ctrl.labels ?? null,
        name: ctrl.name ?? ctrl.symbol,
      })
    }
  }
  const engine = synth ? (synth.name ?? null) : null
  const preset = synth ? (synth.preset ?? null) : null
  const bank = synth ? (synth.bank ?? null) : null
  const presetLocation = synth && preset ? await findPresetLocation(deck.id, preset, bank) : null
  return {
    id: deck.id,
    title: deckTitle(deck),
    chan: Number.isInteger(deck.midi_chan) ? deck.midi_chan : null,
    engine,
    preset,
    bank,
    presetLocation,
    mixer: {
      level: Number(deck.mixer?.level ?? 0.8),
      balance: Number(deck.mixer?.balance ?? 0),
      mute: deck.mixer?.mute === true,
      solo: deck.mixer?.solo === true,
    },
    synthProcId: synth?.id ?? null,
    controllers,
  }
}

export async function restoreDeckPreset(baseline: DeckBaseline): Promise<void> {
  if (baseline.preset === null) return
  const state = await getState()
  const deck = findDeck(state, baseline.id)
  const synth = synthOfDeck(deck)
  if (deck && synth?.preset === baseline.preset) return
  const loc = baseline.presetLocation ?? (await findPresetLocation(baseline.id, baseline.preset, baseline.bank))
  if (!loc) return
  await postJson("/api/cmd", {
    cmd: "set_preset",
    chain_id: baseline.id,
    bank: loc.bank,
    index: loc.index,
  })
  await waitState(`preset restore on deck ${baseline.id}`, (s) => {
    const d = findDeck(s, baseline.id)
    return synthOfDeck(d)?.preset === baseline.preset
  })
}

export async function restoreDeckMixer(baseline: DeckBaseline): Promise<void> {
  const state = await getState()
  const deck = findDeck(state, baseline.id)
  if (!deck) return
  const m = deck.mixer ?? {}
  const matches =
    numClose(m.level ?? 0, baseline.mixer.level) &&
    numClose(m.balance ?? 0, baseline.mixer.balance) &&
    (m.mute === true) === baseline.mixer.mute &&
    (m.solo === true) === baseline.mixer.solo
  if (matches) return
  await postJson("/api/cmd", {
    cmd: "mixer",
    chain_id: baseline.id,
    level: baseline.mixer.level,
    balance: baseline.mixer.balance,
    mute: baseline.mixer.mute,
    solo: baseline.mixer.solo,
  })
  await waitState(`mixer restore on deck ${baseline.id}`, (s) => {
    const d = findDeck(s, baseline.id)
    const dm = d?.mixer ?? {}
    return (
      numClose(dm.level ?? 0, baseline.mixer.level) &&
      numClose(dm.balance ?? 0, baseline.mixer.balance) &&
      (dm.mute === true) === baseline.mixer.mute &&
      (dm.solo === true) === baseline.mixer.solo
    )
  })
}

export async function restoreDeckController(
  baseline: DeckBaseline,
  symbol: string,
): Promise<void> {
  const target = baseline.controllers.find((c) => c.symbol === symbol)
  if (!target) return
  const state = await getState()
  const deck = findDeck(state, baseline.id)
  const found = findController(deck, symbol, target.procId)
  if (found && numClose(found.ctrl.value, target.value)) return
  await postJson("/api/cmd", {
    cmd: "set_param",
    chain_id: baseline.id,
    proc_id: target.procId,
    symbol: target.symbol,
    value: target.value,
  })
  await waitState(`param ${symbol} restore on deck ${baseline.id}`, (s) => {
    const d = findDeck(s, baseline.id)
    const cur = findController(d, symbol, target.procId)
    return cur !== null && numClose(cur.ctrl.value, target.value)
  })
}

export async function restoreDeckBaseline(baseline: DeckBaseline): Promise<void> {
  await restoreDeckPreset(baseline)
  await restoreDeckMixer(baseline)
  for (const ctrl of baseline.controllers) {
    await restoreDeckController(baseline, ctrl.symbol)
  }
}

export interface MpkBaseline {
  readonly keysChan: number | null
  readonly padsChan: number | null
  readonly knobActions: ReadonlyArray<string>
}

export interface LpBaseline {
  readonly padMode: string
  readonly mixFn: string
  readonly armedChan: number | null
  readonly root: number
  readonly scale: string
  readonly octave: number
  readonly padPage: number
  readonly rollBase: number
  readonly setlistPage: number
}

export interface GlobalBaseline {
  readonly activeChainId: number | null
  readonly mpk: MpkBaseline
  readonly lp: LpBaseline
}

export async function captureGlobalBaseline(): Promise<GlobalBaseline> {
  const [state, mpk, lp] = await Promise.all([getState(), getMpkState(), getLpState()])
  return {
    activeChainId: activeChainIdOf(state),
    mpk: {
      keysChan: typeof mpk.keysChan === "number" ? mpk.keysChan : null,
      padsChan: typeof mpk.padsChan === "number" ? mpk.padsChan : null,
      knobActions: [...(mpk.knobActions ?? [])],
    },
    lp: {
      padMode: lp.padMode ?? "stepper",
      mixFn: lp.mixFn ?? "none",
      armedChan: typeof lp.armedChan === "number" ? lp.armedChan : null,
      root: typeof lp.root === "number" ? lp.root : 0,
      scale: lp.scale ?? "minor pentatonic",
      octave: typeof lp.octave === "number" ? lp.octave : 48,
      padPage: typeof lp.padPage === "number" ? lp.padPage : 0,
      rollBase: typeof lp.rollBase === "number" ? lp.rollBase : 48,
      setlistPage: typeof lp.setlistPage === "number" ? lp.setlistPage : 0,
    },
  }
}

export async function restoreMpkBaseline(mpk: MpkBaseline): Promise<void> {
  const current = await getMpkState()
  const same =
    (typeof current.keysChan === "number" ? current.keysChan : null) === mpk.keysChan &&
    (typeof current.padsChan === "number" ? current.padsChan : null) === mpk.padsChan &&
    JSON.stringify(current.knobActions ?? []) === JSON.stringify(mpk.knobActions)
  if (same) return
  await postJson("/api/mpk/action", {
    action: "set",
    keysChan: mpk.keysChan,
    padsChan: mpk.padsChan,
    knobActions: [...mpk.knobActions],
  })
  await waitMpk("MPK settings restore", (s) => {
    const keys = typeof s.keysChan === "number" ? s.keysChan : null
    const pads = typeof s.padsChan === "number" ? s.padsChan : null
    return (
      keys === mpk.keysChan &&
      pads === mpk.padsChan &&
      JSON.stringify(s.knobActions ?? []) === JSON.stringify(mpk.knobActions)
    )
  })
}

export async function restoreLpBaseline(lp: LpBaseline): Promise<void> {
  const current = await getLpState()
  const same =
    current.padMode === lp.padMode &&
    current.mixFn === lp.mixFn &&
    current.armedChan === lp.armedChan &&
    current.root === lp.root &&
    current.scale === lp.scale &&
    current.octave === lp.octave &&
    current.padPage === lp.padPage &&
    current.rollBase === lp.rollBase &&
    (current.setlistPage ?? 0) === lp.setlistPage
  if (same) return
  await postJson("/api/lp/action", {
    action: "set",
    padMode: lp.padMode,
    mixFn: lp.mixFn,
    armedChan: lp.armedChan,
    root: lp.root,
    scale: lp.scale,
    octave: lp.octave,
    padPage: lp.padPage,
    rollBase: lp.rollBase,
    setlistPage: lp.setlistPage,
  })
  await waitLp("Launchpad settings restore", (s) => {
    return (
      s.padMode === lp.padMode &&
      s.mixFn === lp.mixFn &&
      s.armedChan === lp.armedChan &&
      s.root === lp.root &&
      s.scale === lp.scale &&
      s.octave === lp.octave &&
      s.padPage === lp.padPage &&
      s.rollBase === lp.rollBase &&
      (s.setlistPage ?? 0) === lp.setlistPage
    )
  })
}

export async function restoreActiveChain(chainId: number | null): Promise<void> {
  if (chainId === null) return
  const state = await getState()
  if (activeChainIdOf(state) === chainId) return
  await postJson("/api/cmd", { cmd: "focus", chain_id: chainId })
  await waitState(`active chain restore ${chainId}`, (s) => activeChainIdOf(s) === chainId)
}

export async function restoreGlobalBaseline(baseline: GlobalBaseline): Promise<void> {
  await restoreMpkBaseline(baseline.mpk)
  await restoreLpBaseline(baseline.lp)
  await restoreActiveChain(baseline.activeChainId)
}

// ---------------------------------------------------------------------------
// Sequencer helpers

export const uniqueName = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

export interface TempScene {
  readonly index: number
  readonly name: string
}

export async function createTempScene(prefix = "Integration"): Promise<TempScene> {
  const name = uniqueName(prefix)
  const reply = await postJson<any>("/api/seq/scene/add", { name })
  if (typeof reply?.scene !== "number") {
    throw new Error(`scene/add reply missing scene index: ${JSON.stringify(reply)}`)
  }
  return { index: reply.scene, name }
}

export async function findSceneByName(name: string): Promise<number | null> {
  const view = await getSeqScenes()
  const found = ((view?.scenes ?? []) as any[]).find((s) => s.name === name)
  return found ? found.index : null
}

export async function removeTempSceneByName(name: string): Promise<boolean> {
  const index = await findSceneByName(name)
  if (index === null || index === 0) return false
  await postJson("/api/seq/scene/remove", { index })
  return true
}

export async function removeTempScene(index: number): Promise<void> {
  if (index === 0) return
  await postJson("/api/seq/scene/remove", { index })
}

export interface SceneSignature {
  readonly phrase: number
  readonly tempo: number
  readonly decks: ReadonlyArray<{
    readonly chan: number
    readonly steps: number
    readonly beats: number
    readonly notes: ReadonlyArray<{ step: number; note: number; velocity: number; duration: number }>
  }>
}

export async function seqSceneSignature(index = 0): Promise<SceneSignature> {
  const state = await getSeqState(index)
  return {
    phrase: state.phrase,
    tempo: state.tempo,
    decks: ((state.decks ?? []) as any[]).map((d) => ({
      chan: d.chan,
      steps: d.steps,
      beats: d.beats,
      notes: ((d.notes ?? []) as any[])
        .map((n) => ({
          step: n.step,
          note: n.note,
          velocity: n.velocity,
          duration: Number(n.duration),
        }))
        .sort((a, b) => a.step - b.step || a.note - b.note),
    })),
  }
}

// ---------------------------------------------------------------------------
// Browser helpers (Playwright + Chromium)

export function findChromium(): string | null {
  const candidates: string[] = []
  if (process.env.CHROMIUM_PATH) candidates.push(process.env.CHROMIUM_PATH)
  const cache = join(homedir(), ".cache", "ms-playwright")
  try {
    if (existsSync(cache)) {
      const entries = readdirSync(cache)
      const chromiumDirs = entries
        .filter((name) => name.startsWith("chromium-"))
        .sort()
        .reverse()
      for (const dir of chromiumDirs) {
        candidates.push(join(cache, dir, "chrome-linux64", "chrome"))
        candidates.push(join(cache, dir, "chrome-linux", "chrome"))
      }
      const shellDirs = entries
        .filter((name) => name.startsWith("chromium_headless_shell-"))
        .sort()
        .reverse()
      for (const dir of shellDirs) {
        candidates.push(join(cache, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"))
      }
    }
  } catch {
    /* ignore unreadable cache */
  }
  try {
    const fromPlaywright = chromium.executablePath()
    if (fromPlaywright) candidates.push(fromPlaywright)
  } catch {
    /* playwright-core may not resolve a browser revision */
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

export const CHROMIUM_PATH = findChromium()
export const browserAvailable = CHROMIUM_PATH !== null

if (!browserAvailable) {
  console.warn(
    "[integration] Chromium not found — browser tests will be skipped. Set CHROMIUM_PATH or install a Playwright Chromium build.",
  )
  if (process.env.INTEGRATION_REQUIRE_BROWSER === "1") {
    throw new Error(
      "INTEGRATION_REQUIRE_BROWSER=1 but no Chromium binary was found (set CHROMIUM_PATH)",
    )
  }
}

export async function launchBrowser(): Promise<Browser> {
  if (!CHROMIUM_PATH) throw new Error("Chromium is unavailable")
  return chromium.launch({
    executablePath: CHROMIUM_PATH,
    headless: true,
    args: ["--no-sandbox", "--ignore-certificate-errors", "--disable-dev-shm-usage"],
  })
}

export interface Viewport {
  readonly width: number
  readonly height: number
}

export interface PageHandle {
  readonly page: Page
  readonly context: BrowserContext
  readonly errors: string[]
  readonly close: () => Promise<void>
}

export async function waitAppReady(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const w = window as unknown as { webui?: { app?: { z?: { chains?: unknown[] } } } }
      const chains = w?.webui?.app?.z?.chains
      const decks = document.querySelectorAll("#decks .deck").length
      // `#seq-scenes .seq-scene` only renders after the Bootstrap command has
      // completed (a poll can populate decks earlier, so decks alone is not
      // enough to know the initial seq/scene state has settled).
      const scenes = document.querySelectorAll("#seq-scenes .seq-scene").length
      const status = (document.querySelector("#status")?.textContent ?? "").trim()
      // The health button leaves its Idle/Loading labels only after the initial
      // Bootstrap command has resolved; this prevents a poll from making the
      // app look ready before the bootstrap snapshot is applied.
      const healthBtn = (document.querySelector("#health-btn")?.textContent ?? "").trim()
      return (
        Array.isArray(chains) &&
        chains.length > 0 &&
        decks > 0 &&
        scenes > 0 &&
        healthBtn !== "" &&
        healthBtn !== "health" &&
        healthBtn !== "health…" &&
        status !== "" &&
        status !== "connecting…" &&
        !status.includes("box unreachable")
      )
    },
    null,
    { timeout: 15000 },
  )
}

export async function openApp(
  browser: Browser,
  viewport: Viewport,
  hash = "#/play",
): Promise<PageHandle> {
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`))
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`)
  })
  const path = hash.startsWith("#") ? hash : `#${hash}`
  await page.goto(`${BASE_URL}/${path}`, { waitUntil: "domcontentloaded" })
  await waitAppReady(page)
  return {
    page,
    context,
    errors,
    close: async () => {
      try {
        await context.close()
      } catch {
        /* already closed */
      }
    },
  }
}

export async function closePage(handle: PageHandle): Promise<string[]> {
  const errors = [...handle.errors]
  await handle.close()
  return errors
}

export async function horizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(
    () =>
      Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) >
      window.innerWidth + 1,
  )
}

export async function waitText(
  page: Page,
  selector: string,
  expected: string,
  timeout = 6000,
): Promise<void> {
  await page.waitForFunction(
    ([sel, text]) => {
      const el = document.querySelector(sel as string)
      return (el?.textContent ?? "").includes(text as string)
    },
    [selector, expected],
    { timeout },
  )
}

export async function waitVisible(page: Page, selector: string, timeout = 6000): Promise<void> {
  await page.locator(selector).first().waitFor({ state: "visible", timeout })
}

export async function waitHidden(page: Page, selector: string, timeout = 6000): Promise<void> {
  await page.locator(selector).first().waitFor({ state: "hidden", timeout })
}

export const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  desktopNarrow: { width: 1024, height: 768 },
  compact: { width: 390, height: 844 },
  landscape: { width: 844, height: 390 },
} as const
