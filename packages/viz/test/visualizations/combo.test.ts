import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import type { StoredSettings } from "../../src/index.ts";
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

  it("draws bars on the right as a line where bars are on the left, and says so", async () => {
    const result = fixtures.revenueByMonth();
    const drawn = await draw("combo", result, {
      seriesSettings: { count: { display: "bar" } },
    });
    expect(drawn.changed.map((issue) => issue.message)).toEqual([
      "Bars on both axes would cover each other along times; Count is drawn as a line.",
    ]);
    const marks = drawn.drawing.kind === "chart" ? drawn.drawing.options.marks : [];
    expect(marks.map((mark) => ("spec" in mark ? mark.spec.type : undefined))).toEqual([
      "bar",
      "line",
      "line",
    ]);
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
