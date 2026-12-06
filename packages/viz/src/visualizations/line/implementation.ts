import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  cartesianVariations,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/** Lines of measures along a time or category axis (see `cartesian.ts`). */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("line"),
  resolve: (columns, stats, stored) => resolveCartesian("line", columns, stats, stored),
  build: (input) => buildCartesian("line", input),
  variations: cartesianVariations("line"),
};
