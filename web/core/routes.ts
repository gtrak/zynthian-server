// Pure helpers for device routing zones/drafts and the flat `/api/routes` list.

import type { AppModel, Deck, RouteDraft, RouteRule, RouteZone, RouteZoneDraft } from "../domain/model.js"

export const MAX_ROUTE_ZONES = 8

export const rulesForDev = (
  rules: ReadonlyArray<RouteRule>,
  dev: number,
): ReadonlyArray<RouteRule> => rules.filter((r) => r.dev === dev)

export const draftZonesFromRules = (
  rules: ReadonlyArray<RouteRule>,
): ReadonlyArray<RouteZoneDraft> =>
  rules.slice(0, MAX_ROUTE_ZONES).map((r) => ({
    lo: String(r.lo),
    hi: String(r.hi),
    chan: r.chan,
  }))

const firstDeckChan = (decks: ReadonlyArray<Deck>): number =>
  decks.find((d) => d.midiChan !== null)?.midiChan ?? 0

export const defaultRouteDraft = (
  dev: number,
  rules: ReadonlyArray<RouteRule>,
  decks: ReadonlyArray<Deck>,
): RouteDraft => {
  const existing = rulesForDev(rules, dev)
  if (existing.length > 0) {
    return { dev, zones: [...draftZonesFromRules(existing)] }
  }
  return { dev, zones: [{ lo: "0", hi: "127", chan: firstDeckChan(decks) }] }
}

/** Existing draft if present, otherwise one derived from the loaded rules. */
export const routeDraftOf = (
  model: Pick<AppModel, "routes" | "routeDrafts">,
  dev: number,
): RouteDraft | null => {
  const existing = model.routeDrafts.find((d) => d.dev === dev)
  if (existing !== undefined) return existing
  const rules = model.routes._tag === "Ready" ? rulesForDev(model.routes.rules, dev) : []
  if (rules.length === 0) return null
  return { dev, zones: [...draftZonesFromRules(rules)] }
}

/** Build one draft per capture that has persisted rules (flat array grouped by dev). */
export const draftsFromRules = (rules: ReadonlyArray<RouteRule>): ReadonlyArray<RouteDraft> => {
  const byDev = new Map<number, RouteRule[]>()
  for (const rule of rules) {
    const list = byDev.get(rule.dev)
    if (list === undefined) byDev.set(rule.dev, [rule])
    else list.push(rule)
  }
  return [...byDev.entries()].map(([dev, list]) => ({ dev, zones: [...draftZonesFromRules(list)] }))
}

const parseBound = (raw: string): number | null => {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= 0 && n <= 127 ? n : null
}

export type RouteDraftValidation =
  | { readonly ok: true; readonly zones: ReadonlyArray<RouteZone> }
  | { readonly ok: false; readonly error: string }

/** Validate editable zone drafts before sending `{dev, zones}`. Overlapping ranges are allowed. */
export const validateRouteDraft = (draft: RouteDraft | null): RouteDraftValidation => {
  if (draft === null) return { ok: false, error: "No zones configured" }
  if (draft.zones.length === 0) return { ok: false, error: "Add at least one zone" }
  if (draft.zones.length > MAX_ROUTE_ZONES) {
    return { ok: false, error: `At most ${MAX_ROUTE_ZONES} zones per controller` }
  }
  const zones: RouteZone[] = []
  for (let i = 0; i < draft.zones.length; i++) {
    const zone = draft.zones[i]
    if (zone === undefined) continue
    const label = `Zone ${i + 1}`
    const lo = parseBound(zone.lo)
    const hi = parseBound(zone.hi)
    if (lo === null || hi === null) {
      return { ok: false, error: `${label}: notes must be whole numbers 0–127` }
    }
    if (lo > hi) return { ok: false, error: `${label}: low note must be ≤ high note` }
    if (!Number.isInteger(zone.chan) || zone.chan < 0 || zone.chan > 15) {
      return { ok: false, error: `${label}: pick a target deck` }
    }
    if (zones.some((z) => z.lo === lo && z.hi === hi && z.chan === zone.chan)) {
      return { ok: false, error: `${label}: duplicate range and deck` }
    }
    zones.push({ lo, hi, chan: zone.chan })
  }
  return { ok: true, zones }
}
