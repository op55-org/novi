import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import type { StoredSettings } from "../../src/index.ts";
import { combo } from "../../src/visualizations/combo/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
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
      "Bars on both axes would cover each other; Count is drawn as a line.",
    ]);
    const marks = drawn.drawing.kind === "chart" ? drawn.drawing.options.marks : [];
    expect(marks.map((mark) => ("spec" in mark ? mark.spec.type : undefined))).toEqual([
      "bar",
      "line",
      "line",
    ]);
  });
});
