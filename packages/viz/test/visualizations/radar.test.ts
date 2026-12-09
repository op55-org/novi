import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { radar } from "../../src/visualizations/radar/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(radar, {
  fits: fixtures.revenueByCategoryAndYear,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /3 to 24 values/ },
  stored: { spokes: "product__category", series: "created_at_year" },
  resolvesTo: { spokes: "product__category", series: "created_at_year", value: "sum_total" },
  gone: { spokes: GONE },
});

describe("a radar of one shape", () => {
  /** The colors a drawing's shapes are outlined in. */
  const strokes = (svg: string) =>
    new Set([...svg.matchAll(/stroke="(#[0-9a-f]{6})"/g)].map((match) => match[1]));

  it("is drawn in the color it says its shape has", async () => {
    const result = fixtures.revenueByCategory();
    const { drawing } = await draw("radar", result);
    if (drawing.kind !== "chart") throw new Error("a radar is a chart");
    const [shape] = drawing.series;
    expect(drawing.series).toHaveLength(1);
    expect(strokes(render(drawing, result))).toContain(shape?.color.toLowerCase());
  });

  it("is drawn in the color saved for its measure, under the title saved for it", async () => {
    const result = fixtures.revenueByCategory();
    const saved = { sum_total: { color: "#7a3fb2", title: "Takings" } };
    const { drawing } = await draw("radar", result, { seriesSettings: saved });
    if (drawing.kind !== "chart") throw new Error("a radar is a chart");
    expect(drawing.series).toEqual([{ key: "sum_total", label: "Takings", color: "#7a3fb2" }]);
    const svg = render(drawing, result);
    expect(strokes(svg)).toContain("#7a3fb2");
    // No shape is left in the color it would have had.
    const { drawing: plain } = await draw("radar", result);
    if (plain.kind !== "chart") throw new Error("a radar is a chart");
    expect(strokes(svg)).not.toContain(plain.series[0]?.color.toLowerCase());
  });
});
