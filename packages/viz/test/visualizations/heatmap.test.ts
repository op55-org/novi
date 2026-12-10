import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { clickedValues, noticeTexts } from "../../src/index.ts";
import { heatmap } from "../../src/visualizations/heatmap/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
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
    ]);
  });
});
