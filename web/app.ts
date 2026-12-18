// Root Effect UI component. All state transitions are pure (`core/update`);
// this file only wires the Elm loop to Effect UI, Commands, Subscriptions and
// pure view builders.

import { Duration, Effect, Layer, Stream } from "effect"
import { Component, Subscription } from "effect/ui"
import { Html, HtmlHead, HtmlSubscription } from "effect/ui/html"
import { AppModel, InitialProps } from "./domain/model.js"
import { AppMessage } from "./domain/messages.js"
import type { CoreCmd } from "./domain/commands.js"
import { initialUpdate, update as coreUpdate } from "./core/update.js"
import { keyDownMessage, keyUpMessage } from "./core/shortcuts.js"
import { mtabOfModel, vncVisible } from "./core/selectors.js"
import { Api } from "./services/api.js"
import { Platform } from "./services/platform.js"
import { Midi } from "./services/midi.js"
import { Events } from "./services/events.js"
import { MonitorEnvironment, MonitorService } from "./services/monitor.js"
import {
  CoreCommand,
  CoreQueuedCommand,
  CoreSilentCommand,
  CoreSwitchCommand,
  commandFor,
} from "./services/commands.js"
import { mobileHeaderNode, mobileNavNode, topbarNode, mainNode } from "./view/chrome.js"
import { seqNode } from "./view/seq.js"
import { soundNode } from "./view/sound.js"
import { mobileMixBody } from "./view/mixer.js"
import { moreNode } from "./view/more.js"
import { sheetNode } from "./view/sheets.js"
import { browserOverlayNode, healthOverlayNode, setlistOverlayNode, snapshotOverlayNode } from "./view/overlays.js"
import { mixerOverlayNode } from "./view/mixer.js"

// Shown at the very top of the shell while the browser reports no network:
// the cached app shell stays usable and the banner clears itself (with a state
// refresh) when the box is reachable again.
const offlineBannerNode = (h: Html.H<AppMessage>, model: AppModel) =>
  model.online
    ? null
    : h
        .div()
        .id("offline-banner")
        .class("offline-banner")
        .attrs({ role: "status", "aria-live": "polite" })
        .children("offline — showing cached app; will reconnect when the box is reachable")

const nowMs = (): number => (typeof performance !== "undefined" ? performance.now() : 0)

/** Event.timeStamp is normally the same performance-clock origin as
 * performance.now()/rAF; fall back to receipt time if a browser reports a
 * different epoch (older Safari) so a stray timestamp cannot fling a note. */
const eventAtMs = (timeStamp: number | undefined): number => {
  const now = nowMs()
  return typeof timeStamp === "number" && Number.isFinite(timeStamp) && Math.abs(timeStamp - now) < 1000
    ? timeStamp
    : now
}

const serverEventsStream = Stream.unwrap(
  Effect.gen(function*() {
    const events = yield* Events
    return events.events.pipe(
      Stream.map((event): AppMessage => {
        switch (event._tag) {
          case "State":
            return AppMessage.StatePolled({ state: event.state })
          case "Lp":
            return AppMessage.LpPolled({ lp: event.lp })
          case "Mpk":
            return AppMessage.MpkPolled({ mpk: event.mpk })
          case "Seq":
            return event.state === null
              ? AppMessage.SeqPollFailed({
                  message: event.error ?? "sequencer unavailable",
                  phrase: event.phrase,
                })
              : AppMessage.SeqStatePolled({ state: event.state })
          case "Playhead":
            return AppMessage.SeqPlayheadPolled({
              phrase: event.phrase,
              playhead: event.playhead,
              atMs: nowMs(),
              rttMs: 0,
            })
          case "Record":
            return AppMessage.SeqRecordPushed({ status: event.status })
          case "Arrangement":
            return AppMessage.SeqArrangementPolled({ view: event.view })
          case "Scenes":
            return AppMessage.SeqScenesPushed()
          case "Reconnected":
            return AppMessage.EventsReconnected()
          case "Disconnected":
            return AppMessage.StatePollFailed({ message: "connection lost" })
        }
      }),
    )
  }),
)

const midiStream = Stream.unwrap(
  Effect.gen(function*() {
    const midi = yield* Midi
    const connected = yield* midi.connected
    return Stream.concat(
      Stream.make(AppMessage.MidiConnectionChanged({ connected })),
      midi.events.pipe(
        Stream.map((event) =>
          event._tag === "Connection"
            ? AppMessage.MidiConnectionChanged({ connected: event.connected })
            : AppMessage.MidiTapReceived({ dev: event.dev, bytes: [...event.bytes] }),
        ),
      ),
    )
  }),
)

// The monitor starts Off and only transitions through service-published states;
// subscribe to those transitions directly so an initial Off message can never
// race a user's start request.
const monitorStream = Stream.unwrap(
  Effect.gen(function*() {
    const monitor = yield* MonitorService
    return monitor.changes.pipe(Stream.map((state) => AppMessage.MonitorStateChanged({ state })))
  }),
)

const historyStream = Stream.unwrap(
  Effect.gen(function*() {
    const platform = yield* Platform
    return platform.historyEvents.pipe(
      Stream.map((snapshot) => AppMessage.PlatformHistoryChanged({ snapshot })),
    )
  }),
)

const fullscreenStream = Stream.unwrap(
  Effect.gen(function*() {
    const platform = yield* Platform
    return platform.fullscreenEvents.pipe(
      Stream.map((active) => AppMessage.FullscreenChanged({ active })),
    )
  }),
)

const onlineStream = Stream.unwrap(
  Effect.gen(function*() {
    const platform = yield* Platform
    return platform.onlineEvents.pipe(Stream.map((online) => AppMessage.OnlineChanged({ online })))
  }),
)

const mediaDeviceStream = Stream.unwrap(
  Effect.gen(function*() {
    const platform = yield* Platform
    return platform.mediaDeviceEvents.pipe(Stream.map(() => AppMessage.AudioDevicesChanged()))
  }),
)

export const AppNoDeps = Html.component({
  name: "ZynthianApp",
  props: InitialProps,
  model: AppModel,
  message: AppMessage,
}).make({
  init: ($) => {
    const start = initialUpdate($.props)
    const commands = start.commands.map((cmd: CoreCmd) => commandFor(cmd))
    return $.set(start.model).run(...commands)
  },
  update: ($, message) => {
    const [next, cmds] = coreUpdate($.model, message)
    const commands = cmds.map((cmd) => commandFor(cmd))
    return $.set(next).run(...commands)
  },
  head: ({ model }) => [
    HtmlHead.lang("en"),
    HtmlHead.bodyData("data-surface", model.surface),
    HtmlHead.bodyData("data-mtab", mtabOfModel(model)),
    HtmlHead.bodyData("data-vnc", vncVisible(model) ? "1" : "0"),
  ],
  subscriptions: ({ model }) => {
    const subs = [
      Subscription.make("server-events", serverEventsStream),
      Subscription.make("watch-seq", model.seqScene, (scene) =>
        Stream.fromEffect(
          Effect.gen(function*() {
            const events = yield* Events
            yield* events.watch(scene)
            return AppMessage.SeqWatchSynced({ phrase: scene })
          }),
        ),
      ),
      Subscription.make("midi", midiStream),
      Subscription.make("monitor", monitorStream),
      Subscription.make("platform-history", historyStream),
      Subscription.make("platform-online", onlineStream),
      Subscription.make("platform-fullscreen", fullscreenStream),
      Subscription.make("platform-media-devices", mediaDeviceStream),
      HtmlSubscription.onWindow("resize", ({ width, height }) =>
        AppMessage.WindowResized({ width, height }),
      ),
      HtmlSubscription.onWindow("blur", () => AppMessage.WindowBlurred()),
      HtmlSubscription.onDocument(
        "keydown",
        (payload) =>
          keyDownMessage(model, {
            key: payload.key,
            code: payload.code,
            editable: payload.editable,
            repeat: payload.repeat,
            shift: payload.shift,
            ctrl: payload.ctrl,
            alt: payload.alt,
            meta: payload.meta,
            timeStamp: eventAtMs(payload.timeStamp),
          }),
        { preventDefault: true },
      ),
      HtmlSubscription.onDocument("keyup", (payload) =>
        keyUpMessage(model, {
          key: payload.key,
          editable: payload.editable,
          timeStamp: eventAtMs(payload.timeStamp),
        }),
      ),
    ]
    if (model.seqClearArmed) {
      subs.push(
        Subscription.make(
          "seq-clear-timer",
          Stream.fromEffect(Effect.sleep(Duration.millis(2600)).pipe(Effect.as(AppMessage.SeqClearTimerElapsed()))),
        ),
      )
    }
    // A roll drag can end outside any cell (or be cancelled by the browser);
    // document-level release events end the gesture so paint/erase mode resets.
    if (model.seq.rollDrag !== null) {
      subs.push(
        HtmlSubscription.onDocument("pointerup", ({ pointerId }) =>
          AppMessage.SeqRollDragEnd({ pointerId }),
        ),
        HtmlSubscription.onDocument("pointercancel", ({ pointerId }) =>
          AppMessage.SeqRollDragCancel({ pointerId }),
        ),
      )
    }
    return subs
  },
  view: (h, model) =>
    h.div
      .class("app-shell")
      .style({
        display: "flex",
        flexDirection: "column",
        height: "100%",
        width: "100%",
        minHeight: "0",
      })
      .children(
        offlineBannerNode(h, model),
        mobileHeaderNode(h, model),
        mobileNavNode(h, model),
        topbarNode(h, model),
        mainNode(h, model),
        seqNode(h, model),
        soundNode(h, model),
        mobileMixBody(h, model),
        moreNode(h, model),
        sheetNode(h, model),
        h.button
          .id("m-vnc-close")
          .class("btn m-vnc-close")
          .attrs({ type: "button", "aria-label": "Close screen" })
          .on("click", () => AppMessage.ClickedVncClose())
          .children("← back"),
        mixerOverlayNode(h, model),
        browserOverlayNode(h, model),
        snapshotOverlayNode(h, model),
        setlistOverlayNode(h, model),
        healthOverlayNode(h, model),
      ),
})

const BaseServices = Layer.mergeAll(
  Api.layer,
  Platform.layer,
  Midi.layer,
  Events.layer,
  MonitorService.layer.pipe(Layer.provide(MonitorEnvironment.live)),
)

const AppServices = Layer.mergeAll(
  CoreCommand.layer,
  CoreQueuedCommand.layer,
  CoreSilentCommand.layer,
  CoreSwitchCommand.layer,
).pipe(Layer.provideMerge(BaseServices))

export const App = AppNoDeps.pipe(Component.provide(AppServices))

