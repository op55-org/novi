import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { resultStats } from "../../src/index.ts";
import { trend } from "../../src/visualizations/trend/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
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
