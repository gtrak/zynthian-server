// Browser entry: mount the Effect UI root and expose a small debug/compat
// facade (`window.webui`) backed by the live Model and message loop.

import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { BrowserHost } from "effect/ui/html"
import { App } from "./app.js"
import { AppMessage } from "./domain/messages.js"
import type { LpActionPayload } from "./domain/commands.js"
import { makeLpSet } from "./domain/commands.js"
import type { AppModel, MixFn, PadMode } from "./domain/model.js"
import { readInitialProps } from "./core/prefs.js"
import { isCompactViewport, routeHash, routeOfHash, routeTab } from "./core/navigation.js"
import { monitorActive, monitorPillText } from "./core/monitor.js"
import { padCenter, padGeom, rightCenter, topCenter } from "./core/canvas.js"
import { decksOf } from "./core/decks.js"
import { laneForDeck } from "./core/sequencer.js"

const storage = window.localStorage
const viewport = { width: window.innerWidth, height: window.innerHeight }
let initialHash = window.location.hash || "#/play"
let historyState: unknown = window.history.state
if (isCompactViewport(viewport)) {
  initialHash = routeHash(routeOfHash(initialHash))
  window.history.replaceState({ app: true }, "", initialHash)
  historyState = { app: true }
}
const props = readInitialProps(storage, {
  viewport,
  hash: initialHash,
  historyState,
  fullscreen: document.fullscreenElement !== null,
  online: navigator.onLine,
})

interface RootLike {
  readonly model: () => AppModel | undefined
  readonly send: (message: AppMessage) => void
}

const toLpPayload = (raw: unknown): LpActionPayload | null => {
  if (raw === null || typeof raw !== "object") return null
  const a = raw as Record<string, unknown>
  const action = typeof a.action === "string" ? a.action : ""
  if (action === "top" && typeof a.t === "number") {
    return { _tag: "Top", t: a.t }
  }
  if (action === "right" && typeof a.q === "number") {
    return { _tag: "Right", q: a.q }
  }
  if (action === "pad" && typeof a.i === "number") {
    return {
      _tag: "Pad",
      i: a.i,
      on: a.on !== false,
      vel: typeof a.vel === "number" ? a.vel : 100,
    }
  }
  if (action === "set") {
    return makeLpSet({
      ...(typeof a.padMode === "string" ? { padMode: a.padMode as PadMode } : {}),
      ...(typeof a.mixFn === "string" ? { mixFn: a.mixFn as MixFn } : {}),
      ...(typeof a.armedChan === "number" ? { armedChan: a.armedChan } : {}),
      ...(typeof a.armedDeck === "number" ? { armedDeck: a.armedDeck } : {}),
      ...(typeof a.root === "number" ? { root: a.root } : {}),
      ...(typeof a.scale === "string" ? { scale: a.scale } : {}),
      ...(typeof a.octave === "number" ? { octave: a.octave } : {}),
      ...(typeof a.padPage === "number" ? { padPage: a.padPage } : {}),
      ...(typeof a.rollBase === "number" ? { rollBase: a.rollBase } : {}),
      ...(typeof a.setlistPage === "number" ? { setlistPage: a.setlistPage } : {}),
    })
  }
  return null
}

const legacyZ = (z: AppModel["z"]) => ({
  chains: z.chains.map((c) => ({
    id: c.id,
    title: c.title,
    midi_chan: c.midiChan,
    processors: c.processors.map((p) => ({
      id: p.id,
      kind: p.kind,
      name: p.name,
      slot: p.slot,
      eng_code: p.engCode,
      preset: p.preset,
      bypassed: p.bypassed,
      controllers: p.controllers.map((ctrl) => ({
        symbol: ctrl.symbol,
        name: ctrl.name,
        value: ctrl.value,
        min: ctrl.min,
        max: ctrl.max,
        default: ctrl.default,
        toggle: ctrl.toggle,
        labels: ctrl.labels,
        group: ctrl.group,
      })),
    })),
    mixer: { ...c.mixer },
  })),
  devices: z.devices.map((d) => ({ zmip: d.zmip, name: d.name, uid: d.uid })),
})

const installFacade = (root: RootLike): void => {
  const model = (): AppModel | undefined => root.model()
  const send = (message: AppMessage): void => root.send(message)

  const appFacade: Record<string, unknown> = {}
  Object.defineProperties(appFacade, {
    focus: { get: () => model()?.focusDeckId ?? null, enumerable: true },
    octave: { get: () => model()?.octave ?? 48, enumerable: true },
    surface: { get: () => model()?.surface ?? "keys", enumerable: true },
    follow: { get: () => model()?.followFocus ?? false, enumerable: true },
    lp: { get: () => model()?.lp, enumerable: true },
    z: {
      get: () => {
        const m = model()
        return m === undefined ? { chains: [], devices: [] } : legacyZ(m.z)
      },
      enumerable: true,
    },
    focusDeckId: { get: () => model()?.focusDeckId ?? null, enumerable: true },
    selectedProc: { get: () => model()?.selectedProcId ?? null, enumerable: true },
    rackPage: { get: () => model()?.rackPage ?? "Main", enumerable: true },
    soundTab: { get: () => model()?.sound.tab ?? "presets", enumerable: true },
    morePage: {
      get: () => {
        const m = model()
        if (m === undefined) return "root"
        const r = routeOfHash(m.location.hash)
        return r._tag === "MoreDevice" ? `device:${r.name}` : r._tag.slice(4).toLowerCase() || "root"
      },
      enumerable: true,
    },
    mtab: {
      get: () => {
        const m = model()
        return m === undefined ? "play" : routeTab(routeOfHash(m.location.hash))
      },
      enumerable: true,
    },
    seqView: { get: () => model()?.seqView ?? "steps", enumerable: true },
    devFollow: {
      get: () => {
        const m = model()
        const out: Record<string, boolean> = {}
        for (const z of m?.devFollow ?? []) out[String(z)] = true
        return out
      },
      enumerable: true,
    },
  })

  const monitorFacade = {
    get on() {
      const s = model()?.monitorState
      return s !== undefined && monitorActive(s)
    },
    get stats() {
      const s = model()?.monitorState
      return s !== undefined && s._tag === "On"
        ? s.stats
        : { bufferMs: 0, targetMs: 0, underruns: 0, dropped: 0, peak: 0 }
    },
    get mode() {
      return model()?.monitorMode ?? "auto"
    },
    get ctx() {
      const s = model()?.monitorState
      return s !== undefined && s._tag === "On" ? {} : null
    },
    get ws() {
      const s = model()?.monitorState
      return s !== undefined && s._tag === "On" ? {} : null
    },
    get label() {
      return monitorPillText(model()?.monitorState ?? { _tag: "Off" })
    },
    toggle() {
      send(AppMessage.ClickedMonitorToggle())
      return Promise.resolve()
    },
    setMode(mode: AppModel["monitorMode"]) {
      send(AppMessage.SelectedMonitorMode({ mode }))
    },
    setSink(sinkId: string) {
      send(AppMessage.SelectedMonitorSink({ sinkId }))
    },
  }

  const keyboardFacade = {
    get canvas() {
      return document.querySelector("#surface")
    },
    topCenter(t: number) {
      const m = model()
      const sz = m?.canvas ?? { width: 640, height: 240 }
      return topCenter(padGeom(sz.width, sz.height), t)
    },
    rightCenter(q: number) {
      const m = model()
      const sz = m?.canvas ?? { width: 640, height: 240 }
      return rightCenter(padGeom(sz.width, sz.height), q)
    },
    padCenter(i: number) {
      const m = model()
      const sz = m?.canvas ?? { width: 640, height: 240 }
      return padCenter(padGeom(sz.width, sz.height), i)
    },
    pressTop(t: number) {
      send(AppMessage.RequestedLpAction({ action: { _tag: "Top", t } }))
    },
    pressRight(q: number) {
      send(AppMessage.RequestedLpAction({ action: { _tag: "Right", q } }))
    },
    padOn(i: number, vel = 100) {
      send(AppMessage.RequestedLpAction({ action: { _tag: "Pad", i, on: true, vel } }))
    },
    padOff(i: number) {
      send(AppMessage.RequestedLpAction({ action: { _tag: "Pad", i, on: false, vel: 0 } }))
    },
    releaseAll() {
      send(AppMessage.WindowBlurred())
    },
  }

  const seqFacade = {
    get step() {
      return model()?.seq.step ?? 0
    },
    get playing() {
      return model()?.seq.playing ?? false
    },
    get length() {
      return model()?.seq.length ?? 16
    },
    get bpm() {
      return model()?.seq.tempo ?? 120
    },
    get scene() {
      return model()?.seqScene ?? 0
    },
    row(deckId: number) {
      const m = model()
      if (m === undefined) return { notes: new Map<number, number[]>(), note: 60, vel: 100, steps: 0 }
      const ds = decksOf(m)
      const lane = laneForDeck(m.seq, ds, deckId).lane
      return {
        notes: new Map(lane.notes.map((n) => [n.step, [...n.notes]])),
        note: lane.note,
        vel: lane.vel,
        steps: lane.steps,
      }
    },
  }

  const lpAction = (raw: unknown): Promise<void> => {
    const payload = toLpPayload(raw)
    if (payload === null) return Promise.resolve()
    const beforeLp = model()?.lp
    const beforeSeq = JSON.stringify(model()?.seq.lanes)
    send(AppMessage.RequestedLpAction({ action: payload }))
    return new Promise<void>((resolve) => {
      const started = Date.now()
      const check = (): void => {
        const m = model()
        if (
          m === undefined ||
          m.lp !== beforeLp ||
          JSON.stringify(m.seq.lanes) !== beforeSeq ||
          Date.now() - started > 800
        ) {
          resolve()
          return
        }
        setTimeout(check, 20)
      }
      check()
    })
  }

  const jsonFetch = async (input: string, init?: RequestInit): Promise<unknown> => {
    try {
      const r = await fetch(input, init)
      return await r.json()
    } catch {
      return null
    }
  }

  window.webui = {
    app: appFacade,
    monitor: monitorFacade,
    keyboard: keyboardFacade,
    seq: seqFacade,
    lpAction,
    lpState: () => jsonFetch("/api/lp/state"),
    apiState: () => jsonFetch("/api/state"),
    apiCmd: (cmd: Record<string, unknown>) =>
      jsonFetch("/api/cmd", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(cmd),
      }),
  }
}

declare global {
  interface Window {
    webui: unknown
  }
}

// Offline app-shell support: a service worker needs a secure context (HTTPS or
// localhost), and a rejected registration only means no offline shell — no
// console noise, no reload loops.
const registerServiceWorker = (): void => {
  if (!("serviceWorker" in navigator)) return
  const { protocol, hostname } = window.location
  const secureContext = protocol === "https:" || hostname === "localhost" || hostname === "127.0.0.1"
  if (!secureContext) return
  navigator.serviceWorker.register("/sw.js").catch(() => undefined)
}

const program = Effect.scoped(
  Effect.gen(function*() {
    const container = document.getElementById("app")
    if (container === null) return yield* Effect.die("missing #app container")
    container.replaceChildren()
    const root = yield* BrowserHost.mountEffect(App, props, container)
    installFacade(root)
    yield* Effect.never
  }),
).pipe(
  Effect.provide(FetchHttpClient.layer),
  Effect.catchCause((cause) =>
    Effect.sync(() => {
      console.error("zynthian-webui failed to start", cause)
    }),
  ),
)

Effect.runFork(program)
registerServiceWorker()
