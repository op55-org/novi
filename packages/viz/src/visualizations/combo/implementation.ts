import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  cartesianVariations,
  differentScale,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/**
 * Bars and lines on one or two value axes: the first measure as bars, the
 * others as lines, each on the right axis where its values are of another
 * size than the first's (more than five times larger or smaller). Bars
 * stand side by side at each place, those on the left axis beside those on
 * the right, along names, times, and numbers alike.
 */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("combo"),
  resolve(columns, stats, stored) {
    return resolveCartesian("combo", columns, stats, stored, (y, own) => {
      const settings = { ...own };
      const first = y[0];
      y.forEach((name, index) => {
        const set = own[name] ?? {};
        settings[name] = {
          ...set,
          display: set.display ?? (index === 0 ? "bar" : "line"),
          axis:
            set.axis ??
            (index > 0 && first !== undefined && differentScale(stats, first, name)
              ? "right"
              : "left"),
        };
      });
      return settings;
    });
  },
  build: (input) => buildCartesian("combo", input),
  variations: cartesianVariations("combo"),
};
