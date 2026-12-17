// Service worker: caches the app shell so a dropped connection can still start
// the UI, while API, WebSocket, auth and the worker itself always go straight
// to the network. `ops/build-web.sh` bundles this file to `public/sw.js` and
// injects the build hash through `__WEBUI_BUILD__`, so every deploy gets a
// fresh cache name and the activate step drops the previous shell.

export {}

declare const __WEBUI_BUILD__: string
declare function skipWaiting(): Promise<void>

const CACHE_PREFIX = "zynthian-webui-"
const CACHE_NAME = `${CACHE_PREFIX}${__WEBUI_BUILD__}`

/** Static app-shell assets cached on install (all same-origin, no API data). */
const SHELL_ASSETS: ReadonlyArray<string> = [
  "/",
  "/style.css",
  "/app.js",
  "/audio-worklet.js",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
]

/** Paths that are network-only and never cached or answered from the cache. */
const NETWORK_ONLY: ReadonlyArray<string> = ["/api/", "/ws/", "/login", "/sw.js"]

interface SwExtendableEvent {
  waitUntil(promise: Promise<unknown>): void
}

interface SwFetchEvent extends SwExtendableEvent {
  readonly request: Request
  respondWith(response: Promise<Response>): void
}

/** The subset of `ServiceWorkerGlobalScope` this worker uses (not in lib.dom). */
interface SwScope {
  readonly location: { readonly origin: string }
  readonly caches: CacheStorage
  readonly clients: { claim(): Promise<void> }
  addEventListener(type: "install" | "activate", listener: (event: SwExtendableEvent) => void): void
  addEventListener(type: "fetch", listener: (event: SwFetchEvent) => void): void
}

const sw = self as unknown as SwScope

const isNetworkOnly = (path: string): boolean =>
  NETWORK_ONLY.some((entry) => {
    if (entry.endsWith("/")) {
      return path === entry.slice(0, -1) || path.startsWith(entry)
    }
    return path === entry || path.startsWith(`${entry}/`)
  })

const offlineResponse = (): Response =>
  new Response("offline — the app shell is not cached yet", {
    status: 503,
    statusText: "Service Unavailable",
    headers: { "content-type": "text/plain; charset=utf-8" },
  })

/**
 * Navigation: fresh page when the box answers, cached `/` shell when it does
 * not.  The shell copy is written by `install` only — re-caching a navigation
 * response here could store the login page (auth enabled, no session) as the
 * offline shell.
 */
const networkFirstShell = async (request: Request): Promise<Response> => {
  try {
    return await fetch(request)
  } catch {
    const cache = await sw.caches.open(CACHE_NAME)
    const cached = await cache.match("/")
    return cached ?? offlineResponse()
  }
}

/** Static assets: answer from the cache and refresh it in the background. */
const cacheFirstAsset = async (request: Request): Promise<Response> => {
  const cache = await sw.caches.open(CACHE_NAME)
  const cached = await cache.match(request)
  const refresh = fetch(request).then(async (response) => {
    // Error responses are never cached.
    if (response.ok && response.type === "basic") {
      await cache.put(request, response.clone())
    }
    return response
  })
  if (cached !== undefined) {
    // Cache-through: a failed refresh (offline) keeps the cached copy quietly.
    refresh.catch(() => undefined)
    return cached
  }
  try {
    return await refresh
  } catch {
    return offlineResponse()
  }
}

sw.addEventListener("install", (event) => {
  // Registration only happens behind an authenticated load, so an install that
  // cannot fetch the shell (auth enabled, no session) simply fails harmlessly
  // and the browser retries on the next load.
  event.waitUntil(
    (async () => {
      const cache = await sw.caches.open(CACHE_NAME)
      await cache.addAll(SHELL_ASSETS)
      await skipWaiting()
    })(),
  )
})

sw.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await sw.caches.keys()
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => sw.caches.delete(key)),
      )
      await sw.clients.claim()
    })(),
  )
})

sw.addEventListener("fetch", (event) => {
  const request = event.request
  if (request.method !== "GET") return
  const url = new URL(request.url)
  if (url.origin !== sw.location.origin) return
  if (isNetworkOnly(url.pathname)) return
  event.respondWith(
    request.mode === "navigate" ? networkFirstShell(request) : cacheFirstAsset(request),
  )
})
