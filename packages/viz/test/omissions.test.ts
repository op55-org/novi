import { describe, expect, it } from "vitest";
import { makeResult } from "../src/fixtures.ts";
import { drawWith, english, omissionNotices, resultStats } from "../src/index.ts";
import { crossBases } from "./cross.ts";
import { draw, fixtureResults, registry, staticContext } from "./helpers.ts";
import { reported, unreportedMarks } from "./omissions.ts";
import { SIZE } from "./read.ts";

/**
 * The built-in visualizations that draw marks Herceg reports
 * `unreported`, whose empty list of what they left out promises nothing,
 * and what holds their accounting instead. Every other data mark is held
 * to Herceg's report (`omissions.ts`).
 */
export const UNREPORTED: Readonly<Record<string, string>> = {
  change:
    "Herceg counts no segment it leaves out: the suite holds each row to both its ends, drawn or said.",
  gauge:
    "A dial shows its one value: the suite counts the first row as shown and the rest as said.",
  timeline:
    "Its bars are a mark it draws itself: the suite holds each row to its start, end, and line, drawn or said.",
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

describe("what the finished chart adds to Novi’s notices", () => {
  it("names a missing layer and counts each mark in its own units, without repeating rows already explained", async () => {
    const result = makeResult(
      [
        { name: "team", baseType: "string" },
        { name: "sales", baseType: "float", kind: "aggregation" },
      ],
      [
        ["A", 20],
        ["B", Infinity],
        ["C", 100],
      ],
    );
    const { drawing } = await draw("line", result, { columns: { sales: { title: "Revenue" } } });
    if (drawing.kind !== "chart") throw new Error("Expected a chart");
    expect(drawing.issues).toMatchObject([{ reason: "infinite", column: "sales", rows: 1 }]);
    const notices = omissionNotices(
      {
        revision: 1,
        marks: [
          {
            mark: "line",
            omissions: [
              { reason: "missing-value", field: "sales", unit: "row", count: 1 },
              { reason: "negative", field: "sales", unit: "observation", count: 1 },
            ],
          },
          {
            mark: "other",
            omissions: [{ reason: "overflow", unit: "slice", count: 2, sourceRows: 5 }],
          },
          {
            mark: "bars",
            omissions: [{ reason: "overlapping", unit: "row", count: 3 }],
          },
        ],
        omittedLayers: ["basemap"],
        omittedAxes: ["Margin", "Conversion", "right", "left"],
      },
      drawing,
      result,
      english(),
    );
    expect(notices.map(({ text }) => text)).toEqual([
      "1 value not shown (negative Revenue).",
      "2 slices not shown (the total is too large).",
      "3 rows drawn over others at the same place.",
      "The street map is not shown.",
      "The Margin axis does not fit. Its values are still shown.",
      "The Conversion axis does not fit. Its values are still shown.",
      "The right axis does not fit. Its values are still shown.",
      "The left axis does not fit. Its values are still shown.",
    ]);
  });
});
