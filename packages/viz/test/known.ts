import type { ResultSet } from "@novi/core";
import * as fixtures from "../src/fixtures.ts";
import type { StoredSettings } from "../src/index.ts";

/**
 * Faults the suite finds in built-in visualizations that are not mended
 * yet, each with why it is left and a case that shows it. The suite
 * (`every.ts`) leaves a fault that one names out of a visualization's
 * failures, and fails where an entry no longer matches anything it draws,
 * so an entry goes once its fault is mended; `known.test.ts` keeps each
 * case as a skipped test under its name.
 */
export interface KnownFault {
  /** What is wrong, as a test's name. */
  name: string;
  /** Why it is left as it is, and whose it is to mend. */
  reason: string;
  visualizations: readonly string[];
  /** The suite's words for it. */
  fault: RegExp;
  /**
   * A case that shows it: drawn so, the suite finds the fault; with
   * `every`, the result drawn with every setting the suite tries (a
   * control no setting moves shows only so).
   */
  example: {
    type: string;
    result: () => ResultSet;
    settings: StoredSettings;
    every?: boolean | undefined;
  };
}

/** Whether a fault the suite finds in a visualization is a known one. */
export function isKnown(id: string, fault: string, known: readonly KnownFault[] = KNOWN): boolean {
  return known.some((entry) => entry.visualizations.includes(id) && entry.fault.test(fault));
}

export const KNOWN: readonly KnownFault[] = [
  {
    name: "a chart along an axis split by a grouping draws every measure chosen, or says it does not",
    reason:
      "Split by a grouping, line, area, bar, and row draw the first measure chosen and set the others aside without an issue; several measures split by a grouping are being built in the charts.",
    visualizations: ["line", "area", "bar", "row"],
    fault: /^(Y axis|Bar length) chose .*, which nothing drawn reads$/,
    example: {
      type: "bar",
      result: () => fixtures.rawOrders(40),
      settings: { x: "id", y: ["quantity", "total"], series: "status" },
    },
  },
  {
    name: "a tooltip writes its value in full where the value axis writes it short",
    reason:
      "Herceg writes a tooltip's value as its axis' format does unless the axis has a tooltipFormat; a value axis of compact numbers (from 10,000) makes tooltips say 48.2K for 48,210, where Novi means tooltips to give values in full. The value axis is the charts'.",
    visualizations: ["line", "bar", "row"],
    fault: /^\d+ tooltips say what no row is \(“.*: -?[\d.,]+[KMBT]”\)$/,
    example: { type: "bar", result: () => fixtures.checkoutFunnel(), settings: {} },
  },
  {
    name: "a row with no value of its measure is said beside the chart as in its description",
    reason:
      "Novi draws such a row as a gap, a missing bar, or an empty cell and counts it as drawn; Herceg counts it as left out and its description and every export say \"Not drawn: 1 row missing Count.\" while the notices beside the chart say nothing. Whether such rows are counted in the issues, or Herceg is asked not to count them, is the lead's and the charts' to decide.",
    visualizations: ["line", "area", "bar", "row", "combo", "heatmap", "radar"],
    fault:
      /^Herceg says \d+ rows of \S+ with no \S+ are not drawn, and its issues say nothing of them$/,
    example: {
      type: "bar",
      result: () =>
        fixtures.makeResult(
          [
            { name: "team", displayName: "Team", baseType: "string" },
            {
              name: "count",
              displayName: "Count",
              baseType: "integer",
              kind: "aggregation",
              additive: true,
            },
          ],
          [
            ["A", 3],
            ["B", null],
            ["C", 6],
          ],
        ),
      settings: {},
    },
  },
  {
    name: "a histogram of values it bins itself says it does not use a saved height",
    reason:
      "Height is read only for bins the query made; over raw values a saved one is set aside without an issue. The pickers that offer only what a chart takes are being built in the charts.",
    visualizations: ["histogram"],
    fault: /^Height chose .*, which nothing drawn reads$/,
    example: {
      type: "histogram",
      result: () => fixtures.rawOrders(40),
      settings: { x: "quantity", value: "total" },
    },
  },
  {
    name: "a picker offers only columns its chart can use as things stand",
    reason:
      "Values offers a key, Latitude and Longitude offer any number, X axis offers a time no unit groups, Spokes a grouping of two values, and Bubble size the column a scatter's axis holds: each chart then refuses the column just chosen. One rule for what a picker offers and what its chart takes is the charts' (the third re-check's finding 6).",
    visualizations: ["histogram", "map", "bar", "row", "radar", "scatter"],
    fault:
      /^(.+ can no longer be used there\.|Needs times grouped by a unit, .+|A radar needs at least three spokes.*|“(latitude|longitude)” is moved by no setting)$/,
    example: {
      type: "histogram",
      result: () => fixtures.rawOrders(40),
      settings: { x: "id" },
    },
  },
  {
    name: "a chart of one grouping offers no picker for it that cannot move",
    reason:
      "Pie, funnel, trend, combo, and candlestick fit only results of one grouping, so its picker only ever offers the column it holds: a control that cannot act, which the first-hour review (finding 14) asks not to show. Whether it goes, or these charts fit more groupings, is the charts'.",
    visualizations: ["pie", "funnel", "trend", "combo", "candlestick"],
    fault: /^“(dimension|path|x)” is moved by no setting$/,
    example: { type: "pie", result: () => fixtures.ordersByStatus(), settings: {}, every: true },
  },
  {
    name: "a combo writes its values when Show values is on",
    reason:
      "Combo offers Show values and draws the same with it on or off: its bars and lines are drawn without labels whatever is set. Writing them is the charts'.",
    visualizations: ["combo"],
    fault: /^“labels” is moved by no setting$/,
    example: { type: "combo", result: () => fixtures.revenueByMonth(), settings: {}, every: true },
  },
  {
    name: "a table and a pivot show the title and description set for them",
    reason:
      "Table and pivot offer Title and Description, and neither their drawing nor the page shows either. Drawing them, or not offering them, is the charts'.",
    visualizations: ["table", "pivot"],
    fault: /^“(title|description)” is moved by no setting$/,
    example: { type: "table", result: () => fixtures.ordersByStatus(), settings: {}, every: true },
  },
];
