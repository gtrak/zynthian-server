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
  readonly shift?: boolean
  readonly ctrl?: boolean
  readonly alt?: boolean
  readonly meta?: boolean
  /** DOM event.timeStamp in ms (same origin as performance.now/rAF). */
  readonly timeStamp?: number
}

/** Route hash without assuming a complete model in unit tests. */
const hashOf = (model: AppModel): string => {
  const loc = (model as { readonly location?: { readonly hash?: string } }).location
  return loc?.hash ?? ""
}

const seqActive = (model: AppModel): boolean => hashOf(model).startsWith("#/seq")

const rollActive = (model: AppModel): boolean =>
  model.seqView === "roll" && seqActive(model)

const rollHasSelection = (model: AppModel): boolean => {
  const seq = (model as { readonly seq?: { readonly rollSelection?: ReadonlyArray<unknown>; readonly rollTimeRange?: unknown } }).seq
  if (seq === undefined) return false
  return (seq.rollSelection?.length ?? 0) > 0 || (seq.rollTimeRange ?? null) !== null
}

const escapeOverlayMessage = (model: AppModel): AppMessage | undefined => {
  if (model.sheet._tag !== "Closed") return AppMessage.ShortcutCloseSheet()
  if (model.browserOverlay._tag !== "Closed") return AppMessage.ClickedCloseBrowserOverlay()
  if (model.mixerOpen) return AppMessage.ClickedCloseMixer()
  if (model.snapshot._tag !== "Closed") return AppMessage.ClickedCloseSnapshots()
  if (model.healthOpen) return AppMessage.ClickedCloseHealth()
  if (model.setlistOpen) return AppMessage.ClickedCloseSetlist()
  if (model.seqSceneDialog._tag === "Rename") return AppMessage.ClickedSeqSceneRenameCancel()
  if (model.seqSceneDialog._tag === "ConfirmRemove") return AppMessage.ClickedSeqSceneRemoveCancel()
  if (model.sound?.fx?.add?._tag === "Open") return AppMessage.ClickedFxAddCancel()
  return undefined
}

export const keyDownMessage = (model: AppModel, p: KeyDownPayload): AppMessage | undefined => {
  const k = p.key.toLowerCase()
  const mod = p.ctrl === true || p.meta === true
  if (k === "escape") {
    // Escape always leaves an open sheet/dialog, even when a select or input
    // inside it owns focus (native selects otherwise swallow the key).
    const closed = escapeOverlayMessage(model)
    if (closed !== undefined) return closed
    if (p.editable) return undefined
    if (rollActive(model) && rollHasSelection(model)) return AppMessage.ClickedSeqRollClearSelection()
    return undefined
  }
  if (p.editable) return undefined
  // Space saves the active take while recording; otherwise it is the FL
  // Studio transport binding (Ctrl+H stops sound/panic).
  if (p.code === "Space") {
    if (p.repeat) return undefined
    if (model.seq.record.recording) return AppMessage.ClickedSeqRecord()
    return AppMessage.ShortcutToggleSeqPlay()
  }
  if (mod && k === "h") {
    return p.repeat ? undefined : AppMessage.ShortcutPanic()
  }
  if (seqActive(model) && mod && k === "z") {
    return p.shift === true ? AppMessage.ClickedSeqRedo() : AppMessage.ClickedSeqUndo()
  }
  if (seqActive(model) && mod && k === "y") return AppMessage.ClickedSeqRedo()
  if (seqActive(model) && !mod && p.shift !== true && k === "r") {
    return p.repeat ? undefined : AppMessage.ClickedSeqRecord()
  }
  if (rollActive(model)) {
    if (!mod && k === "pageup") return AppMessage.ClickedSeqRollZoom({ delta: 1 })
    if (!mod && k === "pagedown") return AppMessage.ClickedSeqRollZoom({ delta: -1 })
    if (!mod && p.shift === true && k === "i") return AppMessage.ClickedSeqRollInvertSelection()
    if (mod && k === "a") return AppMessage.ClickedSeqRollSelectAll()
    if (mod && k === "d") return AppMessage.ClickedSeqRollClearSelection()
    if (mod && k === "c") return AppMessage.ClickedSeqRollCopy()
    if (mod && k === "x") return AppMessage.ClickedSeqRollCut()
    if (mod && k === "v") return AppMessage.ClickedSeqRollPaste()
    if (mod && k === "b") return AppMessage.ClickedSeqRollDuplicate()
    if ((k === "delete" || k === "backspace") && rollHasSelection(model)) {
      return AppMessage.ClickedSeqRollDelete()
    }
    if (rollHasSelection(model)) {
      if (k === "arrowleft" && !mod) return AppMessage.SeqRollNudge({ dStep: -1, dNote: 0 })
      if (k === "arrowright" && !mod) return AppMessage.SeqRollNudge({ dStep: 1, dNote: 0 })
      if (k === "arrowup") return AppMessage.SeqRollNudge({ dStep: 0, dNote: mod ? 12 : 1 })
      if (k === "arrowdown") return AppMessage.SeqRollNudge({ dStep: 0, dNote: mod ? -12 : -1 })
    }
  }
  if (k === "m" && model.surface === "pads" && !p.repeat) {
    return AppMessage.ShortcutTogglePadMode()
  }
  if (!mod && k === "z") return AppMessage.ShortcutOctaveShift({ delta: -12 })
  if (!mod && k === "x") return AppMessage.ShortcutOctaveShift({ delta: 12 })
  const semitone = KEY_SEMITONES[k]
  if (semitone !== undefined) {
    if (mod) return undefined
    if (p.repeat) return undefined
    if (model.keyboard.heldKeys.includes(k)) return undefined
    return p.timeStamp !== undefined
      ? AppMessage.ShortcutKeyDown({ key: k, semitone, atMs: p.timeStamp })
      : AppMessage.ShortcutKeyDown({ key: k, semitone })
  }
  return undefined
}

export const keyUpMessage = (
  model: AppModel,
  p: { readonly key: string; readonly editable: boolean; readonly timeStamp?: number },
): AppMessage | undefined => {
  if (p.editable) return undefined
  const k = p.key.toLowerCase()
  if (!model.keyboard.heldKeys.includes(k)) return undefined
  return p.timeStamp !== undefined
    ? AppMessage.ShortcutKeyUp({ key: k, atMs: p.timeStamp })
    : AppMessage.ShortcutKeyUp({ key: k })
}
