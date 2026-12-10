import { valueAt } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { resultStats } from "../src/index.ts";
import { overlap, readDrawing } from "./drawn.ts";
import { draw, registry, render } from "./helpers.ts";

/**
 * A chart along an axis draws each row in a place of its own: a shape it
 * cannot draw without one row's mark covering another's is one it does
 * not fit, and says why; the automatic choice draws such a result as a
 * pivot or a table.
 */

const AXIS_CHARTS = ["bar", "row", "line", "area"];

const fitOf = (type: string, result: ReturnType<typeof fixtures.makeResult>) =>
  registry.get(type)?.suitability(result.columns, resultStats(result));

describe("charts along an axis", () => {
  it("fit two groupings and two numbers, a series for each number and value; the automatic choice is a pivot", async () => {
    const result = fixtures.twoCountsByTeamAndRegion();
    for (const type of AXIS_CHARTS) {
      expect(fitOf(type, result)?.fits, type).toBe(true);
    }
    expect(registry.automatic(result.columns, resultStats(result))).toBe("pivot");
    const drawn = await draw("bar", result);
    const boxes = readDrawing(render(drawn.drawing, result)).boxes;
    expect(boxes).toHaveLength(8);
    for (const [index, box] of boxes.entries()) {
      for (const other of boxes.slice(index + 1)) expect(overlap(box, other)).toBeLessThan(1);
    }
  });

  it("fit two groupings and one number, split by the second", async () => {
    const result = fixtures.makeResult(fixtures.twoCountsByTeamAndRegion().columns.slice(0, 3), [
      ["A", "East", 10],
      ["A", "West", 6],
      ["B", "East", 7],
      ["B", "West", 9],
    ]);
    for (const type of AXIS_CHARTS) expect(fitOf(type, result)?.fits, type).toBe(true);
    const drawn = await draw("bar", result);
    const boxes = readDrawing(render(drawn.drawing, result)).boxes;
    expect(boxes).toHaveLength(4);
    for (const [index, box] of boxes.entries()) {
      for (const other of boxes.slice(index + 1)) expect(overlap(box, other)).toBeLessThan(1);
    }
  });

  it("do not fit three groupings", () => {
    const result = fixtures.makeResult(
      [
        { name: "team", baseType: "string" },
        { name: "region", baseType: "string" },
        { name: "channel", baseType: "string" },
        { name: "count", baseType: "integer", kind: "aggregation", additive: true },
      ],
      [
        ["A", "East", "Web", 1],
        ["A", "East", "Shop", 2],
        ["A", "West", "Web", 3],
        ["B", "East", "Web", 4],
      ],
    );
    for (const type of AXIS_CHARTS) {
      expect(fitOf(type, result), type).toEqual({
        fits: false,
        reason:
          "Needs two groupings at most, one along the axis and one to split by: its rows would be drawn over each other.",
      });
    }
  });

  it("do not fit rows that share a place along the axis", () => {
    const result = fixtures.makeResult(
      [
        { name: "status", baseType: "string", kind: "raw" },
        { name: "total", baseType: "float", kind: "raw", role: "measure" },
      ],
      [
        ["Paid", 10],
        ["Paid", 12],
        ["Shipped", 7],
      ],
    );
    for (const type of ["bar", "row", "line"]) {
      expect(fitOf(type, result), type).toEqual({
        fits: false,
        reason: "Needs one row for each value along the axis: summarize the rows by it first.",
      });
    }
  });

  it("do not fit a second time grouping to split by", () => {
    const result = fixtures.revenueByMonthAndWeek();
    expect(fitOf("line", result)).toEqual({
      fits: false,
      reason:
        "Needs a second grouping that is not a time, to split by: its rows would be drawn over each other.",
    });
  });

  it("refuse to draw rows over each other when the split is taken away", async () => {
    await expect(
      draw("bar", fixtures.revenueByMonthAndCategory(), { series: null }),
    ).rejects.toThrow(
      "Its rows share places along the axis and would be drawn over each other: split them by a grouping in its settings.",
    );
  });

  it("draw a line along its axis whatever the order of the rows", async () => {
    const ordered = fixtures.revenueByMonth();
    // The same months, sorted by their revenue, as a question may sort them.
    const rows = Array.from({ length: ordered.rowCount }, (_, row) =>
      ordered.data.map((data) => valueAt(data, row)),
    ).sort((a, b) => Number(b[1]) - Number(a[1]));
    const byRevenue = fixtures.makeResult(ordered.columns, rows);
    for (const type of ["line", "area"]) {
      const drawn = await draw(type, byRevenue, { y: ["sum_total"] });
      const runs = readDrawing(render(drawn.drawing, byRevenue)).runs;
      const xs = runs.flatMap((run) => run.points.map(([x]) => x));
      expect(xs.length, type).toBeGreaterThan(2);
      expect(xs, type).toEqual([...xs].sort((a, b) => a - b));
    }
  });

  it("do not stand bars at single times, which leave them no width", async () => {
    const result = fixtures.makeResult(
      [
        { name: "created_at", baseType: "datetime", kind: "raw" },
        { name: "total", baseType: "float", kind: "raw", role: "measure" },
      ],
      [
        [Date.UTC(2026, 0, 1, 9, 0, 0), 10],
        [Date.UTC(2026, 0, 1, 9, 0, 1), 12],
        [Date.UTC(2026, 0, 9), 7],
      ],
    );
    const reason =
      "Needs times grouped by a unit, such as by day: a bar at each single time is too thin to see.";
    for (const type of ["bar", "row", "combo"]) {
      expect(fitOf(type, result)?.fits, type).toBe(false);
    }
    expect(fitOf("bar", result)).toEqual({ fits: false, reason });
    await expect(draw("bar", result, { x: "created_at", y: ["total"] })).rejects.toThrow(reason);
    expect(fitOf("line", result)?.fits).toBe(true);
  });

  it("stack rows that share a place, which add up", async () => {
    const drawn = await draw("bar", fixtures.revenueByMonthAndCategory(), {
      series: null,
      stack: "stacked",
    });
    expect(drawn.drawing.kind).toBe("chart");
  });
});
