// Pure compact More hub + pushed pages (Setlist, Snapshots, Screen, Devices, About).

import type { Html } from "effect/ui/html"
import type { AppModel, MorePage } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import {
  decksOf,
  deckTitle,
  focusDeck,
  isLaunchpadName,
  isMpkName,
  physicalDevices,
  synthOf,
} from "../core/decks.js"
import { moreTitle, routeOfHash } from "../core/navigation.js"
import { monitorLatencyText } from "../core/monitor.js"
import { deviceRoutingContent, healthPanelBody } from "./overlays.js"
import { mpkProfileBody } from "./mpk.js"
import { setlistPanelBody } from "./setlist.js"
import { snapshotPanelBody } from "./snapshots.js"

type H = Html.H<AppMessage>

const moreRoot = (h: H) => {
  const items: ReadonlyArray<readonly [MorePage, string, string, string]> = [
    ["setlist", "🎼", "Setlist", "Ordered snapshots & ZS3 for a performance"],
    ["snapshots", "🗂", "Snapshots & ZS3", "Save / recall full snapshots and sub-snapshots"],
    ["screen", "🖥", "Screen (VNC)", "Real Zynthian UI, full screen"],
    ["devices", "🎹", "Devices & routing", "Controllers, follow-focus, note splits"],
    ["about", "ⓘ", "About & status", "Connection, decks, engine info"],
  ]
  return items.map(([page, icon, label, desc]) =>
    h.button
      .class("m-more-item")
      .attrs({ type: "button" })
      .on("click", () => AppMessage.ClickedMoreItem({ page }))
      .children(
        h.span.class("m-more-ic").children(icon),
        h.span.class("m-more-txt").children(h.b().children(label), h.span().children(desc)),
        h.span.class("m-chev").children("›"),
      ),
  )
}

const moreDevices = (h: H, model: AppModel) => {
  const list = physicalDevices(model)
  const nodes: unknown[] = [
    h.div.class("m-card").children(
      h.div.class("m-row").children(
        h.b().children("Follow focus"),
        h.span.class("m-spacer"),
        h.button
          .class("btn", model.followFocus && "on")
          .attrs({ type: "button" })
          .on("click", () => AppMessage.ClickedFollowButton())
          .children(model.followFocus ? "on" : "off"),
      ),
      h.div.class("m-sub").children("Hardware inputs play whichever deck is focused"),
    ),
  ]
  if (list.length === 0) {
    nodes.push(h.div.class("m-empty").children("No hardware MIDI inputs detected"))
  }
  for (const d of list) {
    const follows = d.zmips.some((z) => model.devFollow.includes(z))
    const lp = isLaunchpadName(d.name)
    const mpk = isMpkName(d.name)
    const sub = lp
      ? `Launchpad — owned by the hardware surface${model.lp.armedTitle ? ` (plays ${model.lp.armedTitle})` : ""}`
      : follows
        ? "follows the focused deck"
        : mpk
          ? "MPK mini play — keys, pads and knobs; A1 selects sounds"
          : "routed by MIDI channel / deck"
    nodes.push(
      h.button
        .class("m-more-item")
        .attrs({ type: "button" })
        .on("click", () => AppMessage.ClickedMoreDevice({ name: d.name }))
        .children(
          h.span.class("m-more-ic").children(lp ? "▦" : mpk ? "🎛" : "🎹"),
          h.span.class("m-more-txt").children(h.b().children(d.name), h.span().children(sub)),
          h.span.class("m-chev").children("›"),
        ),
    )
  }
  return nodes
}

const moreDevicePage = (h: H, model: AppModel, name: string): unknown[] => {
  const dev = physicalDevices(model).find((d) => d.name === name)
  if (dev === undefined) {
    return [h.div.class("m-empty").children("Device not found — it may have been unplugged")]
  }
  if (isLaunchpadName(dev.name)) {
    return [
      h.div.class("m-card").children(
        h.b().children("Launchpad — owned by the Rust surface"),
        h
          .div()
          .class("m-sub")
          .children(
            "Pads play the armed deck; Session/Note/Custom switch stepper/notes/roll; hold Session ≥ 0.5 s for setlist. Use the pads mirror or /api/lp/state to inspect it.",
          ),
        h
          .div()
          .class("m-sub")
          .children(`Armed deck: ${model.lp.armedTitle ?? "—"} (ch ${model.lp.armedChan})`),
      ),
    ]
  }
  if (isMpkName(dev.name)) {
    return mpkProfileBody(h, model)
  }
  return [
    h
      .div()
      .class("hint")
      .children(
        "Assign this controller to decks with one or more note zones/layers (each zone translates its note range to a target deck channel), make it follow the focused deck, or leave it on Zynthian's channel routing.",
      ),
    ...deviceRoutingContent(h, model, dev, "page"),
  ]
}

const moreAbout = (h: H, model: AppModel) => {
  const card = (title: string, lines: ReadonlyArray<string>) =>
    h.div.class("m-card").children(
      h.b().children(title),
      lines.map((line) => h.span.class("m-sub").children(line)),
    )
  const d = focusDeck(model)
  const syn = synthOf(d)
  const seq = model.seq
  const seqLine =
    seq.error !== null
      ? `engine unavailable — ${seq.error}`
      : !seq.loaded
        ? "loading…"
        : `Tempo ${seq.tempo} BPM · ${seq.playing ? "playing" : "stopped"} · ${seq.lanes.length} lane${seq.lanes.length === 1 ? "" : "s"}`
  const state = model.monitorState
  const monitorLine =
    state._tag === "On"
      ? monitorLatencyText(state)
      : state._tag === "Starting"
        ? "starting audio…"
        : "off"
  return [
    card("Connection", [
      model.status.text,
      `MIDI ${model.midiConnected ? "connected" : "reconnecting"}`,
      `Decks: ${decksOf(model).length}`,
    ]),
    h.div.class("m-card m-health-card").children(
      h.b().children("Health"),
      ...(healthPanelBody(h, model, false) as never[]),
    ),
    card(
      "Focused deck",
      d === null
        ? ["none"]
        : [
            `${deckTitle(d)} · ch ${d.midiChan ?? "—"}`,
            syn !== null ? `${syn.name}${syn.preset ? ` · ${syn.preset}` : ""}` : "no instrument",
          ],
    ),
    card("Launchpad", [
      `Armed: ${model.lp.armedTitle ?? "—"} (ch ${model.lp.armedChan})`,
      `Mode: ${model.lp.padMode}${model.lp.mixFn !== "none" ? ` · mixer: ${model.lp.mixFn}` : ""}`,
      `Programmer: ${model.lp.programmer ? "on" : "off"}`,
    ]),
    card("Sequencer", [seqLine]),
    card("Monitor", [monitorLine, `Buffer mode: ${model.monitorMode}`]),
  ]
}

export const moreNode = (h: H, model: AppModel) => {
  const route = routeOfHash(model.location.hash)
  let body: unknown[]
  switch (route._tag) {
    case "MoreSetlist":
      body = [setlistPanelBody(h, model)]
      break
    case "MoreSnapshots":
      body = [snapshotPanelBody(h, model)]
      break
    case "MoreDevices":
      body = moreDevices(h, model)
      break
    case "MoreDevice":
      body = moreDevicePage(h, model, route.name)
      break
    case "MoreAbout":
      body = moreAbout(h, model)
      break
    case "MoreScreen":
      body = [h.div.class("m-empty").children("Opening the Zynthian screen…")]
      break
    default:
      body = moreRoot(h)
      break
  }
  return h.section
    .id("m-more")
    .class("m-screen")
    .attrs({ "aria-label": "More" })
    .children(
      h.div.id("m-more-head").class("m-page-head").children(
        h.button
          .id("m-more-back")
          .class("btn m-back", route._tag === "MoreRoot" && "hidden")
          .attrs({ type: "button", "aria-label": "Back" })
          .on("click", () => AppMessage.ClickedMoreBack())
          .children("‹"),
        h.span.id("m-more-title").class("m-page-title").children(moreTitle(route)),
      ),
      h
        .div()
        .id("m-more-body")
        .class("m-screen-body m-more-body")
        .children(...(body as never[])),
    )
}
