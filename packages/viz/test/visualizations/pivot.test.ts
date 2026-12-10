import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { noticeTexts, resultStats } from "../../src/index.ts";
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

  it("say several only where they hold several, and nothing where they hold none", async () => {
    // B's one row in East holds no value: its cell is blank, not "several".
    const result = averages([
      ["A", "East", 10],
      ["A", "East", 20],
      ["A", "West", 30],
      ["B", "East", null],
    ]);
    const drawn = await draw("pivot", result, { rows: "team", pivot: "region" });
    const [, a, b] = render(drawn.drawing, result).split("\n");
    expect(a).toBe("A | Several values | 30");
    expect(b).toBe("B |  | ");
  });

  it("show the one value their rows hold, and count none of them", async () => {
    // A and East: two rows of 10, and a row of none beside a row of 30.
    const result = averages([
      ["A", "East", 10],
      ["A", "East", 10],
      ["A", "West", 30],
      ["A", "West", null],
      ["B", "East", 40],
    ]);
    const drawn = await draw("pivot", result, { rows: "team", pivot: "region" });
    const [, a, b] = render(drawn.drawing, result).split("\n");
    expect(a).toBe("A | 10 | 30");
    expect(b).toBe("B | 40 | ");
    expect(drawn.drawing.issues).toEqual([]);
  });

  it("write none in the missing text set for the measure", async () => {
    const result = averages([
      ["A", "East", null],
      ["A", "West", 30],
    ]);
    const drawn = await draw("pivot", result, {
      rows: "team",
      pivot: "region",
      columns: { average: { display: { missing: "Not given" } } },
    });
    const [, a] = render(drawn.drawing, result).split("\n");
    expect(a).toBe("A | Not given | 30");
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

describe("a pivot of measures that are not numbers", () => {
  it("shows a time and a text in its cells, as their columns write them", async () => {
    const result = fixtures.latestOrderByChannelAndCategory();
    expect(pivot.suitability(result.columns, resultStats(result)).fits).toBe(true);
    const drawn = await draw("pivot", result, {
      rows: "channel",
      pivot: "product__category",
      measures: ["max_created_at", "min_product__title"],
    });
    const lines = render(drawn.drawing, result).split("\n");
    expect(lines[1]).toBe(
      "Search | Nov 10, 2026 | Bread knife | Nov 8, 2026 | Atlas of trees |  | ",
    );
    // Email never sold toys: no cell. Direct's books have no date: nothing written.
    expect(lines[3]).toBe(
      "Direct | Nov 3, 2026 | Bread knife |  | Field guide | Nov 7, 2026 | Kite",
    );
    expect(drawn.drawing.issues).toEqual([]);
  });

  it("says a cell holds several values where its rows hold different ones", async () => {
    const result = fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        { name: "region", displayName: "Region", baseType: "string" },
        {
          name: "owner",
          displayName: "Owner",
          baseType: "string",
          kind: "aggregation",
          role: "measure",
        },
      ],
      [
        ["A", "East", "Ann"],
        ["A", "East", "Bo"],
        ["A", "West", "Ann"],
        ["A", "West", "Ann"],
      ],
    );
    const drawn = await draw("pivot", result, { rows: "team", pivot: "region" });
    expect(render(drawn.drawing, result).split("\n")[1]).toBe("A | Several values | Ann");
    expect(noticeTexts(drawn.notices)).toEqual([
      "2 rows share a cell, and values of Owner cannot be combined.",
    ]);
  });
});
