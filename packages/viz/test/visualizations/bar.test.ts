import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import type { StoredSettings } from "../../src/index.ts";
import { bar } from "../../src/visualizations/bar/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { axisMap, beyond, readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(bar, {
  fits: fixtures.revenueByCategory,
  misfits: { result: fixtures.totalRevenue, reason: /Needs a grouping/ },
  stored: { x: "product__category", y: ["sum_total"], sort: "descending", labels: false },
  resolvesTo: { x: "product__category", y: ["sum_total"], labels: false },
  gone: { x: GONE },
});

describe("a stack's axis", () => {
  const result = fixtures.twoCountsByGroup();
  const drawnWith = async (settings: StoredSettings) => {
    const drawn = await draw("bar", result, { stack: "stacked", ...settings });
    return { drawn, read: readDrawing(render(drawn.drawing, result)) };
  };
  const cut = (read: ReturnType<typeof readDrawing>) =>
    read.boxes.filter((box) => beyond(box, box.plot) > 0).length;

  it("reaches the tallest stack where only its start is set", async () => {
    const { drawn, read } = await drawnWith({ yMin: 0 });
    expect(read.boxes).toHaveLength(4);
    expect(cut(read)).toBe(0);
    expect(drawn.drawing.issues).toEqual([]);
  });

  it("reaches the tallest stack where nothing is set", async () => {
    const { read } = await drawnWith({});
    expect(cut(read)).toBe(0);
  });

  it("counts the rows an end that was set cuts off", async () => {
    const { drawn, read } = await drawnWith({ yMax: 100 });
    // Group A's stack of 130 passes 100: its row is cut off, and said to be.
    expect(cut(read)).toBe(1);
    expect(drawn.drawing.issues).toEqual([
      {
        rows: 1,
        column: "a",
        reason: "cut-off",
        message: "1 row goes past the ends set for the axis and is cut off.",
        source: "{count} rows go past the ends set for the axis and are cut off.",
      },
    ]);
  });

  it("stacks to 100% within the whole", async () => {
    const { drawn, read } = await drawnWith({ stack: "normalized", yMin: 0 });
    expect(cut(read)).toBe(0);
    expect(drawn.drawing.issues).toEqual([]);
  });
});

describe("values written on bars", () => {
  it("are written as their axis writes them, the full value left to tooltips and tables", async () => {
    const result = fixtures.revenueByCategory();
    const drawn = await draw("bar", result);
    const texts = readDrawing(render(drawn.drawing, result)).texts;
    expect(texts).toContain("400K");
    expect(texts).toContain("412.9K");
    expect(texts).not.toContain("412,870.40");
    const table = await draw("table", result);
    expect(render(table.drawing, result)).toContain("412,870.40");
  });
});

describe("a stack of values of both signs", () => {
  // January: A below zero, B above; February: A above, B below.
  const signed = () =>
    fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "string" },
        { name: "team", displayName: "Team", baseType: "string" },
        {
          name: "count",
          displayName: "Count",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        ["Jan", "A", -10],
        ["Jan", "B", 20],
        ["Feb", "A", 30],
        ["Feb", "B", -40],
      ],
    );

  it("is stacked as asked: values above zero up from it, below zero down", async () => {
    const shown = signed();
    const drawn = await draw("bar", shown, { x: "month", series: "team", stack: "stacked" });
    expect(drawn.changed).toEqual([]);
    const read = readDrawing(render(drawn.drawing, shown));
    const map = axisMap(read, "left");
    if (map === undefined) throw new Error("no value axis");
    const segments = read.boxes
      .map((box) => [Math.round(map(box.y1)), Math.round(map(box.y0))])
      .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0));
    expect(segments).toEqual([
      [-40, 0],
      [-10, 0],
      [0, 20],
      [0, 30],
    ]);
  });
});

describe("a time axis", () => {
  const MONTH = {
    name: "month",
    displayName: "Month",
    baseType: "datetime",
    unit: "month",
  } as const;
  const COUNT = { name: "count", baseType: "integer", kind: "aggregation", additive: true } as const;
  const names = async (months: number, settings: StoredSettings = {}) => {
    const times = fixtures.periods({ year: 2026, month: 1 }, months, "month");
    const result = fixtures.makeResult(
      [MONTH, COUNT],
      times.map((at, index) => [at, index + 3]),
    );
    const drawn = await draw("bar", result, settings);
    const read = readDrawing(render(drawn.drawing, result));
    const plot = read.plots[0];
    return read.labels
      .filter((label) => plot !== undefined && label.y > plot.y1)
      .map((label) => label.text);
  };

  it("names a lone period so that it reads by itself", async () => {
    expect(await names(1)).toEqual(["Jan 2026"]);
  });

  it("names each period it labels as its column writes it", async () => {
    expect(await names(3)).toEqual(["Jan 2026", "Feb 2026", "Mar 2026"]);
  });

  it("names periods in the format a person chose for the column", async () => {
    expect(
      await names(1, { columns: { month: { display: { format: { time: "%B %Y" } } } } }),
    ).toEqual(["January 2026"]);
  });
});
