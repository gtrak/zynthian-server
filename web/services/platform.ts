// Browser platform boundary: history, fullscreen, audio output enumeration,
// media-device hotplug, and localStorage preference writes. All side effects
// live here; the core reducer never touches `window` or `document`.

import { Context, Effect, Layer, Queue, Schema, Stream } from "effect"
import type { PrefKey, SheetKind } from "../domain/model.js"
import { decodeHistoryState } from "../core/prefs.js"

export class PlatformError extends Schema.TaggedError<PlatformError>()("PlatformError", {
  message: Schema.String,
}) {}

export interface HistoryWrite {
  readonly hash: string
  readonly sameUrl: boolean
  readonly historySheet: SheetKind | null
  readonly from: string | null
}

const eventStream = <A>(
  getTarget: () => EventTarget | null,
  names: ReadonlyArray<string>,
  map: () => A,
): Stream.Stream<A> =>
  Stream.callback<A>(
    Effect.fnUntraced(function*(queue) {
      const target = yield* Effect.sync(getTarget)
      if (target === null) return
      const listener = (): void => {
        Queue.offerUnsafe(queue, map())
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          for (const name of names) target.addEventListener(name, listener)
        }),
        () =>
          Effect.sync(() => {
            for (const name of names) target.removeEventListener(name, listener)
          }),
      )
    }),
  )

const readLocation = (): { hash: string; historySheet: SheetKind | null; from: string | null } => {
  const h = decodeHistoryState(window.history.state)
  return {
    hash: window.location.hash || "#/play",
    historySheet: h.historySheet,
    from: h.from,
  }
}

const isFullscreen = (): boolean => {
  const d = document as Document & { webkitFullscreenElement?: Element | null }
  return (d.fullscreenElement ?? d.webkitFullscreenElement ?? null) !== null
}

export class Platform extends Context.Service<
  Platform,
  {
    readonly historyEvents: Stream.Stream<{ hash: string; historySheet: SheetKind | null; from: string | null }>
    readonly onlineEvents: Stream.Stream<boolean>
    readonly fullscreenEvents: Stream.Stream<boolean>
    readonly mediaDeviceEvents: Stream.Stream<void>
    readonly pushHistory: (write: HistoryWrite) => Effect.Effect<void>
    readonly replaceHistory: (write: HistoryWrite) => Effect.Effect<void>
    readonly back: Effect.Effect<void>
    readonly toggleFullscreen: Effect.Effect<boolean, PlatformError>
    readonly listAudioOutputs: Effect.Effect<
      import("../domain/model.js").AudioOutputsState
    >
    readonly persist: (key: PrefKey, value: string) => Effect.Effect<void>
    /** Text + name of the file picked in an `<input type="file">` (null: none). */
    readonly readFileInput: (
      elementId: string,
    ) => Effect.Effect<{ readonly name: string; readonly text: string } | null, PlatformError>
  }
>()("zynthian/Platform") {
  static readonly layer = Layer.sync(Platform, () => {
    const historyEvents = eventStream(
      () => (typeof window === "undefined" ? null : window),
      ["popstate", "hashchange"],
      readLocation,
    )
    const onlineEvents = eventStream(
      () => (typeof window === "undefined" ? null : window),
      ["online", "offline"],
      () => (typeof navigator === "undefined" ? true : navigator.onLine),
    )
    const fullscreenEvents = eventStream(
      () => (typeof document === "undefined" ? null : document),
      ["fullscreenchange", "webkitfullscreenchange"],
      isFullscreen,
    )
    const mediaDeviceEvents = eventStream<void>(
      () => (typeof navigator === "undefined" ? null : navigator.mediaDevices ?? null),
      ["devicechange"],
      () => undefined,
    )

    const write = (mode: "push" | "replace", args: HistoryWrite): Effect.Effect<void> =>
      Effect.sync(() => {
        const state: Record<string, unknown> = { app: true }
        if (args.historySheet !== null) state.msheet = args.historySheet
        if (args.from !== null) state.from = args.from
        const url = args.sameUrl ? window.location.href : args.hash
        if (mode === "push") window.history.pushState(state, "", url)
        else window.history.replaceState(state, "", url)
      })

    const toggleFullscreen: Effect.Effect<boolean, PlatformError> = Effect.gen(function*() {
      const doc = document as Document & {
        webkitFullscreenElement?: Element | null
        webkitExitFullscreen?: () => Promise<void> | void
        webkitFullscreenEnabled?: boolean
      }
      const el = document.documentElement as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void> | void
      }
      const active = isFullscreen()
      if (active) {
        if (doc.exitFullscreen) {
          yield* Effect.tryPromise({
            try: () => doc.exitFullscreen(),
            catch: (cause) =>
              new PlatformError({ message: cause instanceof Error ? cause.message : "fullscreen exit failed" }),
          })
        } else if (doc.webkitExitFullscreen) {
          yield* Effect.try({
            try: () => {
              void doc.webkitExitFullscreen?.()
            },
            catch: (cause) =>
              new PlatformError({ message: cause instanceof Error ? cause.message : "fullscreen exit failed" }),
          })
        }
      } else if (el.requestFullscreen) {
        yield* Effect.tryPromise({
          try: () => el.requestFullscreen(),
          catch: (cause) =>
            new PlatformError({ message: cause instanceof Error ? cause.message : "fullscreen unavailable" }),
        })
      } else if (el.webkitRequestFullscreen) {
        yield* Effect.try({
          try: () => {
            void el.webkitRequestFullscreen?.()
          },
          catch: (cause) =>
            new PlatformError({ message: cause instanceof Error ? cause.message : "fullscreen unavailable" }),
        })
      } else {
        return yield* new PlatformError({ message: "fullscreen is not supported by this browser" })
      }
      return isFullscreen()
    })

    const listAudioOutputs = Effect.gen(function*() {
      const supported =
        typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype
      if (!supported) return { _tag: "Unsupported" as const }
      const devices = yield* Effect.tryPromise({
        try: () => navigator.mediaDevices.enumerateDevices(),
        catch: () => new PlatformError({ message: "audio outputs unavailable" }),
      }).pipe(Effect.catch(() => Effect.succeed([] as MediaDeviceInfo[])))
      const outs = devices.filter((d) => d.kind === "audiooutput")
      return {
        _tag: "Ready" as const,
        devices: outs.map((d, i) => ({ deviceId: d.deviceId, label: d.label || `output ${i + 1}` })),
      }
    })

    const readFileInput = (
      elementId: string,
    ): Effect.Effect<{ readonly name: string; readonly text: string } | null, PlatformError> =>
      Effect.tryPromise({
        try: async () => {
          const input = document.getElementById(elementId)
          if (!(input instanceof HTMLInputElement)) return null
          const file = input.files?.[0]
          if (file === undefined) return null
          const text = await file.text()
          return { name: file.name, text }
        },
        catch: (cause) =>
          new PlatformError({
            message: cause instanceof Error ? cause.message : "could not read the chosen file",
          }),
      })

    return Platform.of({
      historyEvents,
      onlineEvents,
      fullscreenEvents,
      mediaDeviceEvents,
      pushHistory: (w) => write("push", w),
      replaceHistory: (w) => write("replace", w),
      back: Effect.sync(() => window.history.back()),
      toggleFullscreen,
      listAudioOutputs,
      persist: (key, value) =>
        Effect.sync(() => {
          try {
            window.localStorage.setItem(key, value)
          } catch {
            /* storage unavailable (private mode/quota) */
          }
        }),
      readFileInput,
    })
  })
}

