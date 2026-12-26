import { readdirSync } from "node:fs";
import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  accepts,
  BUILTIN_IDS,
  type ChartDrawing,
  type Drawing,
  family,
  isAdditive,
} from "../src/index.ts";
import { OTHER } from "../src/visualizations/pie/implementation.ts";
import { draw, interactiveContext, registry, render } from "./helpers.ts";

describe("every built-in visualization", () => {
  it("is registered, and has its own test file of the conformance tests", () => {
    expect(registry.list().map((definition) => definition.id)).toEqual([...BUILTIN_IDS]);
    const tested = readdirSync(new URL("./visualizations/", import.meta.url))
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => name.replace(/\.test\.ts$/, ""));
    expect(tested.sort()).toEqual([...BUILTIN_IDS].sort());
  });
});

/** The chart drawing of a draw, failing the test for any other kind. */
function chart(drawing: Drawing): ChartDrawing {
  if (drawing.kind !== "chart") throw new Error(`drew a ${drawing.kind}, not a chart`);
  return drawing;
}

describe("defaults people would choose", () => {
  it("splits revenue by month into a line per category", async () => {
    const { drawing, settings } = await draw("line", fixtures.revenueByMonthAndCategory());
    expect(settings).toMatchObject({ x: "created_at_month", series: "product__category" });
    expect(
      chart(drawing)
        .series.map((entry) => entry.key)
        .sort(),
    ).toEqual([...fixtures.CATEGORIES].sort());
  });

  it("draws products within their categories as a bar per product, colored by category", async () => {
    for (const type of ["bar", "row"]) {
      const { drawing, settings } = await draw(type, fixtures.revenueByProduct());
      expect(settings).toMatchObject({ x: "product__title", series: "product__category" });
      const keys = chart(drawing).series.map((entry) => entry.key);
      expect(keys.sort()).toEqual([...fixtures.CATEGORIES].sort());
    }
  });

  it("colors a single series with the palette's first color, not by category", async () => {
    const { drawing } = await draw("bar", fixtures.revenueByCategory());
    const { series } = chart(drawing);
    expect(series).toHaveLength(1);
    expect(series[0]?.key).toBe("sum_total");
  });

  it("keeps a small card's room for the data: no axis titles or slice names, a legend that wraps", async () => {
    const card = { ...interactiveContext(), width: 240, height: 160 };
    const page = { ...interactiveContext(), width: 960, height: 480 };
    const result = fixtures.revenueByMonthAndCategory();
    const settings = { xTitle: "Month", yTitle: "Revenue" };
    const smallDrawing = chart((await draw("line", result, settings, card)).drawing);
    const small = smallDrawing.options;
    const large = chart((await draw("line", result, settings, page)).drawing).options;
    // Several series are named: the legend stays where it takes no more than its share,
    // its names wrapped or shortened; where it would take more, it is left out, and said.
    expect(small.legend).toBe(false);
    expect(smallDrawing.issues?.map((issue) => issue.message)).toContain(
      "5 series are drawn with no legend, for want of room to name them; point at one to see its name.",
    );
    expect(large.legend).toEqual({ place: { side: "top" }, maxShare: 3 / 4 });
    expect(small.x).not.toHaveProperty("title");
    expect(small.y).not.toHaveProperty("title");
    expect(large.x).toHaveProperty("title", "Month");
    expect(large.y).toHaveProperty("title", "Revenue");
    const pie = chart((await draw("pie", fixtures.revenueByCategory(), {}, card)).drawing);
    expect(JSON.stringify(pie.options.marks[0]?.spec)).toContain('"labels":false');
  });

  it("drops the right axis' title and a key of sizes, not of colors, on a small card too", async () => {
    const card = { ...interactiveContext(), width: 240, height: 160 };
    const page = { ...interactiveContext(), width: 960, height: 480 };
    const combo = { y: ["sum_total", "count"] };
    const months = fixtures.revenueByMonth();
    const small = chart((await draw("combo", months, combo, card)).drawing).options;
    const large = chart((await draw("combo", months, combo, page)).drawing).options;
    expect(small.yRight).toBeDefined();
    expect(small.yRight).not.toHaveProperty("title");
    expect(large.yRight).toHaveProperty("title", "Count");
    const cities = fixtures.customersByCity();
    const sized = { x: "count", y: "sum_total", size: "count_2", color: "city" };
    // On a phone's card, where the colors' legend takes less than a third.
    const phone = { ...interactiveContext(), width: 343, height: 260 };
    const onCard = chart((await draw("scatter", cities, sized, phone)).drawing);
    const onPage = chart((await draw("scatter", cities, sized, page)).drawing);
    expect(onCard.options.legend).toMatchObject({
      exclude: [{ mark: "points", channel: "size" }],
    });
    expect(onPage.options.legend).not.toHaveProperty("exclude");
    // A map on a phone keeps its colors' names and leaves its key of sizes out alone.
    const placed = { color: "city", size: "count" };
    const onPhone = chart((await draw("map", cities, placed, phone)).drawing);
    expect(onPhone.options.legend).toMatchObject({
      exclude: [{ mark: "points", channel: "size" }],
    });
    // Sizes with no colors are named by their key on a page, and by none on a small card.
    const sizes = { size: "count" };
    expect(chart((await draw("map", cities, sizes, page)).drawing).options.legend).toMatchObject({
      place: { side: "top" },
    });
    expect(chart((await draw("map", cities, sizes, phone)).drawing).options.legend).toBe(false);
    expect(
      chart(
        (await draw("scatter", cities, { x: "count", y: "sum_total", size: "count_2" }, page))
          .drawing,
      ).options.legend,
    ).toMatchObject({ place: { side: "top" } });
  });

  it("ticks an axis of a few whole numbers at whole numbers", async () => {
    const orders = fixtures.rawOrders(400);
    const settings = { x: "quantity", y: "total" };
    const { options } = chart((await draw("scatter", orders, settings)).drawing);
    // Quantities are whole: no tick between whole numbers.
    expect(options.x).toHaveProperty("ticks", { finest: 1 });
    // Totals are amounts to the cent: the axis chooses its own ticks.
    expect(options.y).not.toHaveProperty("ticks");
  });

  it("splits a line by another grouping however many values it has, rather than zigzag", async () => {
    const months = fixtures.periods({ year: 2025, month: 1 }, 6, "month");
    const rows = months.flatMap((month) =>
      Array.from({ length: 30 }, (_, store) => [month, `Store ${store}`, 100 + store]),
    );
    const result = fixtures.makeResult(
      [
        { name: "month", baseType: "datetime", unit: "month" },
        { name: "store", baseType: "string" },
        { name: "sum_total", baseType: "float", kind: "aggregation", additive: true },
      ],
      rows,
    );
    const { settings, drawing } = await draw("line", result);
    expect(settings).toMatchObject({ x: "month", series: "store" });
    expect(chart(drawing).series).toHaveLength(30);
  });

  it("totals only the columns that add up", async () => {
    const result = fixtures.revenueByMonth();
    const { drawing } = await draw("table", result, { totals: true });
    expect(drawing.kind).toBe("grid");
    if (drawing.kind !== "grid") return;
    expect(drawing.totals).toEqual({ sum_total: "sum", count: "sum" });
  });

  it("gathers a pie's smallest slices into Other", async () => {
    const { drawing } = await draw("pie", fixtures.revenueByProduct(), {
      dimension: "product__title",
    });
    const series = chart(drawing).series;
    expect(series.length).toBeLessThanOrEqual(8);
    // Keyed apart from a real "Other", and named "Other".
    expect(series.at(-1)).toMatchObject({ key: OTHER, label: "Other" });
  });

  it("says when rows were cut short", async () => {
    const result = fixtures.rawOrders(50, { truncated: true });
    const { drawing } = await draw("scatter", result, { x: "quantity", y: "total" });
    expect(drawing.truncated).toBe(true);
    expect(render(drawing, result)).toContain("Showing the first 50 rows.");
  });

  it("draws integers too large for a double as their digits, and measures those that are measures", async () => {
    const result = fixtures.makeResult(
      [
        {
          name: "id",
          displayName: "ID",
          baseType: "integer",
          kind: "raw",
          role: "dimension",
          semanticType: "key",
          encoding: "string",
        },
        { name: "balance", baseType: "integer", kind: "raw", role: "measure", encoding: "string" },
        { name: "total", baseType: "float", kind: "raw", role: "measure" },
      ],
      [
        ["9007199254740993", "123456789012345678901", 12.5],
        ["9007199254740995", "1", 3],
      ],
    );
    const drawn = await draw("auto", result, { totals: true });
    expect(drawn.type).toBe("table");
    const text = render(drawn.drawing, result);
    // A key is written without grouping, digit for digit; a measure in its format.
    expect(text).toContain("9007199254740993");
    expect(text).toContain("9007199254740995");
    expect(text).toContain("123,456,789,012,345,678,901");
    // Every measure that adds up is totalled, however it travels.
    expect(drawn.drawing.kind === "grid" && drawn.drawing.totals).toEqual({
      balance: "sum",
      total: "sum",
    });
    const { drawing } = await draw("number", result, { value: "balance", compact: false });
    expect(drawing.kind === "tile" && drawing.tile.text).toBe("123,456,789,012,345,678,901");
  });

  it("refuses to draw what the result cannot be drawn as, in words", async () => {
    await expect(draw("map", fixtures.revenueByCategory())).rejects.toThrow(/latitude/);
  });
});

describe("a grouping named like a CSS color", () => {
  /** `result` with its column `from` renamed `to`. */
  const renamed = (result: ResultSet, from: string, to: string): ResultSet => ({
    ...result,
    runId: `${result.runId}-${to}`,
    columns: result.columns.map((column) =>
      column.name === from ? { ...column, name: to } : column,
    ),
  });
  const byMonth = () => renamed(fixtures.revenueByMonthAndCategory(), "product__category", "tan");
  const orders = () => renamed(fixtures.rawOrders(200), "product__category", "tan");

  it.each([
    ["line", byMonth, { series: "tan" }],
    ["area", byMonth, { series: "tan" }],
    ["bar", byMonth, { series: "tan" }],
    // Each product once: bars colored by their category, not split.
    ["row", () => renamed(fixtures.revenueByProduct(), "product__category", "tan"), {}],
    ["scatter", orders, { x: "quantity", y: "total", color: "tan" }],
  ] as const)("%s draws its series", async (type, result, settings) => {
    const data = result();
    const drawn = await draw(type, data, settings);
    expect(drawn.drawing.kind).toBe("chart");
    if (drawn.drawing.kind !== "chart") return;
    expect(drawn.drawing.series.map((entry) => entry.key).length).toBeGreaterThan(1);
    expect(() => render(drawn.drawing, data)).not.toThrow();
  });

  it("box plot draws a box for each of its categories", async () => {
    const data = orders();
    const drawn = await draw("boxplot", data, { x: "tan", y: "total" });
    expect(() => render(drawn.drawing, data)).not.toThrow();
  });
});

describe("a picker", () => {
  it("does not offer a key where its chart refuses one: a scatter's numbers, a box plot's columns, a table's bars", async () => {
    const result = fixtures.rawOrders(20);
    const id = result.columns.find((column) => column.name === "id");
    if (id === undefined) throw new Error("rawOrders has an id");
    const pickers: Record<string, readonly string[] | undefined> = {
      scatter: undefined,
      boxplot: undefined,
      violin: undefined,
      density: undefined,
      table: ["bars"],
    };
    for (const [type, only] of Object.entries(pickers)) {
      const { panel } = await registry.load(type);
      for (const section of panel.sections) {
        for (const control of section.controls) {
          if (control.kind !== "column" || (only && !only.includes(control.key))) continue;
          const facts = {
            role: id.role,
            family: family(id),
            semanticType: id.semanticType,
            additive: isAdditive(id),
          };
          expect(accepts(control.accepts, facts), `${type} ${control.label}`).toBe(false);
          // And a key it does not offer is one it refuses.
          const stored = { [control.key]: control.max === 1 ? "id" : ["id"] };
          await expect(draw(type, result, stored), control.label).rejects.toThrow(
            /can no longer be used there/,
          );
        }
      }
    }
  });
});
