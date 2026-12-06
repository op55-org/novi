import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  cartesianVariations,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/** Vertical bars: side by side, stacked, or stacked to 100% (see `cartesian.ts`). */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("bar"),
  resolve: (columns, stats, stored) => resolveCartesian("bar", columns, stats, stored),
  build: (input) => buildCartesian("bar", input),
  variations: cartesianVariations("bar"),
};
