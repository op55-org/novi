import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { EMPTY, resultStats } from "../../src/index.ts";
import { area } from "../../src/visualizations/area/definition.ts";
import { line } from "../../src/visualizations/line/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, registry, render } from "../helpers.ts";

describeVisualization(line, {
  fits: () => fixtures.revenueByMonthAndCategory(),
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: {
    x: "created_at_month",
    y: ["sum_total"],
    series: "product__category",
    curve: "monotone",
  },
  resolvesTo: { x: "created_at_month", y: ["sum_total"], series: "product__category" },
  gone: { y: [GONE] },
});

describe("a line of groupings alone", () => {
  it("does not fit, a number among them or not: a grouping is not measured", () => {
    const result = fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "date", unit: "month" },
        { name: "size", displayName: "Party size", baseType: "integer", kind: "breakout" },
      ],
      [
        [Date.UTC(2026, 0, 1), 2],
        [Date.UTC(2026, 1, 1), 3],
        [Date.UTC(2026, 2, 1), 4],
      ],
    );
    const stats = resultStats(result);
    for (const { suitability } of [line, area]) {
      expect(suitability(result.columns, stats)).toMatchObject({
        fits: false,
        reason: expect.stringMatching(/Needs a number/),
      });
    }
    expect(registry.automatic(result.columns, stats)).toBe("table");
  });
});

describe("a line's values written on it", () => {
  it("name the empty group as the axis does, never by its key", async () => {
    const result = fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
      ],
      [
        ["A", 3],
        [null, 10],
        ["C", 6],
      ],
    );
    const drawn = await draw("line", result, { labels: true });
    const svg = render(drawn.drawing, result);
    const description = /<desc[^>]*>([^<]*)</.exec(svg)?.[1] ?? "";
    expect(description).toContain("10 (x (empty), y 10)");
    expect(svg).not.toContain(EMPTY);
    // The empty group's value is written in its band, at its point.
    const { labels, runs } = readDrawing(svg);
    const band = labels.find((label) => label.text === "(empty)");
    const inBand = (x: number) => band !== undefined && Math.abs(x - band.x) < 1;
    expect(runs[0]?.points.some(([x]) => inBand(x))).toBe(true);
    expect(labels.some((label) => label.text === "10" && inBand(label.x))).toBe(true);
  });
});
