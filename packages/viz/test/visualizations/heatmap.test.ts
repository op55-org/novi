import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { clickedValues, noticeTexts, type StoredSettings } from "../../src/index.ts";
import { heatmap } from "../../src/visualizations/heatmap/definition.ts";
import { specOf } from "../accounting.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { faultsOf } from "../every.ts";
import { draw, itemClick, render } from "../helpers.ts";

describeVisualization(heatmap, {
  fits: fixtures.ordersByWeekdayAndHour,
  misfits: { result: fixtures.revenueByCategory, reason: /exactly two groupings/ },
  stored: { x: "created_at_hour_of_day", y: "created_at_day_of_week", color: "count" },
  resolvesTo: { x: "created_at_hour_of_day", y: "created_at_day_of_week", color: "count" },
  gone: { color: GONE },
});

describe("rows sharing a heatmap's cell", () => {
  const TEAM = { name: "team", displayName: "Team", baseType: "string" } as const;
  const REGION = { name: "region", displayName: "Region", baseType: "string" } as const;
  const measure = (additive: boolean) =>
    ({
      name: "amount",
      displayName: "Amount",
      baseType: "integer",
      kind: "aggregation",
      additive,
    }) as const;
  const shared = (additive: boolean) =>
    fixtures.makeResult(
      [TEAM, REGION, measure(additive)],
      [
        ["A", "East", 10],
        ["A", "East", 25],
        ["A", "West", 5],
        ["B", "East", 7],
      ],
    );

  it("are summed where their measure adds up: the cell and its key show the sum, and none is left out", async () => {
    const result = shared(true);
    const drawn = await draw("heatmap", result);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawn.drawing.issues).toEqual([]);
    const description = readDrawing(render(drawn.drawing, result)).description;
    expect(description).toContain("highest 35");
    expect(description).toContain("from 5 to 35");
  });

  it("show the last where their measure does not add up, and the others are counted", async () => {
    const result = shared(false);
    const drawn = await draw("heatmap", result);
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has the same Team and Region as a later row; the later one is shown.",
    ]);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const description = readDrawing(render(drawn.drawing, result)).description;
    expect(description).toContain("highest 25");
  });

  it("stand together for a click: the cell's groupings, and no one row's amount", async () => {
    const result = shared(true);
    const drawn = await draw("heatmap", result);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const info = drawn.drawing.marks.heatmap;
    if (info === undefined) throw new Error("no cells");
    const click = itemClick(info.table, {
      markId: "heatmap",
      positions: [0, 1],
      groups: [
        { field: "team", value: "A" },
        { field: "region", value: "East" },
      ],
    });
    expect(clickedValues(click, { result, drawing: drawn.drawing })).toEqual([
      { column: "team", value: "A" },
      { column: "region", value: "East" },
      {
        column: "amount",
        of: [
          [
            { column: "team", value: "A" },
            { column: "region", value: "East" },
          ],
        ],
        whole: true,
      },
    ]);
  });
});

describe("a heatmap's colors by logarithm", () => {
  const COUNT = {
    name: "count",
    displayName: "Count",
    baseType: "integer",
    kind: "aggregation",
    additive: true,
  } as const;
  const TEAM = { name: "team", displayName: "Team", baseType: "string" } as const;
  const REGION = { name: "region", displayName: "Region", baseType: "string" } as const;
  /** Counts from 1 to 1,000: on a logarithmic ramp, 10 and 100 stand at its thirds. */
  const decades = (lowest = 1) =>
    fixtures.makeResult(
      [TEAM, REGION, COUNT],
      [
        ["A", "East", lowest],
        ["B", "East", 10],
        ["A", "West", 100],
        ["B", "West", 1000],
      ],
    );
  const colorType = async (result: ReturnType<typeof decades>, settings: StoredSettings) => {
    const drawn = await draw("heatmap", result, settings);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const spec = specOf(drawn.drawing.options.marks[0]);
    return { drawn, colorType: spec?.colorType };
  };

  it("are drawn where chosen, each cell in its value's color by its logarithm", async () => {
    const settings = { colorScale: "log" };
    expect((await colorType(decades(), settings)).colorType).toBe("log");
    const { implementation } = await import("../../src/visualizations/heatmap/implementation.ts");
    expect(faultsOf(implementation, "heatmap", decades(), settings)).toEqual([]);
  });

  it("are never chosen by themselves, however far apart the values are", async () => {
    expect((await colorType(decades(), {})).colorType).toBeUndefined();
  });

  it("are refused and said where a value is zero or below", async () => {
    const { drawn, colorType: type } = await colorType(decades(0), { colorScale: "log" });
    expect(type).toBeUndefined();
    expect(noticeTexts(drawn.notices)).toEqual([
      "Logarithmic colors need values above zero; the colors are linear.",
    ]);
  });
});
