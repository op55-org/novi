import { describe, expect, it } from "vitest";
import { drawWith, resultStats } from "../src/index.ts";
import { crossBases } from "./cross.ts";
import { fixtureResults, registry, staticContext } from "./helpers.ts";
import { reported, unreportedMarks } from "./omissions.ts";
import { SIZE } from "./read.ts";

/**
 * The built-in visualizations that draw marks Herceg reports
 * `unreported`, whose empty list of what they left out promises nothing,
 * and what holds their accounting instead. Every other data mark is held
 * to Herceg's report (`omissions.ts`).
 */
export const UNREPORTED: Readonly<Record<string, string>> = {
  histogram:
    "A histogram's bins summarize rows: the suite's rule (a row with a number, and a weight of zero or more, is in a bin) counts them, and each row it is handed is the result's.",
  boxplot:
    "A box summarizes its rows: the suite's rule (a row with a group and a number is in its box) counts them, and each row it is handed is the result's.",
  treemap:
    "A tree's layout counts nothing: the suite's rule (a row with an amount of zero or more is a leaf, ending at its first missing level) counts them.",
  sunburst:
    "A tree's layout counts nothing: the suite's rule (a row with an amount of zero or more is a leaf, ending at its first missing level) counts them.",
  gauge:
    "A dial shows its one value: the suite counts the first row as shown and the rest as said.",
};

describe("Herceg's account of what it left out", () => {
  it("is given for every data mark but those of the visualizations named, which the suite's own rules account for", async () => {
    const found = new Map<string, Set<string>>();
    for (const definition of registry.list()) {
      const implementation = await definition.load();
      for (const { result } of [...fixtureResults(), ...crossBases()]) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        let drawn: ReturnType<typeof drawWith>;
        try {
          drawn = drawWith(implementation, definition.id, result, {}, staticContext(), stats);
        } catch {
          continue;
        }
        if (drawn.drawing.kind !== "chart") continue;
        const { report } = reported(drawn.drawing, SIZE);
        if (report === undefined) continue;
        for (const id of unreportedMarks(drawn.drawing, report)) {
          found.set(definition.id, new Set([...(found.get(definition.id) ?? []), id]));
        }
      }
    }
    expect([...found.keys()].sort()).toEqual(Object.keys(UNREPORTED).sort());
  });
});
