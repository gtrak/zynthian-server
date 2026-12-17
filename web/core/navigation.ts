// Pure hash-route vocabulary for the compact shell. The URL hash is the single
// source of truth: `routeOfHash` parses it into a Route union and every
// navigation prints the hash with `routeHash`, so invalid route/tab pairs cannot
// exist in the Model.

import type { MorePage, MTab, Route, SoundTab, Viewport } from "../domain/model.js"

export const isCompactViewport = (viewport: Viewport): boolean =>
  viewport.width <= 899 || (viewport.width <= 1099 && viewport.height <= 520)

export const routeOfHash = (rawHash: string): Route => {
  const parts = rawHash
    .replace(/^#\/?/, "")
    .split("/")
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p)
      } catch {
        return p
      }
    })
  const head = parts[0] ?? "play"
  if (head === "sound") {
    const sub = parts[1]
    if (sub === "params") return { _tag: "SoundParams" }
    if (sub === "fx") return { _tag: "SoundFx" }
    return { _tag: "SoundPresets" }
  }
  if (head === "seq") return { _tag: "Seq" }
  if (head === "mix") return { _tag: "Mix" }
  if (head === "more") {
    const page = parts[1]
    if (page === "setlist") return { _tag: "MoreSetlist" }
    if (page === "snapshots") return { _tag: "MoreSnapshots" }
    if (page === "screen") return { _tag: "MoreScreen" }
    if (page === "devices") return { _tag: "MoreDevices" }
    if (page === "about") return { _tag: "MoreAbout" }
    if (page === "device" && parts[2] !== undefined && parts[2] !== "") {
      return { _tag: "MoreDevice", name: parts[2] }
    }
    return { _tag: "MoreRoot" }
  }
  return { _tag: "Play" }
}

export const routeHash = (route: Route): string => {
  switch (route._tag) {
    case "Play":
      return "#/play"
    case "SoundPresets":
      return "#/sound/presets"
    case "SoundParams":
      return "#/sound/params"
    case "SoundFx":
      return "#/sound/fx"
    case "Seq":
      return "#/seq"
    case "Mix":
      return "#/mix"
    case "MoreRoot":
      return "#/more"
    case "MoreSetlist":
      return "#/more/setlist"
    case "MoreSnapshots":
      return "#/more/snapshots"
    case "MoreScreen":
      return "#/more/screen"
    case "MoreDevices":
      return "#/more/devices"
    case "MoreDevice":
      return `#/more/device/${encodeURIComponent(route.name)}`
    case "MoreAbout":
      return "#/more/about"
  }
}

export const routeTab = (route: Route): MTab => {
  switch (route._tag) {
    case "Play":
      return "play"
    case "SoundPresets":
    case "SoundParams":
    case "SoundFx":
      return "sound"
    case "Seq":
      return "seq"
    case "Mix":
      return "mix"
    case "MoreRoot":
    case "MoreSetlist":
    case "MoreSnapshots":
    case "MoreScreen":
    case "MoreDevices":
    case "MoreDevice":
    case "MoreAbout":
      return "more"
  }
}

export const soundRoute = (tab: SoundTab): Route =>
  tab === "params"
    ? { _tag: "SoundParams" }
    : tab === "fx"
      ? { _tag: "SoundFx" }
      : { _tag: "SoundPresets" }

export const soundTabOfRoute = (route: Route): SoundTab | null => {
  switch (route._tag) {
    case "SoundPresets":
      return "presets"
    case "SoundParams":
      return "params"
    case "SoundFx":
      return "fx"
    default:
      return null
  }
}

export const navTabRoute = (tab: MTab, soundTab: SoundTab): Route => {
  switch (tab) {
    case "play":
      return { _tag: "Play" }
    case "sound":
      return soundRoute(soundTab)
    case "seq":
      return { _tag: "Seq" }
    case "mix":
      return { _tag: "Mix" }
    case "more":
      return { _tag: "MoreRoot" }
  }
}

export const morePageRoute = (page: MorePage): Route => {
  switch (page) {
    case "setlist":
      return { _tag: "MoreSetlist" }
    case "snapshots":
      return { _tag: "MoreSnapshots" }
    case "screen":
      return { _tag: "MoreScreen" }
    case "devices":
      return { _tag: "MoreDevices" }
    case "about":
      return { _tag: "MoreAbout" }
  }
}

/** Parent page for the More back button / browser back semantics. */
export const parentRoute = (route: Route): Route => {
  switch (route._tag) {
    case "MoreDevice":
    case "MoreSetlist":
    case "MoreSnapshots":
    case "MoreScreen":
    case "MoreDevices":
    case "MoreAbout":
      return route._tag === "MoreDevice" ? { _tag: "MoreDevices" } : { _tag: "MoreRoot" }
    default:
      return route
  }
}

export const moreTitle = (route: Route): string => {
  switch (route._tag) {
    case "MoreSetlist":
      return "Setlist"
    case "MoreSnapshots":
      return "Snapshots & ZS3"
    case "MoreScreen":
      return "Screen"
    case "MoreDevices":
      return "Devices & routing"
    case "MoreAbout":
      return "About & status"
    case "MoreDevice":
      // The device page is titled with the device it configures.
      return route.name
    default:
      return "More"
  }
}

export const moreIsRoot = (route: Route): boolean => route._tag === "MoreRoot"
