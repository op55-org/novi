import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import type { Drawing, StoredSettings } from "../../src/index.ts";
import { combo } from "../../src/visualizations/combo/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(combo, {
  fits: () => fixtures.revenueByMonth(),
  misfits: { result: fixtures.revenueByCategory, reason: /two numbers/ },
  stored: { y: ["sum_total", "avg_total"] },
  resolvesTo: { x: "created_at_month", y: ["sum_total", "avg_total"] },
  gone: { y: ["sum_total", GONE] },
});

describe("a combo's axes", () => {
  it("keeps a value axis with bars on it linear, and says so", async () => {
    const result = fixtures.revenueByMonth();
    const settled: StoredSettings[] = [{ yScale: "log" }, { yScale: "log", yMax: 40000 }];
    for (const settings of settled) {
      const drawn = await draw("combo", result, settings);
      expect(drawn.changed.map((issue) => issue.message)).toContain(
        "Bars start at zero, which a logarithmic axis cannot show; the axis is linear.",
      );
      expect(() => render(drawn.drawing, result)).not.toThrow();
    }
  });
});

/** Each pair of a left bar and a right bar stands side by side, the gap between less than a bar. */
function besideEachOther(drawing: Drawing, result: ResultSet, places: number): void {
  if (drawing.kind !== "chart") throw new Error("not a chart");
  expect(Object.keys(drawing.marks).filter((id) => id.startsWith("bar-"))).toEqual([
    "bar-left",
    "bar-right",
  ]);
  const colors = drawing.series.map((one) => one.color.toLowerCase());
  const read = readDrawing(render(drawing, result));
  const of = (color: string | undefined) =>
    read.boxes.filter((box) => box.fill.toLowerCase() === color).sort((a, b) => a.x0 - b.x0);
  const lefts = of(colors[0]);
  const rights = of(colors[1]);
  expect(lefts).toHaveLength(places);
  expect(rights).toHaveLength(places);
  lefts.forEach((bar, index) => {
    const beside = rights[index];
    if (beside === undefined) throw new Error("no bar beside");
    expect(bar.x1).toBeLessThanOrEqual(beside.x0 + 0.5);
    expect(beside.x0 - bar.x1).toBeLessThan(bar.x1 - bar.x0);
  });
}

describe("a combo's bars on both axes, along times and numbers", () => {
  it("stand side by side at each month, each against its own axis, and nothing is said", async () => {
    const result = fixtures.revenueByMonth();
    const drawn = await draw("combo", result, {
      seriesSettings: { count: { display: "bar", axis: "right" } },
    });
    expect(drawn.changed).toEqual([]);
    besideEachOther(drawn.drawing, result, result.rowCount);
  });

  it("stand side by side at each year that is a number", async () => {
    const result = fixtures.makeResult(
      [
        { name: "year", displayName: "Year", baseType: "integer" },
        { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
        { name: "average", displayName: "Average", baseType: "float", kind: "aggregation" },
      ],
      [
        [2024, 3, 300],
        [2025, 4, 410],
        [2026, 5, 520],
      ],
    );
    const drawn = await draw("combo", result, {
      x: "year",
      seriesSettings: { average: { display: "bar", axis: "right" } },
    });
    expect(drawn.changed).toEqual([]);
    besideEachOther(drawn.drawing, result, 3);
  });
});

describe("a combo's bars on both axes, along names", () => {
  const result = () =>
    fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        { name: "orders", displayName: "Orders", baseType: "integer", kind: "aggregation" },
        { name: "revenue", displayName: "Revenue", baseType: "float", kind: "aggregation" },
      ],
      [
        ["A", 12, 4_100],
        ["B", 30, 9_800],
        ["C", 21, 6_400],
      ],
    );

  it("stand side by side in each band, each against its own axis", async () => {
    const shown = result();
    const drawn = await draw("combo", shown, {
      seriesSettings: { revenue: { display: "bar", axis: "right" } },
    });
    expect(drawn.changed).toEqual([]);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(Object.keys(drawn.drawing.marks)).toEqual(["bar-left", "bar-right"]);
    const [left, right] = drawn.drawing.series.map((one) => one.color.toLowerCase());
    const read = readDrawing(render(drawn.drawing, shown));
    const of = (color: string | undefined) =>
      read.boxes.filter((box) => box.fill.toLowerCase() === color).sort((a, b) => a.x0 - b.x0);
    const orders = of(left);
    const revenue = of(right);
    expect(orders).toHaveLength(3);
    expect(revenue).toHaveLength(3);
    // Each team's two bars share its band without covering each other.
    orders.forEach((bar, index) => {
      const beside = revenue[index];
      if (beside === undefined) throw new Error("no bar beside");
      expect(bar.x1).toBeLessThanOrEqual(beside.x0 + 0.5);
      expect(beside.x0 - bar.x1).toBeLessThan(bar.x1 - bar.x0);
    });
  });
});
