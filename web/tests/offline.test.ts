// Offline shell: the `online` state in the reducer, the banner wiring and the
// service-worker build output. No browser/service worker is started here — the
// static scan pins what the worker may and may not cache.

import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import type { AppModel } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd } from "../domain/commands.js"
import { update } from "../core/update.js"
import { baseModel, bootstrappedMsg } from "./fixtures.js"

const tags = (cmds: ReadonlyArray<CoreCmd>) => cmds.map((c) => c._tag)
const step = (m: AppModel, msg: AppMessage) => update(m, msg)

const repoPath = (relative: string) => new URL(`../../${relative}`, import.meta.url)

describe("online state", () => {
  test("the model starts online and going offline only flips the flag", () => {
    const model = baseModel()
    expect(model.online).toBe(true)
    const [offline, cmds] = step(model, AppMessage.OnlineChanged({ online: false }))
    expect(offline.online).toBe(false)
    expect(cmds).toEqual([])
    // Repeated events are no-ops.
    expect(step(offline, AppMessage.OnlineChanged({ online: false }))).toEqual([offline, []])
  })

  test("coming back online clears the banner state and refreshes the box", () => {
    const offline: AppModel = { ...baseModel(), online: false }
    const [online, cmds] = step(offline, AppMessage.OnlineChanged({ online: true }))
    expect(online.online).toBe(true)
    expect(tags(cmds)).toEqual(["RefreshAll"])
    // Already online: nothing to do.
    expect(step(online, AppMessage.OnlineChanged({ online: true }))).toEqual([online, []])
  })

  test("a failed state poll marks the model offline and a later successful poll clears it", () => {
    // The PWA shell is served from the cache while the box is unreachable, so
    // `navigator.onLine` can stay true: the poll result is the offline signal.
    const model = baseModel()
    expect(model.online).toBe(true)
    const [offline, failedCmds] = step(model, AppMessage.StatePollFailed({ message: "down" }))
    expect(offline.online).toBe(false)
    expect(offline.status).toEqual({ text: "box unreachable", tone: "err" })
    expect(failedCmds).toEqual([])
    // Repeated failures keep it offline without emitting commands.
    const [stillOffline, againCmds] = step(offline, AppMessage.StatePollFailed({ message: "down" }))
    expect(stillOffline.online).toBe(false)
    expect(againCmds).toEqual([])

    const { state } = bootstrappedMsg()
    if (state === null) throw new Error("fixture state")
    const [online, pollCmds] = step(offline, AppMessage.StatePolled({ state }))
    expect(online.online).toBe(true)
    expect(online.status).toEqual({ text: "connecting…", tone: "neutral" })
    // Clearing the banner needs no refresh command: the box just answered.
    expect(tags(pollCmds)).toEqual([])
  })

  test("successful polls while already online stay online without commands", () => {
    const { state } = bootstrappedMsg()
    if (state === null) throw new Error("fixture state")
    const [first, firstCmds] = step(baseModel(), AppMessage.StatePolled({ state }))
    expect(first.online).toBe(true)
    expect(tags(firstCmds)).toEqual([])
    const [second, secondCmds] = step(first, AppMessage.StatePolled({ state }))
    expect(second.online).toBe(true)
    expect(tags(secondCmds)).toEqual([])
  })
})

describe("offline banner wiring", () => {
  test("app.ts mounts #offline-banner only while offline and subscribes to onlineEvents", () => {
    const app = readFileSync(new URL("../app.ts", import.meta.url), "utf8")
    expect(app).toContain('.id("offline-banner")')
    expect(app).toContain("model.online")
    expect(app).toContain("platform.onlineEvents")
    expect(app).toContain("AppMessage.OnlineChanged")
    const platform = readFileSync(new URL("../services/platform.ts", import.meta.url), "utf8")
    expect(platform).toContain("onlineEvents")
    expect(platform).toContain('["online", "offline"]')
    const css = readFileSync(repoPath("public/style.css"), "utf8")
    expect(css).toContain("#offline-banner")
    expect(css).toContain("env(safe-area-inset-top)")
  })

  test("main.ts registers the worker only in a secure context and stays quiet", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8")
    expect(main).toContain('navigator.serviceWorker.register("/sw.js")')
    expect(main).toContain('protocol === "https:"')
    expect(main).toContain(".catch(() => undefined)")
  })
})

describe("service worker source", () => {
  const source = readFileSync(new URL("../sw.ts", import.meta.url), "utf8")

  test("caches only the app shell assets", () => {
    expect(source).toContain('"/"')
    expect(source).toContain('"/style.css"')
    expect(source).toContain('"/app.js"')
    expect(source).toContain('"/audio-worklet.js"')
    expect(source).toContain('"/manifest.webmanifest"')
    expect(source).toContain('"/icons/icon-192.png"')
    expect(source).toContain('"/icons/icon-512.png"')
    expect(source).toContain("cache.addAll(SHELL_ASSETS)")
    expect(source).toContain("skipWaiting()")
    expect(source).toContain("clients.claim()")
    expect(source).toContain("__WEBUI_BUILD__")
  })

  test("never caches or answers from cache for API, WebSocket, login or itself", () => {
    const networkOnly = /const NETWORK_ONLY[^=]*=\s*\[([^\]]*)\]/.exec(source)
    expect(networkOnly).not.toBeNull()
    const entries = [...(networkOnly?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1])
    expect(entries).toEqual(["/api/", "/ws/", "/login", "/sw.js"])
    // The shell asset list carries no API/WS/login paths.
    const shell = /const SHELL_ASSETS[^=]*=\s*\[([\s\S]*?)\]/.exec(source)
    expect(shell).not.toBeNull()
    const assets = [...(shell?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1])
    for (const asset of assets) {
      expect(asset.startsWith("/api")).toBe(false)
      expect(asset.startsWith("/ws")).toBe(false)
      expect(asset).not.toBe("/login")
    }
    // Non-GET and cross-origin requests fall through without respondWith.
    expect(source).toContain('if (request.method !== "GET") return')
    expect(source).toContain("if (url.origin !== sw.location.origin) return")
    expect(source).toContain("if (isNetworkOnly(url.pathname)) return")
    // Navigation is network-first with the cached shell as fallback.
    expect(source).toContain('request.mode === "navigate" ? networkFirstShell(request) : cacheFirstAsset(request)')
    expect(source).toContain('const cached = await cache.match("/")')
    // Error responses are never written to the cache.
    expect(source).toContain("response.ok && response.type === \"basic\"")
  })

  test("navigation responses are never written to the shell cache", () => {
    // Only `install` fills the cache: re-caching a navigation could store the
    // login page (auth enabled, no session) as the offline shell.
    const navigate = /const networkFirstShell = [\s\S]*?\n\}/.exec(source)
    expect(navigate).not.toBeNull()
    expect(navigate?.[0] ?? "").not.toContain("cache.put")
    expect(source).toContain("cache.addAll(SHELL_ASSETS)")
  })

  test("the build emits public/sw.js with an injected cache version", () => {
    const out = repoPath("public/sw.js")
    if (!existsSync(out)) return
    const built = readFileSync(out, "utf8")
    expect(built.length).toBeGreaterThan(0)
    expect(built).toContain("zynthian-webui-")
    // The define must be replaced by a quoted build hash, never left literal.
    expect(built).not.toContain("__WEBUI_BUILD__")
    const shell = /var SHELL_ASSETS = \[([\s\S]*?)\]/.exec(built)
    expect(shell).not.toBeNull()
    const assets = [...(shell?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1])
    expect(assets).toEqual([
      "/",
      "/style.css",
      "/app.js",
      "/audio-worklet.js",
      "/manifest.webmanifest",
      "/icons/icon-192.png",
      "/icons/icon-512.png",
    ])
    for (const asset of assets) {
      expect(asset.startsWith("/api") || asset.startsWith("/ws")).toBe(false)
    }
    const networkOnly = /var NETWORK_ONLY = \[([^\]]*)\]/.exec(built)
    expect(networkOnly).not.toBeNull()
    expect([...(networkOnly?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([
      "/api/",
      "/ws/",
      "/login",
      "/sw.js",
    ])
  })
})
