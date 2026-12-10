import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { EMPTY, resultStats } from "../../src/index.ts";
import { funnel } from "../../src/visualizations/funnel/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(funnel, {
  fits: fixtures.checkoutFunnel,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of steps/ },
  stored: { path: ["step"], value: "count", sort: "value" },
  resolvesTo: { path: ["step"], value: "count", sort: "value" },
  gone: { path: [GONE] },
});

const STEP = { name: "step", displayName: "Step", baseType: "string" } as const;
const VISITORS = {
  name: "visitors",
  displayName: "Visitors",
  baseType: "integer",
  kind: "aggregation",
  additive: false,
} as const;

describe("a funnel of a number that does not add up", () => {
  it("is drawn: its steps are compared with the first, never added up", async () => {
    const result = fixtures.checkoutVisitors();
    expect(funnel.suitability(result.columns, resultStats(result)).fits).toBe(true);
    const drawn = await draw("funnel", result);
    expect(drawn.settings).toMatchObject({ value: "count_distinct_visitor" });
    const read = readDrawing(render(drawn.drawing, result));
    expect(read.labels.map((label) => label.text)).toContain("Paid");
    expect(drawn.notices).toEqual([]);
  });

  it("does not fit, and is not drawn, where a step has several rows to combine", async () => {
    const result = fixtures.makeResult(
      [STEP, VISITORS],
      [
        ["Visited", 100],
        ["Paid", 10],
        ["Paid", 12],
      ],
    );
    const fit = funnel.suitability(result.columns, resultStats(result));
    expect(fit).toEqual({ fits: false, reason: expect.stringMatching(/one row for each step/) });
    await expect(draw("funnel", result)).rejects.toThrow(/one row for each step/);
  });
});

describe("a funnel's steps", () => {
  const colorsOf = async (settings = {}) => {
    const result = fixtures.makeResult(
      [STEP, { ...VISITORS, additive: true }],
      [
        ["Visited", 100],
        ["Paid", 10],
        [null, 4],
      ],
    );
    const drawn = await draw("funnel", result, settings);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    return { drawn, svg: render(drawn.drawing, result), series: drawn.drawing.series };
  };

  it("are each the chart's color, the empty step its neutral one, until a person colors them", async () => {
    const { series } = await colorsOf();
    const [visited, paid, empty] = series;
    expect(series.map((one) => one.key)).toEqual(["Visited", "Paid", EMPTY]);
    expect(visited?.color).toBe(paid?.color);
    expect(empty?.color).not.toBe(visited?.color);
  });

  it("take the color and the name a person sets for each", async () => {
    const { series, svg } = await colorsOf({
      seriesSettings: { Paid: { color: "#7a3fb2", title: "Bought" } },
    });
    expect(series.find((one) => one.key === "Paid")).toMatchObject({
      label: "Bought",
      color: "#7a3fb2",
    });
    expect(svg.toLowerCase()).toContain("#7a3fb2");
    expect(readDrawing(svg).labels.map((label) => label.text)).toContain("Bought");
  });
});
