import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { makeResult } from "../../src/fixtures.ts";
import { noticeTexts } from "../../src/index.ts";
import { boxplot } from "../../src/visualizations/boxplot/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw } from "../helpers.ts";
import { reported } from "../omissions.ts";

describeVisualization(boxplot, {
  fits: () => fixtures.rawOrders(200),
  misfits: { result: fixtures.revenueByCategory, reason: /not a summary/ },
  stored: { x: "status", y: "discount" },
  resolvesTo: { x: "status", y: "discount" },
  gone: { y: GONE },
});

it("spreads the first number where no measure is there and none was chosen", async () => {
  // A drawing stored with a title alone keeps its values under that title.
  const columns: fixtures.ColumnSpec[] = [
    { name: "id", kind: "raw", baseType: "integer", role: "dimension", semanticType: "key" },
    { name: "name", kind: "raw", baseType: "string" },
    { name: "lat", kind: "raw", baseType: "float", role: "dimension", semanticType: "latitude" },
  ];
  const rows = [
    [101, "a", 1],
    [102, "a", 2],
    [103, "b", 5],
    [104, "b", 7],
  ];
  const drawn = await draw("boxplot", makeResult(columns, rows), { yTitle: "ID" });
  expect(drawn.settings).toMatchObject({ x: "name", y: "id", yTitle: "ID" });
});

describe("a box's median and quartiles", () => {
  /** Rows of teams and a whole number each, carried as digits where some are past a double's. */
  const whole = (rows: readonly (readonly [string, bigint])[], encoding?: "string") =>
    makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string", kind: "raw" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "integer",
          kind: "raw",
          role: "measure",
          ...(encoding ? { encoding } : {}),
        },
      ],
      rows.map(([team, value]) => [team, encoding ? value.toString() : Number(value)]),
    );
  const said = async (result: ReturnType<typeof whole>) => {
    const drawn = await draw("boxplot", result, {});
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const { titles } = reported(drawn.drawing, { width: 640, height: 360 });
    return { titles, notices: noticeTexts(drawn.notices) };
  };
  const BIG = 2n ** 53n;

  it("are said to the last digit, of whole numbers past what a double holds", async () => {
    const { titles, notices } = await said(
      whole(
        [1n, 101n, 204n, 311n].map((more) => ["A", BIG + more]),
        "string",
      ),
    );
    // In order …993, …1093, …1196, …1303: a quarter, half, and three quarters between them.
    expect(titles?.[0]).toContain("9,007,199,254,741,144.5");
    expect(titles?.[0]).toContain("9,007,199,254,741,068");
    expect(titles?.[0]).toContain("9,007,199,254,741,222.75");
    expect(notices).toEqual([]);
  });

  it("are said beside it, where a value of its rows stands at a quartile's double", async () => {
    const rows = [
      ["A", BIG],
      ["A", BIG + 1n],
    ] as const;
    expect((await said(whole(rows, "string"))).notices).toEqual([
      "Some Amount labels and totals are approximate. From the original values: A: median 9,007,199,254,740,992.5, quartiles 9,007,199,254,740,992.25 to 9,007,199,254,740,992.75.",
    ]);
  });

  it("are written as they are where they lie between two whole numbers", async () => {
    const { titles } = await said(whole([4n, 5n, 7n, 8n].map((value) => ["A", value])));
    expect(titles?.[0]).toContain("4.75");
    expect(titles?.[0]).toContain("7.25");
  });
});
