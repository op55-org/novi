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

export const KNOWN: readonly KnownFault[] = [
  {
    name: "a picture places what is thinner than a tenth of a pixel at the nearest tenth, or leaves it out",
    reason:
      "Herceg writes a picture's coordinates to a tenth of a pixel: thousands of names along an axis have less than that each, and a bar of less than half of it has no height. It is Herceg's to mend; on the page, drawn on a canvas, each has its own share.",
    visualizations: ["line", "area", "bar", "row"],
    fault:
      /bars stand where the axis names another row$|^0 bars are drawn for|have no point on the line|have no area/,
    where: /^count by 5,000 teams/,
    example: {
      type: "row",
      result: () =>
        makeResult(
          [
            { name: "team", displayName: "Team", baseType: "string" },
            { name: "count", baseType: "integer", kind: "aggregation", additive: true },
          ],
          Array.from({ length: 5000 }, (_, index) => [
            `Team ${index + 1}`,
            1 + ((index * 37) % 101),
          ]),
        ),
      settings: {},
    },
  },
];
