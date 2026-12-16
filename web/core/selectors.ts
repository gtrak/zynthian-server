// Small pure selectors shared by the root component and views.

import type { AppModel, Route } from "../domain/model.js"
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
