import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { clickedValues, noticeTexts } from "../../src/index.ts";
import { waterfall } from "../../src/visualizations/waterfall/definition.ts";
import { profitBridge } from "../../src/visualizations/waterfall/example.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, itemClick, render } from "../helpers.ts";

describeVisualization(waterfall, {
  fits: profitBridge,
  misfits: { result: fixtures.revenueByMonthAndCategory, reason: /one grouping/ },
  stored: { x: "line", y: "amount", closing: "none" },
  resolvesTo: { x: "line", y: "amount", closing: "none" },
  gone: { x: GONE },
});

/** The names written under the plot, left to right. */
function stepNames(read: ReturnType<typeof readDrawing>): string[] {
  const plot = read.plots[0];
  return read.labels
    .filter((label) => plot !== undefined && label.y > plot.y1)
    .sort((a, b) => a.x - b.x)
    .map((label) => label.text);
}

/** A waterfall drawn, and read back. */
async function bodies(settings: Record<string, unknown>, result = profitBridge()) {
  const drawn = await draw("waterfall", result, { xTitle: "", ...settings });
  const read = readDrawing(render(drawn.drawing, result));
  return { drawn, read };
}

describe("a waterfall", () => {
  it("is offered for one grouping and a number that adds up, and never chosen of itself", () => {
    const result = profitBridge();
    const { columns } = result;
    const stats = { rowCount: result.rowCount, columns: {} } as never;
    const fit = waterfall.suitability(columns, stats);
    expect(fit).toMatchObject({ fits: true });
    expect("automatic" in fit ? fit.automatic : undefined).toBeUndefined();
  });

  it("adds a closing total, named Total, after the last step", async () => {
    const { drawn, read } = await bodies({ opening: true });
    expect(drawn.notices).toEqual([]);
    expect(read.boxes).toHaveLength(7);
    expect(read.description).toContain("7 steps, opening at");
    expect(stepNames(read)).toEqual([
      "Revenue",
      "Cost of goods",
      "Shipping",
      "Refunds",
      "Marketing",
      "Other income",
      "Total",
    ]);
  });

  it("takes the last step as the total where the result has its own", async () => {
    const own = fixtures.makeResult(
      [
        { name: "line", displayName: "Line", baseType: "string" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "float",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        ["Revenue", 100],
        ["Costs", -40],
        ["Profit", 60],
      ],
    );
    const { read } = await bodies({ opening: true, closing: "last" }, own);
    expect(read.boxes).toHaveLength(3);
    expect(stepNames(read)).toEqual(["Revenue", "Costs", "Profit"]);
  });

  it("counts a step with no amount as not shown, and draws the rest", async () => {
    const gap = fixtures.makeResult(
      [
        { name: "line", displayName: "Line", baseType: "string" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "float",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        ["Revenue", 100],
        ["Costs", null],
        ["Tax", -10],
      ],
    );
    const { drawn, read } = await bodies({}, gap);
    expect(noticeTexts(drawn.notices)).toEqual(["1 row has no Amount and is not shown."]);
    expect(read.boxes).toHaveLength(3);
  });

  it("refuses steps of two rows: a step has one amount to carry", async () => {
    const twice = fixtures.makeResult(
      [
        { name: "line", displayName: "Line", baseType: "string" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "float",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        ["Revenue", 100],
        ["Revenue", 50],
      ],
    );
    await expect(draw("waterfall", twice, {})).rejects.toThrow(/one row for each step/);
  });

  it("stands for a step's row when clicked, and the added total for no row", async () => {
    const result = profitBridge();
    const drawn = await draw("waterfall", result, {});
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const info = drawn.drawing.marks.waterfall;
    if (info === undefined) throw new Error("no waterfall mark");
    const context = { drawing: drawn.drawing, result };
    const step = (row: number) =>
      clickedValues(itemClick(info.table, { markId: "waterfall", row, groups: [] }), context);
    expect(step(1)).toEqual([
      { column: "line", value: "Cost of goods" },
      { column: "amount", value: -21_640 },
    ]);
    expect(step(6)).toEqual([]);
  });
});
