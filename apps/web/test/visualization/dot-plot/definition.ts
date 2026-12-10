import {
  fit,
  misfit,
  shapeOf,
  shopExample,
  type VisualizationDefinition,
  type VisualizationGroup,
  type VisualizationImplementation,
} from "@novi/viz";

/**
 * A dot plot written as "Adding a chart type" (docs/extending.md) says to
 * write one, with only what `@novi/viz` exports: the guide's examples are
 * this file and its implementation, word for word.
 */

export const EXPERIMENTS: VisualizationGroup = { id: "experiments", label: "Experiments" };

export const dotPlot: VisualizationDefinition = {
  id: "dot-plot",
  name: "Dot plot",
  icon: [
    ["circle", { cx: "6", cy: "16", r: "2" }],
    ["circle", { cx: "12", cy: "8", r: "2" }],
    ["circle", { cx: "18", cy: "12", r: "2" }],
  ],
  group: EXPERIMENTS,
  skeleton: "bars",
  suitability(columns, stats) {
    const shape = shapeOf(columns, stats);
    if (shape.names.length === 0 || shape.measures.length === 0) {
      return misfit("Needs a grouping of names and a number for the dots.");
    }
    return fit(0.2);
  },
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByCategory(), "Revenue by category"),
};
