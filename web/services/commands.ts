// Effect UI Command.Service bridge between the pure CoreCmd intents and the
// Effect interpreters. Message commands run concurrently, sequence edits are
// queued in order, high-frequency param/mixer writes use switch-by-group
// (interrupting the debounce sleep), and fire-and-forget intents are silent.

import { Effect, Schema } from "effect"
import { Command } from "effect/ui"
import { CoreCmd, coreCmdMode, switchGroupOf } from "../domain/commands.js"
import { AppMessage } from "../domain/messages.js"
import { Api } from "./api.js"
import { Platform } from "./platform.js"
import { Midi } from "./midi.js"
import { MonitorService } from "./monitor.js"
import {
  type CoreServices,
  type Services,
  coreServices,
  executeCoreCmd,
  executeCoreCmdSilent,
  executeCoreCmdSwitch,
} from "./execute.js"

export const provideServices = <A>(
  s: Services,
  effect: Effect.Effect<A, never, CoreServices>,
): Effect.Effect<A> =>
  effect.pipe(
    Effect.provideService(Api, s.api),
    Effect.provideService(Platform, s.platform),
    Effect.provideService(Midi, s.midi),
    Effect.provideService(MonitorService, s.monitor),
  )

export class CoreCommand extends Command.Service<CoreCommand>()("zynthian/CoreCommand", {
  args: { cmd: CoreCmd },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const s = yield* coreServices
      return ({ cmd }: { readonly cmd: CoreCmd }) => provideServices(s, executeCoreCmd(cmd))
    }),
  )
}

export class CoreQueuedCommand extends Command.Service<CoreQueuedCommand>()("zynthian/CoreQueuedCommand", {
  args: { cmd: CoreCmd },
  success: AppMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const s = yield* coreServices
      return ({ cmd }: { readonly cmd: CoreCmd }) => provideServices(s, executeCoreCmd(cmd))
    }),
  )
}

export class CoreSilentCommand extends Command.Service<CoreSilentCommand>()("zynthian/CoreSilentCommand", {
  args: { cmd: CoreCmd },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const s = yield* coreServices
      return ({ cmd }: { readonly cmd: CoreCmd }) => provideServices(s, executeCoreCmdSilent(cmd))
    }),
  )
}

export class CoreSwitchCommand extends Command.Service<CoreSwitchCommand>()("zynthian/CoreSwitchCommand", {
  args: { group: Schema.String, cmd: CoreCmd },
  mode: "switch",
  group: ["group"],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const s = yield* coreServices
      return ({ cmd }: { readonly group: string; readonly cmd: CoreCmd }) =>
        provideServices(s, executeCoreCmdSwitch(cmd))
    }),
  )
}

export const commandFor = (cmd: CoreCmd) => {
  switch (coreCmdMode(cmd)) {
    case "queue":
      return CoreQueuedCommand.make({ cmd })
    case "silent":
      return CoreSilentCommand.make({ cmd })
    case "switch":
      return CoreSwitchCommand.make({ group: switchGroupOf(cmd) ?? cmd._tag, cmd })
    case "message":
      return CoreCommand.make({ cmd })
  }
}

export const CoreLayers = [
  CoreCommand.layer,
  CoreQueuedCommand.layer,
  CoreSilentCommand.layer,
  CoreSwitchCommand.layer,
] as const
