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
    name: "a row with no value of its measure is said beside the chart as in its description",
    reason:
      "Novi draws such a row as a gap, a missing bar, or an empty cell and counts it as drawn; Herceg counts it as left out, and its description and every export say \"Not drawn: 1 row missing Count.\" while the notices beside the chart say nothing. A line or an area of one measure (a combo's too) makes such a row a gap Herceg does not count (`continuity.defined`); Herceg has no option that does so for bars, heatmaps, and radars (their `where` is counted the same), nor for a line of several measures, whose `defined` is the whole row's. Herceg's to add.",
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
];
