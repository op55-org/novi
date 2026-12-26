import { preferring } from "../../auto.ts";
import { isLatitude, isLongitude, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import { type ResultStats, statsOf } from "../../stats.ts";
import { fit, misfit } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const latitude = columns.find(isLatitude);
  const longitude = columns.find(isLongitude);
  if (!latitude && !longitude) return misfit("Needs a latitude and a longitude.");
  if (!latitude) return misfit("Needs a latitude.");
  if (!longitude) return misfit("Needs a longitude.");
  const lat = statsOf(stats, latitude.name);
  const lon = statsOf(stats, longitude.name);
  const inRange =
    (typeof lat.min !== "number" || lat.min >= -90) &&
    (typeof lat.max !== "number" || lat.max <= 90) &&
    (typeof lon.min !== "number" || lon.min >= -180) &&
    (typeof lon.max !== "number" || lon.max <= 180);
  if (!inRange) return misfit("Needs latitudes from -90 to 90 and longitudes from -180 to 180.");
  return fit(0.85);
}

/** Map of points. Its icon is Lucide's "map-pin" (ISC License; see ../ICONS-LICENSE.txt). */
export const map: VisualizationDefinition = {
  id: "map",
  name: "Map of points",
  icon: [
    [
      "path",
      {
        d: "M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0",
      },
    ],
    ["circle", { cx: "12", cy: "10", r: "3" }],
  ],
  group: GROUPS.flowAndOther,
  skeleton: "block",
  // Drawn automatically for places.
  suitability: (columns, stats) => preferring(fits(columns, stats), ["places"], columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.customersByCity(), "Customers by city"),
};
