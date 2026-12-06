import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { histogram } from "../../src/visualizations/histogram/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { beyond, readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(histogram, {
  fits: fixtures.ordersByTotalBins,
  misfits: { result: fixtures.revenueByCategory, reason: /bins/ },
  stored: { x: "total_bins", value: "count" },
  resolvesTo: { x: "total_bins", value: "count" },
  gone: { x: GONE },
});

describe("histogram of bins the query made", () => {
  it("draws every bin, those below the bins' origin too, as tall as its count", async () => {
    const result = fixtures.binsAroundOrigin();
    const drawn = await draw("histogram", result);
    const read = readDrawing(render(drawn.drawing, result));
    const bars = [...read.boxes].sort((a, b) => a.x0 - b.x0);
    expect(bars).toHaveLength(4);
    const heights = bars.map((bar) => bar.y1 - bar.y0);
    const unit = (heights[0] ?? 0) / 1;
    expect(heights.map((height) => Math.round(height / unit))).toEqual([1, 2, 3, 4]);
    // Each bin is as wide as the others, and they meet: none is cut.
    for (const bar of bars) expect(beyond(bar, bar.plot)).toBe(0);
    expect(drawn.drawing.issues).toEqual([]);
  });
});
