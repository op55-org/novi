import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  cartesianVariations,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import { isTemporal } from "../../columns.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/**
 * Bars and lines on one or two value axes: the first measure as bars (as
 * a line along single times, where a bar is too thin to see), the others
 * as lines, the smaller of two groups of sizes on the right axis
 * (`withAxes`). Bars
 * stand side by side at each place, those on the left axis beside those on
 * the right, along names, times, and numbers alike.
 */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("combo"),
  resolve(columns, stats, stored) {
    return resolveCartesian("combo", columns, stats, stored, (y, own, _issues, x) => {
      // Along single times a bar would be too thin to see: lines alone.
      const single = x !== undefined && isTemporal(x) && x.unit === undefined;
      const settings = { ...own };
      y.forEach((name, index) => {
        const set = own[name] ?? {};
        settings[name] = {
          ...set,
          display: set.display ?? (index === 0 && !single ? "bar" : "line"),
        };
      });
      return settings;
    });
  },
  build: (input) => buildCartesian("combo", input),
  variations: cartesianVariations("combo"),
};
