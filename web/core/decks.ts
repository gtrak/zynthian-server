// Pure selectors for decks, instruments, physical-controller grouping and rack
// controllers.

import type {
  AppModel,
  Controller,
  Deck,
  EngineInfo,
  Processor,
  RackPage,
  ZynthDevice,
} from "../domain/model.js"
import { deckColour } from "./launchpad.js"

export interface PhysicalDevice {
  readonly name: string
  readonly zmips: ReadonlyArray<number>
  readonly uids: ReadonlyArray<string | null>
  readonly caps: ReadonlyArray<number>
}

export const decksOf = (model: Pick<AppModel, "z">): ReadonlyArray<Deck> =>
  model.z.chains.filter((c) => c.id !== 0).slice().sort((a, b) => a.id - b.id)

export const focusDeck = (model: Pick<AppModel, "z" | "focusDeckId">): Deck | null => {
  const list = decksOf(model)
  const byId = list.find((d) => d.id === model.focusDeckId)
  return byId ?? list[0] ?? null
}

export const armedDeck = (model: Pick<AppModel, "z" | "lp">): Deck | null => {
  const list = decksOf(model)
  return list.find((d) => d.id === model.lp.armedDeck) ?? null
}

export const synthOf = (deck: Deck | null): Processor | null =>
  deck === null ? null : deck.processors.find((p) => p.kind === "synth") ?? null

export const fxOf = (deck: Deck | null): ReadonlyArray<Processor> =>
  deck === null
    ? []
    : deck.processors.filter((p) => p.kind === "fx" && p.engCode !== "MI")

export const allProcessors = (deck: Deck | null): ReadonlyArray<Processor> => {
  if (deck === null) return []
  const syn = synthOf(deck)
  return syn === null ? fxOf(deck) : [syn, ...fxOf(deck)]
}

export const selectedProcessor = (model: AppModel, deck: Deck | null): Processor | null => {
  const all = allProcessors(deck)
  if (all.length === 0) return null
  return all.find((p) => p.id === model.selectedProcId) ?? synthOf(deck) ?? all[0] ?? null
}

/** Reconcile the focused deck id after server state changes: always a valid deck id or null. */
export const normalizedFocusId = (
  chains: ReadonlyArray<Deck>,
  current: number | null,
): number | null => {
  const list = chains.filter((c) => c.id !== 0).slice().sort((a, b) => a.id - b.id)
  if (current !== null && list.some((d) => d.id === current)) return current
  return list[0]?.id ?? null
}

export const deckTitle = (deck: Deck): string => deck.title || `Deck ${deck.id}`

/** One-line instrument/preset summary that never repeats the deck title. */
export const instrumentSummary = (deck: Deck): string => {
  const syn = synthOf(deck)
  if (syn === null) return "no instrument"
  const title = deckTitle(deck)
  const preset = syn.preset?.trim() ?? ""
  if (title === syn.name) return preset !== "" ? preset : "no preset"
  return preset !== "" ? `${syn.name} · ${preset}` : syn.name
}

export const deckIndex = (decks: ReadonlyArray<Deck>, deckId: number): number => {
  const i = decks.findIndex((d) => d.id === deckId)
  return i < 0 ? 0 : i
}

// ---------------------------------------------------------------------------
// Physical controllers (Zynthian zmips grouped with bridge capture indices)

const IGNORED_DEVICE = /zynseq|zynsmf|CV\/Gate|webui|Router Feedback|Step Sequencer|MIDI player/i

export const isLaunchpadName = (name: string | null | undefined): boolean =>
  /launchpad/i.test(name ?? "")

export const isMpkName = (name: string | null | undefined): boolean =>
  /mpk\s*mini\s*play/i.test(name ?? "")

export const shortDevName = (raw: string | null | undefined): string => {
  const s = String(raw ?? "midi")
  const out = s
    .replace(/\s+(LPX(\s+(DAW|MIDI))?)\s*\d*$/i, "")
    .replace(/\s+\d+$/, "")
    .trim()
  return out || s
}

export const physicalDevices = (
  model: Pick<AppModel, "z" | "bridgeDevices">,
): ReadonlyArray<PhysicalDevice> => {
  const by = new Map<string, { name: string; zmips: number[]; uids: Array<string | null>; caps: number[] }>()
  for (const d of model.z.devices) {
    const raw = d.name ?? d.uid ?? "midi"
    if (IGNORED_DEVICE.test(raw)) continue
    const name = shortDevName(raw)
    let g = by.get(name)
    if (g === undefined) {
      g = { name, zmips: [], uids: [], caps: [] }
      by.set(name, g)
    }
    g.zmips.push(d.zmip)
    g.uids.push(d.uid)
    // Zynthian's device uid is the ALSA hardware id, which JACK also exposes
    // as the first port alias (`USB:1.1.4/LPK25 IN 1`).  Prefer this exact
    // match: capture indices are not stable across replugs, and two devices
    // can share a product-name substring (the bug that once mapped the
    // LPK25 route onto f_midi).
    if (d.uid !== null && d.uid !== "") {
      for (const bd of model.bridgeDevices) {
        if (bd.aliases.includes(d.uid) && !g.caps.includes(bd.index)) g.caps.push(bd.index)
      }
    }
  }
  for (const g of by.values()) {
    // Name matching is only the fallback for devices without an alias match
    // (e.g. ttymidi/DIN-5, whose uid is not an ALSA rawmidi alias).
    if (g.caps.length > 0) continue
    for (const bd of model.bridgeDevices) {
      const b = shortDevName(bd.name)
      const a = shortDevName(g.name)
      if (b.toLowerCase().includes(a.toLowerCase()) || a.toLowerCase().includes(b.toLowerCase())) {
        if (!g.caps.includes(bd.index)) g.caps.push(bd.index)
      }
    }
  }
  return Array.from(by.values()).map((g) => ({
    name: g.name,
    zmips: g.zmips,
    uids: g.uids,
    caps: g.caps,
  }))
}

export const followsFocus = (model: Pick<AppModel, "devFollow">, zmip: number): boolean =>
  model.devFollow.includes(zmip)

// ---------------------------------------------------------------------------
// Engine catalogue filtering and rack presentation

export const isSynthEngine = (e: EngineInfo): boolean =>
  /Synth|Sampler|Special/i.test(e.type) || e.type === "MIDI Synth"

export const isFxEngine = (e: EngineInfo): boolean => e.type === "Audio Effect"

export const synthEngines = (engines: ReadonlyArray<EngineInfo>): ReadonlyArray<EngineInfo> =>
  engines.filter(isSynthEngine)

export const fxEngines = (engines: ReadonlyArray<EngineInfo>): ReadonlyArray<EngineInfo> =>
  engines
    .filter(isFxEngine)
    .slice()
    .sort((a, b) => (a.name || a.code).localeCompare(b.name || b.code))

export const searchEngines = (
  engines: ReadonlyArray<EngineInfo>,
  query: string,
  mode: "sound" | "overlay" | "fx" = "sound",
): ReadonlyArray<EngineInfo> => {
  const list = mode === "fx" ? fxEngines(engines) : synthEngines(engines)
  const q = query.trim().toLowerCase()
  if (q === "") return list
  return list.filter(
    (e) =>
      (e.name ?? "").toLowerCase().includes(q) ||
      (e.code ?? "").toLowerCase().includes(q) ||
      (e.cat ?? "").toLowerCase().includes(q),
  )
}

export const searchPresets = <T extends { readonly name: string }>(presets: ReadonlyArray<T>, query: string): ReadonlyArray<T> => {
  const q = query.trim().toLowerCase()
  if (q === "") return presets
  return presets.filter((p) => p.name.toLowerCase().includes(q))
}

export const rackControllers = (proc: Processor, page: RackPage): ReadonlyArray<Controller> => {
  const ctrls = proc.controllers.filter((c) => c.symbol !== "gain" || proc.kind === "synth")
  if (page === "Main") return ctrls.slice(0, 8)
  if (page === "Env") {
    const env = ctrls.filter((c) => /attack|decay|sustain|release|env|adsr/i.test(`${c.symbol} ${c.name} ${c.group ?? ""}`))
    return env.length > 0 ? env : ctrls.slice(0, 8)
  }
  return ctrls
}

/** Readable controller readout: labels first, then compact numbers (no float noise). */
export const formatControllerValue = (
  ctrl: Pick<Controller, "value" | "min" | "max" | "labels">,
): string => {
  const value = ctrl.value
  if (ctrl.labels !== null) {
    const label = ctrl.labels[Math.round(value)]
    if (label !== undefined) return label
  }
  if (!Number.isFinite(value) || Math.abs(value) < 1e-6) return "0"
  if (Math.abs(value - Math.round(value)) < 1e-6) return String(Math.round(value))
  if (Math.abs(value) >= 100) return String(Math.round(value))
  const fixed = value.toFixed(3).replace(/\.?0+$/, "")
  return fixed === "-0" ? "0" : fixed
}

export const controllerValueNormalized = (ctrl: Controller, value: number): number => {
  if (ctrl.toggle) return value ? 1 : 0
  const span = ctrl.max - ctrl.min
  return span > 0 ? (value - ctrl.min) / span : 0
}

export const findController = (
  model: Pick<AppModel, "z">,
  procId: number,
  symbol: string,
): Controller | null => {
  for (const chain of model.z.chains) {
    for (const proc of chain.processors) {
      if (proc.id === procId) {
        const c = proc.controllers.find((x) => x.symbol === symbol)
        if (c !== undefined) return c
      }
    }
  }
  return null
}

export const controllerChain = (
  model: Pick<AppModel, "z">,
  procId: number,
  symbol: string,
): { readonly chainId: number; readonly ctrl: Controller } | null => {
  for (const chain of model.z.chains) {
    for (const proc of chain.processors) {
      if (proc.id === procId) {
        const c = proc.controllers.find((x) => x.symbol === symbol)
        if (c !== undefined) return { chainId: chain.id, ctrl: c }
      }
    }
  }
  return null
}

/** Pure optimistic controller mutation (returns a new model). */
export const withControllerValue = (
  model: AppModel,
  procId: number,
  symbol: string,
  value: number,
): AppModel => ({
  ...model,
  z: {
    ...model.z,
    chains: model.z.chains.map((chain) => ({
      ...chain,
      processors: chain.processors.map((proc) =>
        proc.id === procId
          ? {
              ...proc,
              controllers: proc.controllers.map((c) =>
                c.symbol === symbol ? { ...c, value } : c,
              ),
            }
          : proc,
      ),
    })),
  },
})

/** Pure optimistic mixer mutation. */
export const withDeckMixer = (
  model: AppModel,
  chainId: number,
  patch: Partial<{ level: number; balance: number; mute: boolean; solo: boolean }>,
): AppModel => ({
  ...model,
  z: {
    ...model.z,
    chains: model.z.chains.map((chain) =>
      chain.id === chainId ? { ...chain, mixer: { ...chain.mixer, ...patch } } : chain,
    ),
  },
})

export const withDeckTitle = (model: AppModel, deckId: number, title: string): AppModel => ({
  ...model,
  z: {
    ...model.z,
    chains: model.z.chains.map((c) => (c.id === deckId ? { ...c, title } : c)),
  },
})

export const deckColorFor = (model: Pick<AppModel, "z">, deckId: number): { readonly pal: number; readonly hex: string } => {
  const list = decksOf(model)
  const i = list.findIndex((d) => d.id === deckId)
  return deckColour(i < 0 ? 0 : i)
}

// Re-exported for convenience in views that already import deck helpers.
export { deckColour }

export type { ZynthDevice }
