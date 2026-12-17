// Pure setlist panel view (shared by the desktop overlay and the compact More
// → Setlist page).  Rows, transport and add controls are built from the panel
// state only: every button emits an AppMessage and the reducer owns the busy
// guard, so the markup never decides anything.

import type { Html } from "effect/ui/html"
import type { AppModel, SetlistItem, SetlistReadyState } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import {
  activeSetlistItem,
  setlistSnapshotChoice,
  setlistZs3Choice,
} from "../core/setlist.js"

type H = Html.H<AppMessage>

const kindBadge = (item: SetlistItem): string => (item.kind === "zs3" ? "ZS3" : "snapshot")

const row = (h: H, item: SetlistItem, index: number, state: SetlistReadyState) => {
  const busy = state.busy
  const active = item.id === state.view.activeId
  const last = state.view.items.length - 1
  return h
    .div()
    .class("setlist-row", active && "current")
    .attrs({ "data-id": item.id, "data-kind": item.kind })
    .children(
      h.span.class("setlist-badge", item.kind).children(kindBadge(item)),
      h.span.class("setlist-title").children(
        item.title,
        item.kind === "zs3"
          ? h.span.class("setlist-sub").children(item.snapshot)
          : null,
      ),
      h.div.class("setlist-actions").children(
        h.button
          .class("btn tiny setlist-load")
          .attrs({ type: "button", "data-id": item.id, title: `load ${item.title}` })
          .disabled(busy)
          .on("click", () => AppMessage.ClickedSetlistLoad({ id: item.id }))
          .children("load"),
        h.button
          .class("btn tiny setlist-up")
          .attrs({ type: "button", "data-id": item.id, title: "move up", "aria-label": `move ${item.title} up` })
          .disabled(busy || index === 0)
          .on("click", () => AppMessage.ClickedSetlistMove({ id: item.id, delta: -1 }))
          .children("↑"),
        h.button
          .class("btn tiny setlist-down")
          .attrs({
            type: "button",
            "data-id": item.id,
            title: "move down",
            "aria-label": `move ${item.title} down`,
          })
          .disabled(busy || index === last)
          .on("click", () => AppMessage.ClickedSetlistMove({ id: item.id, delta: 1 }))
          .children("↓"),
        h.button
          .class("btn tiny danger setlist-remove")
          .attrs({ type: "button", "data-id": item.id, title: `remove ${item.title}` })
          .disabled(busy)
          .on("click", () => AppMessage.ClickedSetlistRemove({ id: item.id }))
          .children("✕"),
      ),
    )
}

/** One line telling the user which snapshot the ZS3 picker belongs to. */
const snapsNote = (h: H, current: string | null, snapshotCount: number) => {
  if (snapshotCount === 0) {
    return h
      .div()
      .class("hint")
      .children("the box's snapshot list is unavailable — save or load a snapshot, then refresh")
  }
  return h
    .div()
    .class("hint")
    .children(`ZS3 entries belong to the current snapshot: ${current ?? "(none)"}`)
}

const readyBody = (h: H, state: SetlistReadyState) => {
  const busy = state.busy
  const view = state.view
  const active = activeSetlistItem(view)
  const snapChoice = setlistSnapshotChoice(state)
  const zs3Choice = setlistZs3Choice(state)
  const snapshots = view.available.snapshots
  const zs3 = view.available.zs3
  return h.div.class("setlist-body").children(
    state.error !== null
      ? h.div.class("setlist-msg err").children(state.error)
      : state.notice !== null
        ? h.div.class("setlist-msg ok").children(state.notice)
        : null,

    h.div.class("setlist-section").children(
      h.div.class("setlist-transport").children(
        h.button
          .id("setlist-prev")
          .class("btn")
          .attrs({ type: "button", title: "load the previous setlist item", "aria-label": "Load the previous setlist item" })
          .disabled(busy || view.items.length === 0)
          .on("click", () => AppMessage.ClickedSetlistStep({ forward: false }))
          .children("◀ prev"),
        h.button
          .id("setlist-next")
          .class("btn")
          .attrs({ type: "button", title: "load the next setlist item", "aria-label": "Load the next setlist item" })
          .disabled(busy || view.items.length === 0)
          .on("click", () => AppMessage.ClickedSetlistStep({ forward: true }))
          .children("next ▶"),
        h.button
          .id("setlist-refresh")
          .class("btn tiny")
          .attrs({
            type: "button",
            title: "re-read the setlist and the box's snapshots",
            "aria-label": "Refresh the setlist",
          })
          .disabled(busy)
          .on("click", () => AppMessage.ClickedRefreshSetlist())
          .children("refresh"),
        h.span.class("spacer"),
        h
          .span()
          .id("setlist-current")
          .class("setlist-current")
          .children(active === null ? "(nothing loaded)" : `${active.title} · ${kindBadge(active)}`),
      ),
    ),

    h.div.class("setlist-section").children(
      h.div.id("setlist-list").class("setlist-list").children(
        view.items.length === 0
          ? h.div.class("hint").children(busy ? "loading…" : "no setlist items yet — add a snapshot or ZS3 below")
          : view.items.map((item, index) => row(h, item, index, state)),
      ),
    ),

    h.div.class("setlist-section").children(
      h.div.class("setlist-sec-head").children(
        h.b().children("Add"),
        h.span.class("hint").children("snapshot items load a whole snapshot; ZS3 items load their snapshot first when needed"),
      ),
      h.div.class("setlist-add-row").children(
        h.select
          .id("setlist-snap-select")
          .class("btn")
          .attrs({ title: "snapshot to add", "aria-label": "Snapshot to add" })
          .value(snapChoice)
          .disabled(busy || snapshots.length === 0)
          .on("change", ({ value }) => AppMessage.UpdatedSetlistSnapshotChoice({ value }))
          .children(
            snapshots.length === 0
              ? h.option.attrs({ value: "" }).selected(true).children("no snapshots available")
              : snapshots.map((name) =>
                  h.option.attrs({ value: name }).selected(name === snapChoice).children(name),
                ),
          ),
        h.button
          .id("setlist-add-snapshot")
          .class("btn")
          .attrs({ type: "button", title: "append the selected snapshot" })
          .disabled(busy || snapshots.length === 0 || snapChoice === "")
          .on("click", () => AppMessage.ClickedSetlistAddSnapshot())
          .children("add snapshot"),
      ),
      h.div.class("setlist-add-row").children(
        h.select
          .id("setlist-zs3-select")
          .class("btn")
          .attrs({ title: "ZS3 of the current snapshot to add", "aria-label": "ZS3 of the current snapshot to add" })
          .value(zs3Choice)
          .disabled(busy || zs3.length === 0)
          .on("change", ({ value }) => AppMessage.UpdatedSetlistZs3Choice({ value }))
          .children(
            zs3.length === 0
              ? h.option.attrs({ value: "" }).selected(true).children("no ZS3 in the current snapshot")
              : zs3.map((entry) =>
                  h
                    .option.attrs({ value: entry.id })
                    .selected(entry.id === zs3Choice)
                    .children(entry.title || entry.id),
                ),
          ),
        h.button
          .id("setlist-add-zs3")
          .class("btn")
          .attrs({ type: "button", title: "append the selected ZS3" })
          .disabled(busy || zs3.length === 0 || zs3Choice === "")
          .on("click", () => AppMessage.ClickedSetlistAddZs3())
          .children("add ZS3"),
      ),
      snapsNote(h, view.available.current, snapshots.length),
    ),
  )
}

export const setlistPanelBody = (h: H, model: AppModel) => {
  const panel = model.setlist
  if (panel._tag === "Ready") return readyBody(h, panel)
  if (panel._tag === "Failed") {
    return h.div.class("setlist-body").children(
      h.div.class("setlist-msg err").children(panel.message),
      h.div.class("setlist-transport").children(
        h.button
          .id("setlist-retry")
          .class("btn")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedRefreshSetlist())
          .children("retry"),
      ),
    )
  }
  if (panel._tag === "Loading") {
    return h.div.class("setlist-body").children(h.div.class("hint").children("loading…"))
  }
  return h.div.class("setlist-body")
}
