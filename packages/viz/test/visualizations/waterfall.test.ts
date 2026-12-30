import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { clickedValues, noticeTexts } from "../../src/index.ts";
import { waterfall } from "../../src/visualizations/waterfall/definition.ts";
import { profitBridge } from "../../src/visualizations/waterfall/example.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { faultsOf } from "../every.ts";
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
    .map((label) => label.text.replaceAll("\n", " "));
}

/** Steps of a waterfall: a name and an amount, or none, each. */
function steps(rows: [string, number | null][]) {
  return fixtures.makeResult(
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
    rows,
  );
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

  it("keeps a step of any name apart from the closing total it adds", async () => {
    const names = ["Total", "(total)", "\uE000(total)"];
    const result = steps(names.map((name, at) => [name, at + 1]));
    const { drawn, read } = await bodies({ labels: "total" }, result);
    expect(read.boxes).toHaveLength(4);
    expect(stepNames(read)).toEqual([...names, "Total"]);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const info = drawn.drawing.marks.waterfall;
    if (info === undefined) throw new Error("no waterfall mark");
    const context = { drawing: drawn.drawing, result };
    expect(
      [0, 1, 2, 3].map(
        (row) =>
          clickedValues(
            itemClick(info.table, { markId: "waterfall", row, groups: [] }),
            context,
          )[0],
      ),
    ).toEqual([...names.map((value) => ({ column: "line", value })), undefined]);
  });

  it("draws the last step as the result's own balance, and says where the steps do not reach it", async () => {
    const implementation = await waterfall.load();
    const settings = { opening: true, closing: "last", labels: "both" };
    // Balanced, off by ten, and with no balance of its own.
    const balanced = steps([
      ["Revenue", 100],
      ["Costs", -40],
      ["Profit", 60],
    ]);
    expect(faultsOf(implementation, "waterfall", balanced, settings)).toEqual([]);
    expect((await draw("waterfall", balanced, settings)).notices).toEqual([]);

    const off = steps([
      ["Revenue", 100],
      ["Costs", -40],
      ["Profit", 50],
    ]);
    expect(faultsOf(implementation, "waterfall", off, settings)).toEqual([]);
    const { drawn, read } = await bodies(settings, off);
    expect(noticeTexts(drawn.notices)).toEqual([
      "Profit is drawn at its own amount, 50; the steps before it add up to 60.",
    ]);
    expect(read.description).toContain("opening at 100 and closing at 50");
    expect(stepNames(read)).toEqual(["Revenue", "Costs", "Profit"]);
    // The bar stands from zero to 50 and is written 50, as its row says.
    const tallest = Math.max(...read.boxes.map((box) => box.y1 - box.y0));
    const profit = read.boxes.sort((a, b) => a.x0 - b.x0)[2];
    expect(profit && (profit.y1 - profit.y0) / tallest).toBeCloseTo(0.5, 1);
    expect(read.labels.map((label) => label.text)).toContain("50");
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const info = drawn.drawing.marks.waterfall;
    if (info === undefined) throw new Error("no waterfall mark");
    const click = itemClick(info.table, { markId: "waterfall", row: 2, groups: [] });
    expect(clickedValues(click, { drawing: drawn.drawing, result: off })).toEqual([
      { column: "line", value: "Profit" },
      { column: "amount", value: 50 },
    ]);

    const none = steps([
      ["Revenue", 100],
      ["Costs", -40],
      ["Profit", null],
    ]);
    expect(faultsOf(implementation, "waterfall", none, settings)).toEqual([]);
    expect((await draw("waterfall", none, settings)).notices).toEqual([]);

    // A closing balance no step comes before is a balance and nothing else.
    for (const alone of [
      steps([["Profit", 50]]),
      steps([
        ["Revenue", null],
        ["Profit", 50],
      ]),
    ]) {
      expect(faultsOf(implementation, "waterfall", alone, settings)).toEqual([]);
      expect(noticeTexts((await draw("waterfall", alone, settings)).notices)).not.toContainEqual(
        expect.stringMatching(/add up to/),
      );
    }
  });

  it("starts from the first step's own amount as a starting balance", async () => {
    const implementation = await waterfall.load();
    const settings = { opening: true, closing: "none", labels: "both" };
    const result = steps([
      ["Opening", 500],
      ["Sales", 120],
      ["Costs", -70],
    ]);
    expect(faultsOf(implementation, "waterfall", result, settings)).toEqual([]);
    const { drawn, read } = await bodies(settings, result);
    expect(drawn.notices).toEqual([]);
    expect(read.description).toContain("opening at 500 and closing at 550");
  });

  it("writes its values as its column writes them, as its tooltips do", async () => {
    const result = fixtures.makeResult(
      [
        { name: "line", displayName: "Line", baseType: "string" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "float",
          kind: "aggregation",
          additive: true,
          display: { format: { style: "currency", currency: "EUR" } },
        },
      ],
      [
        ["Revenue", 1200],
        ["Costs", -450.5],
      ],
    );
    const settings = { labels: "both" };
    expect(faultsOf(await waterfall.load(), "waterfall", result, settings)).toEqual([]);
    const { read } = await bodies(settings, result);
    expect(read.writings.map((writing) => writing.text)).toEqual(
      expect.arrayContaining(["+€1,200.00 · €1,200.00", "-€450.50 · €749.50", "€749.50"]),
    );
  });

  it("names every step of forty, and of more as many as have a line each", async () => {
    const named = async (count: number) => {
      const many = Array.from({ length: count }, (_, at): [string, number] => [`Step ${at}`, 1]);
      const { drawn, read } = await bodies({ closing: "none" }, steps(many));
      // Only names are left out: every step has its body.
      expect(read.boxes).toHaveLength(count);
      expect(drawn.notices).toEqual([]);
      return stepNames(read).length;
    };
    expect(await named(40)).toBe(40);
    const some = await named(1_000);
    expect(some).toBeGreaterThan(10);
    expect(some).toBeLessThan(100);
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
