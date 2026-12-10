import {
  buildCartesian,
  type CartesianSettings,
  cartesianPanel,
  cartesianVariations,
  differentScale,
  resolveCartesian,
} from "../../charts/cartesian.ts";
import { family } from "../../columns.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/**
 * Bars and lines on one or two value axes: the first measure as bars, the
 * others as lines, each on the right axis where its values are of another
 * size than the first's (more than five times larger or smaller). Bars
 * stand side by side in each band of names, those on the left axis beside
 * those on the right. Along times and numbers Herceg stands the bars of
 * each axis at the same place, so bars on the right while bars are on the
 * left would cover them, and are drawn as a line.
 */
export const implementation: VisualizationImplementation<CartesianSettings> = {
  panel: cartesianPanel("combo"),
  resolve(columns, stats, stored) {
    return resolveCartesian("combo", columns, stats, stored, (y, own, issues, x) => {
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
      const barsOn = (side: "left" | "right") =>
        y.filter((name) => settings[name]?.display === "bar" && settings[name]?.axis === side);
      const along = x === undefined ? undefined : family(x);
      if (barsOn("left").length > 0 && (along === "temporal" || along === "number")) {
        for (const name of barsOn("right")) {
          settings[name] = { ...settings[name], display: "line" };
          issues.push({
            key: "seriesSettings",
            column: name,
            message:
              along === "temporal"
                ? "Bars on both axes would cover each other along times; {column} is drawn as a line."
                : "Bars on both axes would cover each other along numbers; {column} is drawn as a line.",
          });
        }
      }
      return settings;
    });
  },
  build: (input) => buildCartesian("combo", input),
  variations: cartesianVariations("combo"),
};
