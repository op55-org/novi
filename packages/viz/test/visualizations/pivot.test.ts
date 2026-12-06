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
        message:
          "2 rows share a cell, and their Average of Total does not add up: it is not shown.",
      },
    ]);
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
