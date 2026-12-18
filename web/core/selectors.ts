// Small pure selectors shared by the root component and views.

import type { AppModel, HealthCheck, HealthState, Route } from "../domain/model.js"
import { isCompactViewport, routeOfHash, routeTab } from "./navigation.js"

export const routeOfModel = (model: Pick<AppModel, "location">): Route => routeOfHash(model.location.hash)

export const isCompactModel = (model: Pick<AppModel, "viewport">): boolean =>
  isCompactViewport(model.viewport)

export const vncVisible = (
  model: Pick<AppModel, "viewport" | "location" | "desktopVncOpen">,
): boolean =>
  isCompactViewport(model.viewport)
    ? routeOfHash(model.location.hash)._tag === "MoreScreen"
    : model.desktopVncOpen

export const mtabOfModel = (model: Pick<AppModel, "location">) => routeTab(routeOfHash(model.location.hash))

export interface HealthButtonState {
  readonly text: string
  readonly tone: "neutral" | "ok" | "warn" | "fail"
  readonly title: string
}

/** No device routes is the expected native-channel-routing state, not a fault. */
export const isBenignRouteWarning = (check: HealthCheck): boolean =>
  check.level === "warn" &&
  check.id === "routes" &&
  /no device routes/i.test(check.detail) &&
  /native MIDI channel routing/i.test(check.detail)

export const healthDetailText = (check: HealthCheck): string =>
  isBenignRouteWarning(check)
    ? `${check.detail} — expected with Zynthian's native channel routing; no action needed`
    : check.detail

export const healthButtonOf = (health: HealthState): HealthButtonState => {
  switch (health._tag) {
    case "Idle":
      return { text: "health", tone: "neutral", title: "system health" }
    case "Loading":
      return { text: "health…", tone: "neutral", title: "checking system health…" }
    case "Failed":
      return { text: "health ?", tone: "fail", title: `health check failed: ${health.message}` }
    case "Ready": {
      const report = health.report
      const fails = report.checks.filter((c) => c.level === "fail").length
      const warns = report.checks.filter(
        (c) => c.level === "warn" && !isBenignRouteWarning(c),
      ).length
      if (!report.ok || fails > 0) {
        return {
          text: `health fail${fails > 0 ? ` (${fails})` : ""}`,
          tone: "fail",
          title: report.summary,
        }
      }
      if (warns > 0) {
        return { text: `health warn (${warns})`, tone: "warn", title: report.summary }
      }
      return { text: "health ok", tone: "ok", title: report.summary }
    }
  }
}
