import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  differentScale,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/**
 * Bars and lines on one or two value axes: the first measure as bars, the
 * others as lines, each on the right axis where its values are of another
 * size than the first's (more than five times larger or smaller).
 */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("combo"),
  resolve(columns, stats, stored) {
    const resolved = resolveCartesian("combo", columns, stats, stored);
    const { settings } = resolved;
    const first = settings.y[0];
    settings.y.forEach((name, index) => {
      const own = settings.seriesSettings[name] ?? {};
      settings.seriesSettings[name] = {
        ...own,
        display: own.display ?? (index === 0 ? "bar" : "line"),
        axis:
          own.axis ??
          (index > 0 && first !== undefined && differentScale(stats, first, name)
            ? "right"
            : "left"),
      };
    });
    return resolved;
  },
  build: (input) => buildCartesian("combo", input),
};
