// Pure snapshot/ZS3 panel view (shared by desktop overlay and compact More page).

import type { Html } from "effect/ui/html"
import type { AppModel, SnapshotOpenState } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import { zs3Title } from "../core/snapshots.js"

type H = Html.H<AppMessage>

const openBody = (h: H, state: SnapshotOpenState) => {
  const view = state.view
  const busy = state.busy !== "idle"
  const curZs3 = view.currentZs3 !== null && view.currentZs3 !== "" ? zs3Title(view, view.currentZs3) : "base state (zs3-0)"
  const snaps = [...view.snapshots]
  const zlist = [...view.zs3]
  return h.div.class("snap-body").children(
    state.error !== null
      ? h.div.class("snap-msg err").children(state.error)
      : state.notice !== null
        ? h.div.class("snap-msg ok").children(state.notice)
        : null,

    h.div.class("snap-section").children(
      h.div.class("snap-sec-head").children(
        h.b().children("Current"),
        h.span.class("spacer"),
        h.span.id("snap-current").class("snap-current").children(view.current ?? "(none)"),
      ),
      state.pending._tag === "Overwrite"
        ? h.div.class("snap-save-row").children(
            h.span.class("snap-warn").children(`${state.pending.name} exists — overwrite?`),
            h.button
              .id("snap-overwrite-btn")
              .class("btn danger")
              .attrs({ type: "button" })
              .disabled(busy)
              .on("click", () => AppMessage.ClickedSnapshotOverwriteConfirm())
              .children("overwrite"),
            h.button
              .id("snap-cancel-btn")
              .class("btn")
              .attrs({ type: "button" })
              .disabled(busy)
              .on("click", () => AppMessage.ClickedSnapshotCancelOverwrite())
              .children("cancel"),
          )
        : h.div.class("snap-save-row").children(
            h.input
              .id("snap-save-name")
              .attrs({
                type: "text",
                placeholder: "name.zss",
                "aria-label": "snapshot name",
                autocomplete: "off",
                spellcheck: "false",
              })
              .value(state.saveName)
              .on("input", ({ value }) => AppMessage.UpdatedSnapshotSaveName({ value }))
              .on(
                "keydown",
                ({ key }) =>
                  key === "Enter"
                    ? AppMessage.ClickedSnapshotSave()
                    : key === "Escape"
                      ? AppMessage.ClickedCloseSnapshots()
                      : undefined,
                { preventDefault: true },
              ),
            h.button
              .id("snap-save-btn")
              .class("btn")
              .attrs({ type: "button" })
              .disabled(busy)
              .on("click", () => AppMessage.ClickedSnapshotSave())
              .children("save snapshot"),
          ),
    ),

    h.div.class("snap-section").children(
      h.div.class("snap-sec-head").children(
        h.b().children("Snapshots"),
        h.span.class("hint").children("load replaces the current state (including the sequencer)"),
      ),
      h.div.id("snap-list").class("snap-list").children(
        snaps.length === 0
          ? h.div.class("hint").children(busy ? "loading…" : "no user snapshots found")
          : snaps.map((name) => {
              const isCurrent = name === view.current
              const pendingLoad = state.pending._tag === "Load" && state.pending.name === name
              return h.div
                .class("snap-row", isCurrent && "current")
                .attrs({ "data-snapshot": name })
                .children(
                  h
                    .span()
                    .class("snap-name")
                    .children(name, isCurrent ? h.span.class("snap-badge").children("current") : null),
                  pendingLoad
                    ? h.div.class("snap-actions").children(
                        h.span.class("snap-warn").children("replace current state?"),
                        h.button
                          .class("btn tiny danger snap-confirm-load")
                          .attrs({ type: "button", "data-snapshot": name })
                          .disabled(busy)
                          .on("click", () => AppMessage.ClickedSnapshotLoadConfirm({ name }))
                          .children("confirm load"),
                        h.button
                          .class("btn tiny snap-cancel-load")
                          .attrs({ type: "button" })
                          .disabled(busy)
                          .on("click", () => AppMessage.ClickedSnapshotLoadCancel())
                          .children("cancel"),
                      )
                    : h.div.class("snap-actions").children(
                        h.button
                          .class("btn tiny snap-load")
                          .attrs({ type: "button", "data-snapshot": name })
                          .disabled(busy)
                          .on("click", () => AppMessage.ClickedSnapshotLoad({ name }))
                          .children("load"),
                      ),
                )
            }),
      ),
    ),

    h.div.class("snap-section").children(
      h.div.class("snap-sec-head").children(
        h.b().children("ZS3"),
        h.span.class("hint").children("sub-snapshots live in the current snapshot — save the snapshot to keep them"),
        h.span.class("spacer"),
        h.span.id("zs3-current").class("snap-current").children(curZs3),
      ),
      h.div.class("snap-zs3-row").children(
        h.button
          .id("zs3-prev")
          .class("btn tiny")
          .attrs({ type: "button", title: "previous ZS3" })
          .disabled(busy || zlist.length === 0)
          .on("click", () => AppMessage.ClickedZs3Step({ forward: false }))
          .children("◀ prev"),
        h.button
          .id("zs3-next")
          .class("btn tiny")
          .attrs({ type: "button", title: "next ZS3" })
          .disabled(busy || zlist.length === 0)
          .on("click", () => AppMessage.ClickedZs3Step({ forward: true }))
          .children("next ▶"),
        h.input
          .id("zs3-title")
          .attrs({
            type: "text",
            placeholder: "title (optional)",
            "aria-label": "ZS3 title",
            autocomplete: "off",
          })
          .value(state.zs3Title)
          .on("input", ({ value }) => AppMessage.UpdatedZs3Title({ value })),
        h.button
          .id("zs3-save-btn")
          .class("btn")
          .attrs({ type: "button" })
          .disabled(busy)
          .on("click", () => AppMessage.ClickedZs3Save())
          .children("save ZS3"),
      ),
      h.div.id("zs3-list").class("snap-list").children(
        zlist.length === 0
          ? h.div.class("hint").children("no ZS3 yet")
          : zlist.map((z) => {
              const isCur = z.id === view.currentZs3
              return h.div
                .class("snap-row", isCur && "current")
                .attrs({ "data-zs3": z.id })
                .children(
                  h.span.class("snap-name").children(
                    `${z.index + 1}. ${z.title}`,
                    h.span.class("snap-id").children(z.id),
                    isCur ? h.span.class("snap-badge").children("current") : null,
                  ),
                  h.div.class("snap-actions").children(
                    h.button
                      .class("btn tiny zs3-load")
                      .attrs({ type: "button", "data-zs3": z.id })
                      .disabled(busy)
                      .on("click", () => AppMessage.ClickedZs3Load({ id: z.id }))
                      .children("load"),
                  ),
                )
            }),
      ),
    ),
  )
}

export const snapshotPanelBody = (h: H, model: AppModel) => {
  const panel = model.snapshot
  if (panel._tag === "Open") return openBody(h, panel.state)
  if (panel._tag === "Failed") {
    return h.div.class("snap-body").children(
      h.div.class("snap-msg err").children(panel.message),
      h.div.class("snap-save-row").children(
        h.button
          .id("snap-retry")
          .class("btn")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedRetrySnapshots())
          .children("retry"),
      ),
    )
  }
  if (panel._tag === "Loading") {
    return h.div.class("snap-body").children(h.div.class("hint").children("loading…"))
  }
  return h.div.class("snap-body")
}
