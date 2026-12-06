import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { area } from "../../src/visualizations/area/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";
import { type DrawingRead, readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(area, {
  fits: () => fixtures.revenueByMonthAndCategory(),
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: { stack: "normalized" },
  resolvesTo: { stack: "normalized", series: "product__category" },
  gone: { series: GONE },
});

/** Whether any area runs from the first period's place to the last's. */
function bridges(read: DrawingRead): boolean {
  return read.polygons.some((polygon) => {
    const xs = polygon.points.map(([x]) => x);
    const width = polygon.plot.x1 - polygon.plot.x0;
    return Math.max(...xs) - Math.min(...xs) > width * 0.9;
  });
}

describe("areas across a month with no rows", () => {
  const result = fixtures.countsWithMissingMonth();
  const drawnAs = async (settings: Record<string, string>) =>
    readDrawing(render((await draw("area", result, settings)).drawing, result));

  for (const stack of ["none", "stacked", "normalized"]) {
    it(`leave a gap there when asked, ${stack === "none" ? "overlapping" : stack}`, async () => {
      expect(bridges(await drawnAs({ stack, missing: "gap" }))).toBe(false);
    });
  }

  it("connect across it when asked, stacked", async () => {
    expect(bridges(await drawnAs({ stack: "stacked", missing: "connect" }))).toBe(true);
  });

  it("drop to zero there when asked, stacked", async () => {
    expect(bridges(await drawnAs({ stack: "stacked", missing: "zero" }))).toBe(true);
  });
});
