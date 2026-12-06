import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  cartesianVariations,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/** Areas under measures: overlapping, stacked, or stacked to 100% (see `cartesian.ts`). */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("area"),
  resolve: (columns, stats, stored) => resolveCartesian("area", columns, stats, stored),
  build: (input) => buildCartesian("area", input),
  variations: cartesianVariations("area"),
};
