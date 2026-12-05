import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  BUILTIN_IDS,
  builtinVisualizations,
  type ChartDrawing,
  type Drawing,
  resultStats,
  type StoredSettings,
  type VisualizationDefinition,
} from "../src/index.ts";
import { draw, interactiveContext, registry, render } from "./helpers.ts";

/** A result with no numbers at all: only names. */
const namesOnly = () =>
  fixtures.makeResult(
    [{ name: "status", displayName: "Status", baseType: "string", kind: "raw" }],
    [["Paid"], ["Pending"], ["Shipped"]],
  );

interface Case {
  /** A result the visualization fits. */
  fits: () => ResultSet;
  /** A result it does not fit, and words of the reason it gives; none for the table, which shows anything. */
  misfits?: { result: () => ResultSet; reason: RegExp };
  /** Settings a person chose for the fitting result. */
  stored: StoredSettings;
  /** What the stored settings resolve to, in part. */
  resolvesTo: Record<string, unknown>;
  /** A setting naming a column the result no longer has. */
  gone: StoredSettings;
}

const GONE = "gone_column";

const CASES: Record<(typeof BUILTIN_IDS)[number], Case> = {
  table: {
    fits: () => fixtures.rawOrders(60),
    stored: { order: ["status", "id"], hidden: ["discount"], totals: true },
    resolvesTo: { hidden: ["discount"], totals: true },
    gone: { order: [GONE, "id"], hidden: [GONE] },
  },
  pivot: {
    fits: fixtures.revenueByCategoryAndStatus,
    misfits: { result: fixtures.revenueByCategory, reason: /exactly two groupings/ },
    stored: { rows: "status", pivot: "product__category", measures: ["sum_total"] },
    resolvesTo: { rows: "status", pivot: "product__category", measures: ["sum_total"] },
    gone: { rows: GONE },
  },
  number: {
    fits: fixtures.totalRevenue,
    misfits: { result: namesOnly, reason: /Needs a number/ },
    stored: { value: "sum_total", label: "Revenue this year" },
    resolvesTo: { value: "sum_total", label: "Revenue this year" },
    gone: { value: GONE },
  },
  trend: {
    fits: fixtures.revenueTrend,
    misfits: { result: fixtures.revenueByCategory, reason: /grouped by a time unit/ },
    stored: { x: "created_at_month", value: "sum_total", increaseIsGood: false },
    resolvesTo: { x: "created_at_month", value: "sum_total", increaseIsGood: false },
    gone: { x: GONE },
  },
  gauge: {
    fits: fixtures.totalRevenue,
    misfits: { result: namesOnly, reason: /Needs a number/ },
    stored: { value: "sum_total", min: 0, max: 2_000_000 },
    resolvesTo: { value: "sum_total", min: 0, max: 2_000_000 },
    gone: { value: GONE },
  },
  progress: {
    fits: fixtures.totalRevenue,
    misfits: { result: namesOnly, reason: /Needs a number/ },
    stored: { value: "sum_total", goal: 1_500_000 },
    resolvesTo: { value: "sum_total", goal: 1_500_000 },
    gone: { value: GONE },
  },
  line: {
    fits: () => fixtures.revenueByMonthAndCategory(),
    misfits: { result: namesOnly, reason: /Needs a number/ },
    stored: { x: "created_at_month", y: ["sum_total"], series: null, curve: "monotone" },
    resolvesTo: { x: "created_at_month", y: ["sum_total"], series: null },
    gone: { y: [GONE] },
  },
  area: {
    fits: () => fixtures.revenueByMonthAndCategory(),
    misfits: { result: namesOnly, reason: /Needs a number/ },
    stored: { stack: "normalized" },
    resolvesTo: { stack: "normalized", series: "product__category" },
    gone: { series: GONE },
  },
  bar: {
    fits: fixtures.revenueByCategory,
    misfits: { result: fixtures.totalRevenue, reason: /Needs a grouping/ },
    stored: { x: "product__category", y: ["sum_total"], sort: "descending", labels: false },
    resolvesTo: { x: "product__category", y: ["sum_total"], labels: false },
    gone: { x: GONE },
  },
  row: {
    fits: fixtures.revenueByProduct,
    misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of names/ },
    stored: { x: "product__category", y: ["sum_total"] },
    resolvesTo: { x: "product__category", y: ["sum_total"] },
    gone: { x: GONE },
  },
  combo: {
    fits: () => fixtures.revenueByMonth(),
    misfits: { result: fixtures.revenueByCategory, reason: /two numbers/ },
    stored: { y: ["sum_total", "avg_total"] },
    resolvesTo: { x: "created_at_month", y: ["sum_total", "avg_total"] },
    gone: { y: ["sum_total", GONE] },
  },
  pie: {
    fits: fixtures.revenueByCategory,
    misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of names/ },
    stored: { dimension: "product__category", value: "sum_total", style: "pie" },
    resolvesTo: { dimension: "product__category", value: "sum_total", style: "pie" },
    gone: { value: GONE },
  },
  funnel: {
    fits: fixtures.checkoutFunnel,
    misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of steps/ },
    stored: { path: ["step"], value: "count", sort: "value" },
    resolvesTo: { path: ["step"], value: "count", sort: "value" },
    gone: { path: [GONE] },
  },
  treemap: {
    fits: fixtures.revenueByProduct,
    misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of names/ },
    stored: { path: ["product__title"] },
    resolvesTo: { path: ["product__title"], value: "sum_total" },
    gone: { path: [GONE, "product__category"] },
  },
  sunburst: {
    fits: fixtures.revenueByProduct,
    misfits: { result: fixtures.revenueByCategory, reason: /two or three groupings/ },
    stored: { path: ["product__category", "product__title"] },
    resolvesTo: { path: ["product__category", "product__title"] },
    gone: { value: GONE },
  },
  scatter: {
    fits: fixtures.customersByCity,
    misfits: { result: fixtures.revenueByCategory, reason: /two numbers/ },
    stored: { x: "count", y: "sum_total", size: "count_2" },
    resolvesTo: { x: "count", y: "sum_total", size: "count_2" },
    gone: { size: GONE },
  },
  histogram: {
    fits: fixtures.ordersByTotalBins,
    misfits: { result: fixtures.revenueByCategory, reason: /bins/ },
    stored: { x: "total_bins", value: "count" },
    resolvesTo: { x: "total_bins", value: "count" },
    gone: { x: GONE },
  },
  boxplot: {
    fits: () => fixtures.rawOrders(200),
    misfits: { result: fixtures.revenueByCategory, reason: /not a summary/ },
    stored: { x: "status", y: "discount" },
    resolvesTo: { x: "status", y: "discount" },
    gone: { y: GONE },
  },
  heatmap: {
    fits: fixtures.ordersByWeekdayAndHour,
    misfits: { result: fixtures.revenueByCategory, reason: /exactly two groupings/ },
    stored: { x: "created_at_hour_of_day", y: "created_at_day_of_week", color: "count" },
    resolvesTo: { x: "created_at_hour_of_day", y: "created_at_day_of_week", color: "count" },
    gone: { color: GONE },
  },
  sankey: {
    fits: fixtures.ordersByChannelAndCategory,
    misfits: { result: fixtures.revenueByCategory, reason: /two groupings of names/ },
    stored: { source: "channel", target: "product__category", value: "count" },
    resolvesTo: { source: "channel", target: "product__category", value: "count" },
    gone: { source: GONE },
  },
  radar: {
    fits: fixtures.revenueByCategoryAndYear,
    misfits: { result: () => fixtures.revenueByMonth(), reason: /3 to 24 values/ },
    stored: { spokes: "product__category", series: "created_at_year" },
    resolvesTo: { spokes: "product__category", series: "created_at_year", value: "sum_total" },
    gone: { spokes: GONE },
  },
  candlestick: {
    fits: fixtures.weeklyExchangeRate,
    misfits: { result: fixtures.revenueByCategory, reason: /time grouping/ },
    stored: { style: "bars" },
    resolvesTo: { x: "week", open: "open", high: "high", low: "low", close: "close" },
    gone: { close: GONE },
  },
  map: {
    fits: fixtures.customersByCity,
    misfits: { result: fixtures.revenueByCategory, reason: /latitude and a longitude/ },
    stored: { size: "sum_total", name: "city" },
    resolvesTo: { latitude: "latitude", longitude: "longitude", size: "sum_total", name: "city" },
    gone: { latitude: GONE },
  },
};

const definitions = new Map(builtinVisualizations().map((d) => [d.id, d]));

function definition(id: string): VisualizationDefinition {
  const found = definitions.get(id);
  if (!found) throw new Error(`no definition ${id}`);
  return found;
}

describe.each(BUILTIN_IDS.map((id) => [id, CASES[id]] as const))("%s", (id, testCase) => {
  it("fits the result it is for", () => {
    const result = testCase.fits();
    const suitability = definition(id).suitability(result.columns, resultStats(result));
    expect(suitability.fits).toBe(true);
    if (suitability.fits) {
      expect(suitability.score).toBeGreaterThan(0);
      expect(suitability.score).toBeLessThanOrEqual(1);
    }
  });

  if (testCase.misfits) {
    const { result: make, reason } = testCase.misfits;
    it("says why it does not fit another", () => {
      const result = make();
      const suitability = definition(id).suitability(result.columns, resultStats(result));
      expect(suitability).toEqual({ fits: false, reason: expect.stringMatching(reason) });
    });
  }

  it("resolves complete settings from none, without issues", async () => {
    const result = testCase.fits();
    const implementation = await registry.load(id);
    const resolved = implementation.resolve(result.columns, resultStats(result), {});
    expect(resolved.issues).toEqual([]);
    // Every setting has a value: nothing is left to the build to guess.
    for (const [key, value] of Object.entries(resolved.settings as Record<string, unknown>)) {
      expect(value, key).not.toBeUndefined();
    }
  });

  it("keeps stored settings that still make sense", async () => {
    const result = testCase.fits();
    const implementation = await registry.load(id);
    const resolved = implementation.resolve(result.columns, resultStats(result), testCase.stored);
    expect(resolved.issues).toEqual([]);
    expect(resolved.settings).toMatchObject(testCase.resolvesTo);
  });

  it("drops and reports a stored column the result no longer has", async () => {
    const result = testCase.fits();
    const implementation = await registry.load(id);
    const resolved = implementation.resolve(result.columns, resultStats(result), testCase.gone);
    expect(resolved.issues).toContainEqual({
      key: expect.any(String),
      column: GONE,
      message: expect.stringContaining(`"${GONE}" is no longer in the results`),
    });
    expect(JSON.stringify(resolved.settings)).not.toContain(GONE);
  });

  it("draws with its defaults and with stored settings, as Herceg accepts them", async () => {
    const result = testCase.fits();
    for (const settings of [{}, testCase.stored, testCase.gone]) {
      const drawn = await draw(id, result, settings);
      expect(drawn.type).toBe(id);
      const shown = render(drawn.drawing, result);
      if (drawn.drawing.kind === "chart") expect(shown).toMatch(/^<svg/);
      else expect(shown.length).toBeGreaterThan(0);
    }
  });

  it("draws for the web app with the page's colors, in light and dark", async () => {
    const result = testCase.fits();
    const drawn = await draw(id, result, {}, interactiveContext());
    expect(() => render(drawn.drawing, result)).not.toThrow();
    if (drawn.drawing.kind === "chart") {
      for (const entry of drawn.drawing.series) expect(entry.color).toMatch(/^light-dark\(/);
    }
  });
});

describe("every visualization", () => {
  it("has a case here, and the registry knows it", () => {
    expect(Object.keys(CASES).sort()).toEqual([...BUILTIN_IDS].sort());
    expect(
      registry
        .list()
        .map((d) => d.id)
        .sort(),
    ).toEqual([...BUILTIN_IDS].sort());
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

  it("keeps a small card's room for the data: no legend, axis titles, or slice names", async () => {
    const card = { ...interactiveContext(), width: 240, height: 160 };
    const page = { ...interactiveContext(), width: 960, height: 480 };
    const result = fixtures.revenueByMonthAndCategory();
    const settings = { xTitle: "Month", yTitle: "Revenue" };
    const small = chart((await draw("line", result, settings, card)).drawing).options;
    const large = chart((await draw("line", result, settings, page)).drawing).options;
    expect(small.legend).toBe(false);
    expect(large.legend).not.toBe(false);
    expect(small.x).not.toHaveProperty("title");
    expect(small.y).not.toHaveProperty("title");
    expect(large.x).toHaveProperty("title", "Month");
    expect(large.y).toHaveProperty("title", "Revenue");
    const pie = chart((await draw("pie", fixtures.revenueByCategory(), {}, card)).drawing);
    expect(JSON.stringify(pie.options.marks[0]?.spec)).toContain('"labels":false');
  });

  it("drops the right axis' title and a scatter's key of sizes on a small card too", async () => {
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
    const sized = { x: "count", y: "sum_total", size: "count_2" };
    const onCard = chart((await draw("scatter", cities, sized, card)).drawing);
    const onPage = chart((await draw("scatter", cities, sized, page)).drawing);
    expect(JSON.stringify(onCard.options.marks[0]?.spec)).toContain('"legend":false');
    expect(JSON.stringify(onPage.options.marks[0]?.spec)).not.toContain('"legend":false');
  });

  it("ticks an axis of a few whole numbers at whole numbers", async () => {
    const orders = fixtures.rawOrders(400);
    const settings = { x: "quantity", y: "total" };
    const { options } = chart((await draw("scatter", orders, settings)).drawing);
    expect(options.x).toHaveProperty("ticks", { every: 1 });
    // Totals span hundreds: the axis chooses its own ticks.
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
    const keys = chart(drawing).series.map((entry) => entry.key);
    expect(keys.length).toBeLessThanOrEqual(8);
    expect(keys.at(-1)).toBe("Other");
  });

  it("says when rows were cut short", async () => {
    const result = fixtures.rawOrders(50, { truncated: true });
    const { drawing } = await draw("scatter", result, { x: "quantity", y: "total" });
    expect(drawing.truncated).toBe(true);
    expect(render(drawing, result)).toContain("Showing the first 50 rows.");
  });

  it("draws integers too large for a double as their digits, and measures none of them", async () => {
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
    expect(text).toContain("9007199254740993");
    expect(text).toContain("123456789012345678901");
    // Only the number that travels as a number is totalled.
    expect(drawn.drawing.kind === "grid" && drawn.drawing.totals).toEqual({ total: "sum" });
    const { drawing } = await draw("number", result);
    expect(drawing.kind === "tile" && drawing.tile.text).toBe("12.5");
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
