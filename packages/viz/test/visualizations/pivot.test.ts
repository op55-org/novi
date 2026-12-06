import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { pivot } from "../../src/visualizations/pivot/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(pivot, {
  fits: fixtures.revenueByCategoryAndStatus,
  misfits: { result: fixtures.revenueByCategory, reason: /exactly two groupings/ },
  stored: { rows: "status", pivot: "product__category", measures: ["sum_total"] },
  resolvesTo: { rows: "status", pivot: "product__category", measures: ["sum_total"] },
  gone: { rows: GONE },
});

/** `(team, region, average)` rows; the average does not add up. */
const averages = (rows: (string | number | null)[][]) =>
  fixtures.makeResult(
    [
      { name: "team", displayName: "Team", baseType: "string" },
      { name: "region", displayName: "Region", baseType: "string" },
      {
        name: "average",
        displayName: "Average",
        baseType: "float",
        kind: "aggregation",
        additive: false,
      },
    ],
    rows,
  );

describe("a pivot's cells of several rows", () => {
  it("never add up a measure that does not add up: they say they hold several values", async () => {
    const result = fixtures.averageByTeamAndRegion();
    const drawn = await draw("pivot", result, { rows: "team", pivot: "region" });
    const shown = render(drawn.drawing, result);
    const [header, a, b] = shown.split("\n");
    expect(header).toBe("Team | East | West");
    // A and East has two rows, 10 and 20: never 30, never either one.
    expect(a).toBe("A | Several values | 30.00");
    expect(b).toBe("B | 40.00 | 50.00");
    expect(drawn.drawing.issues).toEqual([
      {
        rows: 2,
        column: "avg_total",
        reason: "shared",
        message: "2 rows share a cell, and values of Average of Total cannot be combined.",
        source: "{count} rows share a cell, and values of {column} cannot be combined.",
      },
    ]);
  });

  it("say so cell by cell: a value missing in another cell hides nothing", async () => {
    const result = averages([
      ["A", "East", 10],
      ["A", "East", 20],
      ["A", "West", 30],
      ["B", "East", null],
      ["B", "West", 50],
    ]);
    const drawn = await draw("pivot", result, { rows: "team", pivot: "region" });
    const [, a, b] = render(drawn.drawing, result).split("\n");
    // Several values where two rows meet, and nothing where one row has none.
    expect(a).toBe("A | Several values | 30");
    expect(b).toBe("B |  | 50");
  });

  it("say both in one where Herceg can write a cell of one empty row only as the others", async () => {
    // B's one row keeps B in the pivot, so its cell has a row: Herceg writes
    // it as it writes the cell of several rows.
    const result = averages([
      ["A", "East", 10],
      ["A", "East", 20],
      ["A", "West", 30],
      ["B", "East", null],
    ]);
    const drawn = await draw("pivot", result, { rows: "team", pivot: "region" });
    const [, a, b] = render(drawn.drawing, result).split("\n");
    expect(a).toBe("A | Several values or none | 30");
    expect(b).toBe("B | Several values or none | ");
  });

  it("add up a measure that adds up", async () => {
    const source = fixtures.averageByTeamAndRegion();
    const result = fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        { name: "region", displayName: "Region", baseType: "string" },
        {
          name: "count",
          displayName: "Count",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
        },
      ],
      Array.from({ length: source.rowCount }, (_, row) =>
        source.columns.map((_, index) => {
          const data = source.data[index];
          return Array.isArray(data) ? (data[row] ?? null) : null;
        }),
      ) as (string | number | null)[][],
    );
    const drawn = await draw("pivot", result, { rows: "team", pivot: "region" });
    const [, a] = render(drawn.drawing, result).split("\n");
    expect(a?.startsWith("A | 30 | 30")).toBe(true);
    expect(drawn.drawing.issues).toEqual([]);
  });
});
