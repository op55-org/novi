import type { ResultSet } from "@novi/core";
import { makeResult } from "../src/fixtures.ts";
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
   * Where it shows: the suite's label of the result and settings it is
   * found under (`every.ts`), so it is let be there and nowhere else;
   * anywhere where unset.
   */
  where?: RegExp | undefined;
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

/** Whether a fault the suite finds in a visualization, under a label, is a known one. */
export function isKnown(
  id: string,
  fault: string,
  label: string,
  known: readonly KnownFault[] = KNOWN,
): boolean {
  return known.some((entry) => entry.visualizations.includes(id) && knows(entry, label, fault));
}

/** Whether a known fault is the one found under a label. */
export function knows(entry: KnownFault, label: string, fault: string): boolean {
  return entry.fault.test(fault) && (entry.where === undefined || entry.where.test(label));
}

/** A grouping by name and a count, for the examples. */
const named = { name: "team", displayName: "Team", baseType: "string" } as const;
const counted = {
  name: "count",
  displayName: "Count",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
} as const;

export const KNOWN: readonly KnownFault[] = [
  {
    name: "a funnel writes a stage under a twentieth of a percent of the first as 0%",
    reason:
      "Herceg writes each stage's share of the first to a tenth of a percent, and Novi has " +
      "no option to write it otherwise, so 30 of 100,000 reads 0%; Herceg's to mend, by " +
      "writing a share above none as more than 0%",
    visualizations: ["funnel"],
    fault: /^it writes 0% on its marks, which is no value of its rows$/,
    example: {
      type: "funnel",
      result: () =>
        makeResult(
          [named, counted],
          [
            ["Visits", 100_000],
            ["Bought", 30],
          ],
        ),
      settings: {},
    },
  },
  {
    name: "a bar far past an end set for its axis is drawn nowhere",
    reason:
      "Herceg loses the base of a bar past its axis' end by some 10^16 times the axis' " +
      "span to rounding (the base lands at the drawing's top edge), so the part the plot " +
      "would show is not drawn; Herceg's to mend",
    visualizations: ["bar"],
    fault: /^\d+ bars are drawn for \d+ values$/,
    where: /of 1e-12 and 1e18 \{.*"yM(in|ax)"/,
    example: {
      type: "bar",
      result: () =>
        makeResult(
          [named, counted],
          [
            ["A", 3],
            ["B", 1e18],
            ["C", 4],
          ],
        ),
      settings: { yMax: 6.5 },
    },
  },
  {
    name: "a treemap draws its smallest groups as nothing, and says nothing of them",
    reason:
      "Herceg draws a node no wider or taller than the gaps between nodes as nothing and " +
      "reports no omission, so Novi cannot say which rows are not seen; of 5,000 groups, " +
      "hundreds are not. To mend in Novi by gathering the smallest groups into one, as the " +
      "pie does, or in Herceg by reporting the nodes it leaves out",
    visualizations: ["treemap"],
    fault: /^\d+ items of treemap the suite expects Herceg does not list$/,
    where: /^count by 5,000 teams/,
    example: {
      type: "treemap",
      result: () =>
        makeResult(
          [named, counted],
          Array.from({ length: 5000 }, (_, index) => [
            `Team ${index + 1}`,
            1 + ((index * 37) % 101),
          ]),
        ),
      settings: {},
    },
  },
];
