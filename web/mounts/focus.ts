// Focus mounts: inline rename inputs and modal dialogs/sheets.
//
// FocusInputMount: browsers ignore dynamically inserted `autofocus`, so focus
// and select the field once its dialog commits.
//
// ModalFocusMount: `role="dialog" aria-modal="true"` needs real focus
// behavior. It remembers the opener, moves focus inside, traps Tab/Shift+Tab,
// pulls stray focus back, marks background siblings inert/aria-hidden, and
// restores focus to the opener when the dialog closes (unmounts).

import { Effect } from "effect"
import { Component, Mount } from "effect/ui"

export const FocusInputMount = Mount.make(
  "FocusInput",
  {},
  (input: HTMLInputElement) =>
    Effect.sync(() => {
      input.focus()
      input.select()
    }).pipe(Effect.as(Component.noop)),
)

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

const focusableIn = (root: HTMLElement): ReadonlyArray<HTMLElement> =>
  Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      el.tabIndex >= 0 &&
      el.getAttribute("aria-hidden") !== "true" &&
      el.getClientRects().length > 0,
  )

interface SiblingGuard {
  readonly element: HTMLElement
  readonly addedInert: boolean
  readonly addedAriaHidden: boolean
}

const guardBackground = (node: HTMLElement): ReadonlyArray<SiblingGuard> => {
  const parent = node.parentElement
  if (parent === null) return []
  const guards: SiblingGuard[] = []
  for (const child of Array.from(parent.children)) {
    if (!(child instanceof HTMLElement) || child === node) continue
    const addedInert = !child.hasAttribute("inert")
    const addedAriaHidden = !child.hasAttribute("aria-hidden")
    if (addedInert) child.setAttribute("inert", "")
    if (addedAriaHidden) child.setAttribute("aria-hidden", "true")
    guards.push({ element: child, addedInert, addedAriaHidden })
  }
  return guards
}

const activateModalFocus = (node: HTMLElement, previous: HTMLElement | null): (() => void) => {
  const guards = guardBackground(node)
  const focusInside = (): void => {
    const first = focusableIn(node)[0]
    ;(first ?? node).focus()
  }
  // An inner FocusInputMount may already have focused a rename field; never
  // steal focus from inside the dialog.
  const active = document.activeElement
  if (active === null || active === node || !node.contains(active)) focusInside()
  let pulling = false
  const pullFocus = (): void => {
    if (pulling) return
    pulling = true
    try {
      focusInside()
    } finally {
      pulling = false
    }
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Tab") return
    const items = focusableIn(node)
    if (items.length === 0) {
      event.preventDefault()
      node.focus()
      return
    }
    const first = items[0]!
    const last = items[items.length - 1]!
    const current = document.activeElement
    if (current === null || current === node || !node.contains(current)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
      return
    }
    if (event.shiftKey && current === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && current === last) {
      event.preventDefault()
      first.focus()
    }
  }
  const onFocusIn = (event: FocusEvent): void => {
    const target = event.target
    if (target instanceof Node && node.contains(target)) return
    pullFocus()
  }
  document.addEventListener("keydown", onKeyDown, true)
  document.addEventListener("focusin", onFocusIn, true)
  return () => {
    document.removeEventListener("keydown", onKeyDown, true)
    document.removeEventListener("focusin", onFocusIn, true)
    for (const guard of guards) {
      if (guard.addedInert) guard.element.removeAttribute("inert")
      if (guard.addedAriaHidden) guard.element.removeAttribute("aria-hidden")
    }
    if (previous !== null && previous.isConnected) {
      try {
        previous.focus()
      } catch {
        /* opener may be hidden or gone */
      }
    }
  }
}

export const ModalFocusMount = Mount.make(
  "ModalFocus",
  // Capture the opener before child mounts (rename inputs) move focus inside
  // the dialog; activate once the committed DOM and child mounts have run.
  { beforeCommit: true },
  (node: HTMLElement) =>
    Effect.scoped(
      Effect.acquireRelease(
        Effect.gen(function*() {
          const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
          yield* Effect.yieldNow
          return activateModalFocus(node, previous)
        }),
        (release) => Effect.sync(release),
      ).pipe(
        Effect.andThen(Effect.never),
        Effect.as(Component.noop),
      ),
    ),
)
