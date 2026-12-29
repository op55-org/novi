import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { resultStats } from "../../src/index.ts";
import { trend } from "../../src/visualizations/trend/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, registry } from "../helpers.ts";

describeVisualization(trend, {
  fits: fixtures.revenueTrend,
  misfits: { result: fixtures.revenueByCategory, reason: /grouped by a time unit/ },
  stored: { x: "created_at_month", value: "sum_total", increaseIsGood: false },
  resolvesTo: { x: "created_at_month", value: "sum_total", increaseIsGood: false },
  gone: { x: GONE },
});

describe("a trend's periods", () => {
  it("does not fit two time groupings, where a period has several rows", () => {
    const result = fixtures.revenueByMonthAndWeek();
    expect(trend.suitability(result.columns, resultStats(result))).toEqual({
      fits: false,
      reason: "Needs one row per period: group by one time unit alone.",
    });
    expect(registry.automatic(result.columns, resultStats(result))).not.toBe("trend");
  });

  it("does not fit a time grouping with a second grouping", () => {
    const result = fixtures.revenueByMonthAndCategory();
    expect(trend.suitability(result.columns, resultStats(result)).fits).toBe(false);
  });

  it("refuses to compare a period with itself when one is chosen anyway", async () => {
    const result = fixtures.revenueByMonthAndWeek();
    await expect(draw("trend", result, { x: "created_at_month" })).rejects.toThrow(
      "Needs one row per period",
    );
  });

  it("compares the last period with the one before it", async () => {
    const drawn = await draw("trend", fixtures.revenueTrend());
    const tile = drawn.drawing.kind === "tile" ? drawn.drawing.tile : undefined;
    expect(tile?.type === "trend" && [tile.period, tile.previousPeriod]).toEqual([
      "Nov 2026",
      "Oct 2026",
    ]);
  });
});

describe("a trend of averages", () => {
  const months = (...values: number[]) =>
    fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
        { name: "price", displayName: "Price", baseType: "float", kind: "aggregation" },
      ],
      values.map((value, month) => [Date.UTC(2026, month, 1), value]),
    );

  it("reads no change where only rounding tells two apart, and a small one where one is", async () => {
    for (const [now, text, change] of [
      [99.90000000000002, "99.9", "0%"],
      [99.900001, "99.900001", "+0.000001%"],
    ] as const) {
      const { drawing } = await draw("trend", months(99.9, now));
      expect(drawing).toMatchObject({
        tile: { text, previousText: "99.9", changeText: change, direction: "flat" },
      });
    }
  });
});

describe("a trend without its line", () => {
  it("says how many earlier periods it does not show", async () => {
    const result = fixtures.revenueTrend();
    const drawn = await draw("trend", result, { sparkline: false });
    expect(drawn.drawing.issues?.map((issue) => issue.message)).toEqual([
      `${result.rowCount - 2} earlier periods are not shown.`,
    ]);
  });
});

describe("a trend's line", () => {
  it("runs through the periods in time order, whatever the rows' order", async () => {
    const [jan, feb, mar] = fixtures.periods({ year: 2026, month: 1 }, 3, "month");
    const result = fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
        { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
      ],
      [
        [mar ?? null, 30],
        [jan ?? null, 10],
        [feb ?? null, 20],
      ],
    );
    const { drawing } = await draw("trend", result);
    const tile = drawing.kind === "tile" ? drawing.tile : undefined;
    if (tile?.type !== "trend" || tile.sparkline === null) throw new Error("no line");
    expect([tile.period, tile.value, tile.previousPeriod, tile.previous]).toEqual([
      "Mar 2026",
      30,
      "Feb 2026",
      20,
    ]);
    const read = readDrawing(renderToSVG({ ...tile.sparkline, width: 200, height: 60 }));
    expect(read.runs).toHaveLength(1);
    const points = read.runs[0]?.points ?? [];
    // Left to right, January to March, each higher than the one before.
    expect(points).toHaveLength(3);
    for (let index = 1; index < points.length; index++) {
      expect(points[index]?.[0]).toBeGreaterThan(points[index - 1]?.[0] ?? 0);
      expect(points[index]?.[1]).toBeLessThan(points[index - 1]?.[1] ?? 0);
    }
  });
});
