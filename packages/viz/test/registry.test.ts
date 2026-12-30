import { type ResultColumn, type ResultSet, typeFamily } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type Drawing,
  drawWith,
  fit,
  GROUPS,
  misfit,
  PALETTE_SIZE,
  PREFERRED,
  preferring,
  resultKind,
  resultStats,
  VISUALIZATION_GROUPS,
  type VisualizationDefinition,
  type VizColumn,
} from "../src/index.ts";
import { draw, interactiveContext, registry, render, staticContext } from "./helpers.ts";
import { reported } from "./omissions.ts";

const auto = (result: ResultSet) => registry.automatic(result.columns, resultStats(result));

describe("the automatic choice", () => {
  it.each([
    ["rows", () => fixtures.rawOrders(30), "table"],
    ["one number", fixtures.totalRevenue, "number"],
    ["a number by month", () => fixtures.revenueByMonth(), "line"],
    ["a number by month and category", () => fixtures.revenueByMonthAndCategory(), "line"],
    ["a number by category", fixtures.revenueByCategory, "bar"],
    ["a number by status", fixtures.ordersByStatus, "bar"],
    ["products within their categories", fixtures.revenueByProduct, "row"],
    ["a number by bins", fixtures.ordersByTotalBins, "histogram"],
    ["places", fixtures.customersByCity, "map"],
    ["two groupings of names and two numbers", fixtures.revenueByCategoryAndStatus, "pivot"],
  ] as const)("draws %s as a %s", (_, make, expected) => {
    expect(auto(make())).toBe(expected);
  });

  it("draws a result with many names as rows", () => {
    const rows = Array.from({ length: 40 }, (_, index) => [`Product ${index}`, index * 10]);
    const result = fixtures.makeResult(
      [
        { name: "title", baseType: "string" },
        { name: "count", baseType: "integer", kind: "aggregation" },
      ],
      rows,
    );
    expect(auto(result)).toBe("row");
  });

  /** The result as a query written by hand gives it: columns that do not say what made them. */
  const byHand = (result: ResultSet): ResultSet => ({
    ...result,
    columns: result.columns.map(
      ({ name, displayName, baseType, encoding }): ResultColumn => ({
        name,
        reportedName: name,
        displayName,
        baseType,
        encoding,
        kind: "raw",
        role: typeFamily(baseType) === "number" ? "measure" : "dimension",
      }),
    ),
  });

  const name = { name: "name", baseType: "string" } as const;
  const day = { name: "day", baseType: "date" } as const;
  const at = { name: "at", baseType: "datetime" } as const;
  const number = (called: string) => ({ name: called, baseType: "float" }) as const;
  const [amount, goal] = [number("amount"), number("goal")];
  const rowsOf = (count: number, row: (index: number) => (string | number | null)[]) =>
    Array.from({ length: count }, (_, index) => row(index));
  const DAY = 86_400_000;
  /** A palette's worth of numbers of one size, or one more. */
  const many = (count: number) => [
    [name, ...rowsOf(count, (i) => [`n${i}`]).map(([each]) => number(String(each)))],
    rowsOf(3, (i) => [`Name ${i}`, ...rowsOf(count, (j) => [i + j + 1]).flat()]),
  ];
  type Written = readonly (readonly unknown[])[];
  const written = ([columns, rows]: Written) =>
    byHand(fixtures.makeResult(...([columns, rows] as Parameters<typeof fixtures.makeResult>)));

  it.each([
    ["one number", "number", [[amount], [[42]]]],
    ["few names", "bar", [[name, amount], rowsOf(12, (i) => [`Name ${i}`, i - 6])]],
    [
      "names, one of them missing",
      "bar",
      [
        [name, amount],
        [
          ["A", 1],
          ["", 2],
          [null, 3],
        ],
      ],
    ],
    ["60 names", "row", [[name, amount], rowsOf(60, (i) => [`Name ${i}`, i])]],
    ["numbers of one size", "bar", [[name, amount, goal], rowsOf(5, (i) => [`Name ${i}`, i, 9])]],
    ["a number for each color", "bar", many(PALETTE_SIZE)],
    ["days", "line", [[day, amount], rowsOf(400, (i) => [i * DAY, i - 6])]],
    ["hours", "line", [[at, amount], rowsOf(48, (i) => [(i * DAY) / 24, i])]],
    [
      "days, numbers of two sizes",
      "line",
      [[day, amount, goal], rowsOf(30, (i) => [i * DAY, i, i * 900])],
    ],
  ] as [string, string, Written][])(
    "draws %s written by hand as a %s, which leaves nothing out",
    async (_, type, rows) => {
      const result = written(rows);
      expect(auto(result)).toBe(type);
      for (const width of [640, 330]) {
        const drawn = await draw(type, result, {}, { ...staticContext(), width });
        expect(drawn.notices).toEqual([]);
        if (drawn.drawing.kind !== "chart") continue;
        const { report } = reported(drawn.drawing, { width, height: 360 });
        expect(report?.marks.flatMap((mark) => mark.omissions)).toEqual([]);
      }
    },
  );

  it.each([
    ["more names than a chart reads well", [[name, amount], rowsOf(61, (i) => [`Name ${i}`, i])]],
    ["names that come back", [[name, amount], rowsOf(12, (i) => [`Name ${i % 3}`, i])]],
    [
      "two groupings",
      [
        [name, { name: "team", baseType: "string" }, amount],
        rowsOf(12, (i) => [`Name ${i % 3}`, `Team ${i % 4}`, i]),
      ],
    ],
    [
      "periods of several groups",
      [[day, name, amount], rowsOf(24, (i) => [(i >> 1) * DAY, `Name ${i % 2}`, i])],
    ],
    [
      "places",
      [[name, number("lat"), number("lon")], rowsOf(3, (i) => [`City ${i}`, 45 + i, 16 + i])],
    ],
    ["things with a key", [[name, number("customer_id")], rowsOf(5, (i) => [`Name ${i}`, i + 1])]],
    [
      "more names than a chart reads well, one of them missing",
      [[name, amount], rowsOf(61, (i) => [i === 0 ? null : `Name ${i}`, i])],
    ],
    ["moments", [[at, amount], rowsOf(20, (i) => [1_700_000_000_000 + i * 7_919_000, i])]],
    [
      "moments, the first and the last of them whole minutes",
      [
        [at, amount],
        [
          [0, 1],
          [31_000, 2],
          [60_000, 3],
        ],
      ],
    ],
    [
      "a period with no date",
      [
        [day, amount],
        [
          [0, 1],
          [DAY, 2],
          [null, 3],
        ],
      ],
    ],
    [
      "a missing number",
      [
        [name, amount],
        [
          ["A", 1],
          ["B", null],
        ],
      ],
    ],
    ["no number", [[amount], [[null]]]],
    [
      "an infinite number",
      [
        [name, amount],
        [
          ["A", 1],
          ["B", Number.POSITIVE_INFINITY],
        ],
      ],
    ],
    ["bars of two sizes", [[name, amount, goal], rowsOf(5, (i) => [`Name ${i}`, i + 1, 900])]],
    [
      "lines of three sizes",
      [[day, amount, goal, number("total")], rowsOf(5, (i) => [i * DAY, 1, 90, 9000])],
    ],
    ["more numbers than colors", many(PALETTE_SIZE + 1)],
  ] as [string, Written][])("keeps rows written by hand a table: %s", (_, rows) => {
    const result = written(rows);
    expect(auto(result)).toBe("table");
    // Nor is it called anything a visualization from outside could ask to draw as a summary.
    expect(["rows", "other"]).toContain(resultKind(result.columns, resultStats(result)));
  });

  it("keeps an answer to a query written by hand a table when it is cut short", () => {
    const result = byHand(fixtures.revenueByCategory());
    expect(auto(result)).toBe("bar");
    expect(auto({ ...result, truncated: true })).toBe("table");
  });

  it("keeps a question's own rows a table, however few and different", () => {
    const { columns, ...rest } = byHand(fixtures.revenueByCategory());
    const own = columns.map(({ reportedName: _, ...column }) => column);
    expect(auto({ ...rest, columns: own })).toBe("table");
  });

  it("only chooses what fits", () => {
    for (const make of [
      () => fixtures.rawOrders(30),
      fixtures.totalRevenue,
      () => fixtures.revenueByMonth(),
      fixtures.revenueByCategory,
      fixtures.ordersByTotalBins,
      fixtures.customersByCity,
      fixtures.revenueByCategoryAndStatus,
    ]) {
      const result = make();
      const chosen = registry.get(auto(result) ?? "");
      expect(chosen?.suitability(result.columns, resultStats(result)).fits).toBe(true);
    }
  });

  it("is asked for by one built-in visualization at most, for any result", () => {
    for (const make of [
      () => fixtures.rawOrders(30),
      fixtures.totalRevenue,
      () => fixtures.revenueByMonth(),
      () => fixtures.revenueByMonthAndCategory(),
      fixtures.revenueByCategory,
      fixtures.revenueByProduct,
      fixtures.ordersByTotalBins,
      fixtures.customersByCity,
      fixtures.revenueByCategoryAndStatus,
      fixtures.ordersByWeekdayAndHour,
    ]) {
      const result = make();
      const asking = registry
        .ranked(result.columns, resultStats(result))
        .filter((entry) => entry.suitability.fits && entry.suitability.automatic === PREFERRED);
      expect(asking.length).toBeLessThanOrEqual(1);
    }
  });

  /** A dot plot of names, from outside, asking to draw a few names at `strength`. */
  const dots = (strength: number, fits = true): VisualizationDefinition => ({
    id: "dots",
    name: "Dots",
    icon: [],
    group: { id: "own", label: "Own" },
    suitability: (columns: readonly VizColumn[], stats) =>
      fits
        ? preferring(fit(0.2), ["few-names"], columns, stats, strength)
        : misfit("Needs nothing it has."),
    load: async () => {
      throw new Error("not drawn here");
    },
  });

  it("is a ranking over the registry: a visualization from outside can ask to be chosen", () => {
    const result = fixtures.revenueByCategory();
    const stats = resultStats(result);
    const stronger = createVisualizationRegistry([...builtinVisualizations(), dots(0.95)]);
    expect(stronger.automatic(result.columns, stats)).toBe("dots");
    // Asking less strongly than the built-in one, or for another kind of result, it is not.
    const weaker = createVisualizationRegistry([...builtinVisualizations(), dots(0.5)]);
    expect(weaker.automatic(result.columns, stats)).toBe("bar");
    const byMonth = fixtures.revenueByMonth();
    expect(stronger.automatic(byMonth.columns, resultStats(byMonth))).toBe("line");
  });

  it("never chooses what does not fit, and falls back to the best fit where none asks", () => {
    const result = fixtures.revenueByCategory();
    const stats = resultStats(result);
    const misfitting = createVisualizationRegistry([...builtinVisualizations(), dots(1, false)]);
    expect(misfitting.automatic(result.columns, stats)).toBe("bar");
    const own = createVisualizationRegistry([
      { ...dots(0), id: "plain", suitability: () => fit(0.3) },
      { ...dots(0), id: "better", suitability: () => fit(0.6) },
    ]);
    expect(own.automatic(result.columns, stats)).toBe("better");
    expect(createVisualizationRegistry().automatic(result.columns, stats)).toBeUndefined();
  });
});

describe("the registry", () => {
  it("ranks the visualizations that fit first, best first, then the rest with reasons", () => {
    const result = fixtures.revenueByMonth();
    const ranked = registry.ranked(result.columns, resultStats(result));
    expect(ranked).toHaveLength(builtinVisualizations().length);
    const fitting = ranked.filter((entry) => entry.suitability.fits);
    const scores = fitting.map((entry) => (entry.suitability.fits ? entry.suitability.score : 0));
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(fitting[0]?.definition.id).toBe("line");
    for (const entry of ranked.slice(fitting.length)) {
      expect(entry.suitability.fits).toBe(false);
      if (!entry.suitability.fits) expect(entry.suitability.reason).toMatch(/^Needs /);
    }
  });

  it("takes a visualization that throws as it is asked for one that does not fit, and no other", () => {
    const table = registry.get("table");
    if (table === undefined) throw new Error("No table");
    const throws = (): never => {
      throw new Error("internal");
    };
    const broken = { ...table, id: "broken", suitability: throws };
    const own = createVisualizationRegistry([broken, ...registry.list()]);
    const result = fixtures.revenueByCategory();
    const stats = resultStats(result);
    const ranked = own.ranked(result.columns, stats);
    const others = ranked.filter((entry) => entry.definition.id !== "broken");
    expect(others).toEqual(registry.ranked(result.columns, stats));
    expect(ranked.find((entry) => entry.definition.id === "broken")?.suitability).toEqual({
      fits: false,
      reason: expect.stringMatching(/./),
    });
    expect(own.automatic(result.columns, stats)).toBe(registry.automatic(result.columns, stats));
  });

  it("refuses a second visualization of the same id, and the id auto", () => {
    const own = createVisualizationRegistry();
    const [table] = builtinVisualizations();
    if (!table) throw new Error("no definitions");
    own.register(table);
    expect(() => own.register(table)).toThrow(/already/);
    expect(() => own.register({ ...table, id: "auto" })).toThrow(/auto/);
  });

  it("takes a plugin's visualization, loaded when first used", async () => {
    let loads = 0;
    const plugin: VisualizationDefinition = {
      id: "plugin-bullet",
      name: "Bullet",
      icon: [["rect", { x: "4", y: "10", width: "16", height: "4" }]],
      group: GROUPS.numbers,
      suitability: () => ({ fits: true, score: 0.2 }),
      load: async () => {
        loads += 1;
        const bar = await registry.load("bar");
        return bar;
      },
    };
    const own = createVisualizationRegistry([plugin]);
    expect(own.get("plugin-bullet")?.name).toBe("Bullet");
    await own.load("plugin-bullet");
    await own.load("plugin-bullet");
    expect(loads).toBe(1);
    await expect(own.load("missing")).rejects.toThrow(/missing/);
  });

  it("takes a visualization that throws as it is loaded for one that failed to, and tries again", async () => {
    const table = registry.get("table");
    if (table === undefined) throw new Error("No table");
    let loads = 0;
    const load = (): never => {
      loads += 1;
      throw new Error("internal");
    };
    const own = createVisualizationRegistry([{ ...table, id: "broken", load }]);
    await expect(own.load("broken")).rejects.toThrow("internal");
    await expect(own.load("broken")).rejects.toThrow("internal");
    expect(loads).toBe(2);
  });

  it("are each in one of the picker's built-in groups, with a name and an icon", () => {
    const groups = new Set(VISUALIZATION_GROUPS);
    for (const definition of builtinVisualizations()) {
      expect(groups.has(definition.group), definition.id).toBe(true);
      expect(definition.name.length, definition.id).toBeGreaterThan(0);
      expect(definition.icon.length, definition.id).toBeGreaterThan(0);
    }
  });
});

function tile(drawing: Drawing) {
  if (drawing.kind !== "tile") throw new Error(`drew a ${drawing.kind}, not a tile`);
  return drawing.tile;
}

describe("drawVisualization", () => {
  it("draws auto as the automatic choice and says which it drew", async () => {
    const drawn = await draw("auto", fixtures.revenueByCategory());
    expect(drawn.type).toBe("bar");
    expect(drawn.drawing.kind).toBe("chart");
  });

  it("reports a stored column setting naming a column that is gone", async () => {
    const drawn = await draw("bar", fixtures.revenueByCategory(), {
      columns: { gone: { title: "Gone" }, sum_total: { title: "Revenue" } },
    });
    expect(drawn.issues).toContainEqual(
      expect.objectContaining({ key: "columns", column: "gone" }),
    );
    expect(render(drawn.drawing, fixtures.revenueByCategory())).toContain("Revenue");
  });

  it("writes a number tile in full and short", async () => {
    const { drawing } = await draw("number", fixtures.totalRevenue());
    expect(tile(drawing)).toMatchObject({
      type: "number",
      label: "Sum of Total",
      value: 1_368_253.1,
      text: "1,368,253.10",
      compact: "1.4M",
    });
  });

  it("compares the last period with the one before", async () => {
    const result = fixtures.revenueTrend();
    const { drawing } = await draw("trend", result);
    const trend = tile(drawing);
    if (trend.type !== "trend") throw new Error("not a trend");
    expect(trend.period).toBe("Nov 2026");
    expect(trend.previousPeriod).toBe("Oct 2026");
    expect(trend.value).not.toBeNull();
    expect(trend.previous).not.toBeNull();
    const change = ((trend.value ?? 0) - (trend.previous ?? 0)) / (trend.previous ?? 1);
    expect(trend.change).toBeCloseTo(change);
    expect(trend.direction).toBe(change > 0 ? "up" : "down");
    expect(trend.good).toBe(change > 0);
    expect(trend.sparkline).not.toBeNull();
  });

  it("shows progress against a goal", async () => {
    const { drawing } = await draw("progress", fixtures.totalRevenue(), { goal: 2_000_000 });
    const progress = tile(drawing);
    if (progress.type !== "progress") throw new Error("not progress");
    expect(progress.share).toBeCloseTo(1_368_253.1 / 2_000_000);
    expect(progress.goalText).toBe("2,000,000.00");
  });

  it("totals a table's columns that add up", async () => {
    const result = fixtures.revenueByCategory();
    const { drawing } = await draw("table", result, { totals: true });
    const lines = render(drawing, result).split("\n");
    expect(lines[0]).toBe("Product → Category | Sum of Total");
    expect(lines.at(-1)).toContain("1,368,253.10");
  });

  it("crosses a pivot's groupings with totals when its measures add up", async () => {
    const result = fixtures.revenueByCategoryAndStatus();
    const { drawing, issues } = await draw("pivot", result, { measures: ["count"] });
    expect(issues).toEqual([]);
    expect(drawing.kind).toBe("pivot");
    if (drawing.kind !== "pivot") return;
    expect(drawing.totals).toBe(true);
    const text = render(drawing, result);
    for (const status of ["Delivered", "Shipped", "Paid", "Cancelled"])
      expect(text).toContain(status);
  });

  it("draws synchronously once the implementation is loaded, as drawVisualization does", async () => {
    const result = fixtures.revenueByMonthAndCategory();
    const context = interactiveContext();
    const settings = { stack: "stacked" };
    const loaded = await registry.load("area");
    const now = drawWith(loaded, "area", result, settings, context);
    const later = await draw("area", result, settings, context);
    expect(now.type).toBe("area");
    expect(now.settings).toEqual(later.settings);
    expect(now.issues).toEqual(later.issues);
    if (now.drawing.kind !== "chart" || later.drawing.kind !== "chart") throw new Error();
    expect(now.drawing.series).toEqual(later.drawing.series);
  });

  it("draws the same result again from its cached table", async () => {
    const result = fixtures.revenueByCategory();
    const first = await draw("bar", result, {}, interactiveContext());
    const second = await draw("bar", result, {}, interactiveContext());
    if (first.drawing.kind !== "chart" || second.drawing.kind !== "chart") throw new Error();
    expect(second.drawing.marks.bar?.table).toBe(first.drawing.marks.bar?.table);
  });
});
