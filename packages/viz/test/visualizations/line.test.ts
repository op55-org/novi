import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { EMPTY } from "../../src/index.ts";
import { line } from "../../src/visualizations/line/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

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
