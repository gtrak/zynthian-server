// Pure global keyboard shortcut mapping (computer keyboard plays the keyboard
// surface; inputs stay untouched).

import type { AppModel } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"

export const KEY_SEMITONES: Readonly<Record<string, number>> = {
  a: 0,
  w: 1,
  s: 2,
  e: 3,
  d: 4,
  f: 5,
  t: 6,
  g: 7,
  y: 8,
  h: 9,
  u: 10,
  j: 11,
  k: 12,
  o: 13,
  l: 14,
  p: 15,
}

export interface KeyDownPayload {
  readonly key: string
  readonly code: string
  readonly editable: boolean
  readonly repeat: boolean
}

export const keyDownMessage = (model: AppModel, p: KeyDownPayload): AppMessage | undefined => {
  if (p.editable) return undefined
  const k = p.key.toLowerCase()
  if (k === "escape") {
    if (model.sheet._tag !== "Closed") return AppMessage.ShortcutCloseSheet()
    if (model.browserOverlay._tag !== "Closed") return AppMessage.ClickedCloseBrowserOverlay()
    if (model.mixerOpen) return AppMessage.ClickedCloseMixer()
    if (model.snapshot._tag !== "Closed") return AppMessage.ClickedCloseSnapshots()
    if (model.healthOpen) return AppMessage.ClickedCloseHealth()
    if (model.setlistOpen) return AppMessage.ClickedCloseSetlist()
    if (model.seqSceneDialog._tag === "Rename") return AppMessage.ClickedSeqSceneRenameCancel()
    if (model.seqSceneDialog._tag === "ConfirmRemove") return AppMessage.ClickedSeqSceneRemoveCancel()
    return undefined
  }
  if (p.code === "Space") {
    return AppMessage.ShortcutPanic()
  }
  if (k === "m" && model.surface === "pads" && !p.repeat) {
    return AppMessage.ShortcutTogglePadMode()
  }
  if (k === "z") return AppMessage.ShortcutOctaveShift({ delta: -12 })
  if (k === "x") return AppMessage.ShortcutOctaveShift({ delta: 12 })
  const semitone = KEY_SEMITONES[k]
  if (semitone !== undefined) {
    if (p.repeat) return undefined
    if (model.keyboard.heldKeys.includes(k)) return undefined
    return AppMessage.ShortcutKeyDown({ key: k, semitone })
  }
  return undefined
}

export const keyUpMessage = (model: AppModel, p: { readonly key: string; readonly editable: boolean }): AppMessage | undefined => {
  if (p.editable) return undefined
  const k = p.key.toLowerCase()
  if (!model.keyboard.heldKeys.includes(k)) return undefined
  return AppMessage.ShortcutKeyUp({ key: k })
}
