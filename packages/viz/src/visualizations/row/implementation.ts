import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  cartesianVariations,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/** Horizontal bars, largest first by default (see `cartesian.ts`). */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("row"),
  resolve: (columns, stats, stored) => resolveCartesian("row", columns, stats, stored),
  build: (input) => buildCartesian("row", input),
  variations: cartesianVariations("row"),
};
