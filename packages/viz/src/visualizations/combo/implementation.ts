import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  cartesianVariations,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import { isTemporal } from "../../columns.ts";
import type { VisualizationImplementation } from "../../contracts.ts";
import { recordByName } from "../../records.ts";

/**
 * The first measure as bars (a line along single times, where a bar
 * is too thin to see), the others as lines. Bars on different value
 * axes stand side by side along names, times, and numbers alike.
 */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("combo"),
  resolve(columns, stats, stored) {
    return resolveCartesian("combo", columns, stats, stored, (y, own, _issues, x) => {
      // Along single times a bar would be too thin to see: lines alone.
      const single = x !== undefined && isTemporal(x) && x.unit === undefined;
      const settings = recordByName(Object.entries(own));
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
