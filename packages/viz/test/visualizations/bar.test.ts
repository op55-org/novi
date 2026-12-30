import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { clickedValues, drawPicture, noticeTexts, type StoredSettings } from "../../src/index.ts";
import { bar } from "../../src/visualizations/bar/definition.ts";
import { specOf } from "../accounting.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { axisMap, beyond, readDrawing } from "../drawn.ts";
import { faultsOf } from "../every.ts";
import { draw, itemClick, registry, render } from "../helpers.ts";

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
  it("are written as their column writes them, as its tooltips and its table are; the axis shortens", async () => {
    const result = fixtures.revenueByCategory();
    const drawn = await draw("bar", result);
    const svg = render(drawn.drawing, result);
    const texts = readDrawing(svg).texts;
    expect(texts).toContain("400K");
    expect(texts).toContain("412,870.40");
    expect(texts).not.toContain("412.9K");
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const titled = renderToSVG(
      { ...drawn.drawing.options, width: 640, height: 360 },
      { tooltip: "title" },
    );
    expect(titled).toContain("412,870.40");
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
      // Zero is zero, whichever side of it a pixel reads.
      .map((box) => [Math.round(map(box.y1)) + 0, Math.round(map(box.y0)) + 0])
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
  const COUNT = {
    name: "count",
    baseType: "integer",
    kind: "aggregation",
    additive: true,
  } as const;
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

  it("names its first period whole and the others by their month", async () => {
    expect(await names(3)).toEqual(["Jan 2026", "Feb", "Mar"]);
  });

  it("names periods in the format a person chose for the column", async () => {
    expect(
      await names(1, { columns: { month: { display: { format: { time: "%B %Y" } } } } }),
    ).toEqual(["January 2026"]);
  });
});

describe("several numbers split by a grouping", () => {
  const result = fixtures.revenueAndCostByMonthAndRegion;
  const chart = async (settings: StoredSettings = {}, type = "bar") => {
    const shown = result();
    const drawn = await draw(type, shown, settings);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    return { drawn, drawing: drawn.drawing, read: readDrawing(render(drawn.drawing, shown)) };
  };
  const PAIRS = ["Revenue, North", "Revenue, South", "Cost, North", "Cost, South"];

  it("draws a series for each number and value, named by both", async () => {
    const { drawn, drawing, read } = await chart();
    expect(drawn.settings).toMatchObject({ y: ["sum_total", "sum_cost"], series: "region" });
    expect(drawing.series.map((one) => one.label)).toEqual(PAIRS);
    expect(read.legend.map((entry) => entry.text)).toEqual(PAIRS);
    for (const name of PAIRS) expect(read.description).toContain(`${name}: 6 points`);
    // Six months of four bars, side by side.
    expect(read.boxes).toHaveLength(24);
    expect(drawn.notices).toEqual([]);
  });

  it("colors each pair, the first number's as its values are colored alone", async () => {
    const { drawing } = await chart();
    const alone = await chart({ y: ["sum_total"], series: "region" });
    const colors = drawing.series.map((one) => one.color);
    expect(new Set(colors).size).toBe(4);
    expect(colors.slice(0, 2)).toEqual(alone.drawing.series.map((one) => one.color));
  });

  it("stacks each number's values in a stack of its own, beside the other number's", async () => {
    const { drawing, read } = await chart({ stack: "stacked" });
    expect(specOf(drawing.options.marks[0])?.stack).toEqual({
      offset: "zero",
      groupBy: "field",
    });
    // In each month, two stacks of two: revenue's regions beside cost's.
    const places = new Set(read.boxes.map((box) => Math.round(box.x0)));
    expect(read.boxes).toHaveLength(24);
    expect(places.size).toBe(12);
  });

  it("keeps what was set for a value or a number before it was a pair", async () => {
    const { drawing } = await chart({
      seriesSettings: {
        North: { color: "#7a3fb2", title: "Nord" },
        sum_cost: { title: "Costs" },
        '["sum_cost","South"]': { color: "#2b8a3e" },
      },
    });
    expect(drawing.series.map(({ label, color }) => ({ label, color }))).toEqual([
      { label: "Revenue, Nord", color: "#7a3fb2" },
      { label: "Revenue, South", color: expect.any(String) },
      { label: "Costs, Nord", color: "#7a3fb2" },
      { label: "Costs, South", color: "#2b8a3e" },
    ]);
    // A pair takes a name and a color of its own, as any series does.
    expect(drawing.series.every((one) => one.controls === undefined)).toBe(true);
  });

  it("names a pair as set for it, in its legend, tooltips, description, and picture", async () => {
    const settings = { seriesSettings: { '["sum_cost","North"]': { title: "Northern costs" } } };
    const { drawn, drawing, read } = await chart(settings);
    const named = ["Revenue, North", "Revenue, South", "Northern costs", "Cost, South"];
    expect(drawing.series.map((one) => one.label)).toEqual(named);
    expect(read.legend.map((entry) => entry.text)).toEqual(named);
    expect(read.description).toContain("Northern costs: 6 points");
    expect(read.description).not.toContain("Cost, North");
    expect(drawn.notices).toEqual([]);
    const titled = renderToSVG(
      { ...drawing.options, width: 640, height: 360 },
      { tooltip: "title" },
    );
    const tooltips = [...titled.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => match[1]);
    expect(tooltips.filter((tip) => tip?.includes("Northern costs"))).toHaveLength(6);
    expect(tooltips.some((tip) => tip?.includes("Cost, North"))).toBe(false);
    const own = await registry.load("bar");
    const { svg } = drawPicture(own, "bar", result(), settings, {
      title: "Costs",
      theme: "light",
      locale: "en-US",
    });
    expect(readDrawing(svg).legend.map((entry) => entry.text)).toEqual(named);
  });

  it("colors pairs by their values past the palette, and says a pair's own color is not used", async () => {
    const shown = fixtures.revenueAndOrdersByMonthAndCategory();
    const drawn = await draw("bar", shown, {
      seriesSettings: { '["count","Books"]': { color: "#2b8a3e" } },
    });
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawn.settings).toMatchObject({ pairsColoredBy: "value" });
    expect(drawn.drawing.series.map((one) => one.label)).toEqual([
      "Kitchen",
      "Outdoor",
      "Books",
      "Toys",
      "Garden",
    ]);
    const read = readDrawing(render(drawn.drawing, shown));
    expect(read.legend.map((entry) => entry.text)).toEqual(
      drawn.drawing.series.map((one) => one.label),
    );
    expect(read.description).toContain("Count, Books:");
    expect(noticeTexts(drawn.notices)).toEqual([
      "Color of Count, Books could not be used as saved; with this many series, each value's color is shown.",
    ]);
  });

  it("reads a click on a pair's bar as its month, its value, and its number", async () => {
    const shown = result();
    const { drawing } = await chart();
    const info = drawing.marks.bar;
    if (info === undefined) throw new Error("no bars");
    const click = itemClick(info.table, {
      markId: "bar",
      row: 1,
      series: JSON.stringify(["bar", { field: "sum_cost", value: "South" }]),
      groups: [],
    });
    const values = clickedValues(click, { result: shown, drawing });
    expect(values.map((value) => value.column)).toEqual(["created_at_month", "region", "sum_cost"]);
    expect(values[1]).toEqual({ column: "region", value: "South" });
  });

  it("draws a line for each pair", async () => {
    const { drawing, read } = await chart({}, "line");
    expect(drawing.series.map((one) => one.label)).toEqual(PAIRS);
    expect(new Set(read.runs.map((run) => run.stroke.toLowerCase()))).toEqual(
      new Set(drawing.series.map((one) => one.color.toLowerCase())),
    );
  });
});

describe("a stack to 100% with its values written", () => {
  /** Shares at two places: a third and two thirds, and one too small to write, beside one too near the whole. */
  const shares = (format?: Record<string, string>) =>
    fixtures.makeResult(
      [
        { name: "x", displayName: "X", baseType: "string" },
        { name: "series", displayName: "Series", baseType: "string" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "float",
          kind: "aggregation",
          additive: true,
          ...(format ? { display: { format } } : {}),
        },
      ],
      [
        ["A", "First", 6954.61],
        ["A", "Second", 13743.64],
        ["B", "Tiny", 0.000001],
        ["B", "Big", 9999.999999],
      ],
    );
  const settings = { x: "x", series: "series", y: ["amount"], stack: "normalized", labels: true };

  for (const type of ["bar", "row"]) {
    for (const format of [undefined, { style: "currency", currency: "EUR" }]) {
      it(`writes each ${type}'s share as its tooltip does${format ? ", whatever its column's format" : ""}`, async () => {
        const result = shares(format);
        // Herceg lists no item for an upright segment less than a pixel
        // tall, though it lists one as narrow lying down: the whole
        // examination reads the first place alone.
        const first = fixtures.makeResult(result.columns, [
          ["A", "First", 6954.61],
          ["A", "Second", 13743.64],
        ]);
        expect(faultsOf(await registry.load(type), type, first, settings)).toEqual([]);
        const drawn = await draw(type, result, settings);
        if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
        const svg = renderToSVG(
          { ...drawn.drawing.options, width: 640, height: 360 },
          { tooltip: "title" },
        );
        const written = readDrawing(svg).writings.map((writing) => writing.text);
        // A share short of the whole is written as short of it, not as 100%.
        expect(written).toEqual(expect.arrayContaining(["33.6%", "66.4%", ">99.999%"]));
        expect(written).not.toContain("0.336");
        const tooltips = [...svg.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => match[1]);
        expect(tooltips).toEqual(
          expect.arrayContaining([
            expect.stringContaining("First: 33.6% share"),
            // A share that is not zero is never written 0%.
            expect.stringContaining("Tiny: &#60;0.001% share"),
            expect.stringContaining("Big: &#62;99.999% share"),
          ]),
        );
      });
    }
  }
});
