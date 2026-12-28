import { addUnits, type ResultSet, valueAt, zonedToEpoch } from "@novi/core";
import { category, renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { type ChartDrawing, clickedValues } from "../src/index.ts";
import { tableOf } from "../src/issues.ts";
import { OTHER } from "../src/visualizations/pie/implementation.ts";
import { chartOf, draw, itemClick, rowWhere } from "./helpers.ts";

const BERLIN = "Europe/Berlin";

/** A value of the result, by column and row. */
function resultValue(result: ResultSet, column: string, row: number) {
  const index = result.columns.findIndex((entry) => entry.name === column);
  const data = result.data[index];
  if (!data) throw new Error(`no column ${column}`);
  return valueAt(data, row);
}

describe("clickedValues", () => {
  it("reads a bar of a category as the category and its measure", async () => {
    const result = fixtures.revenueByCategory();
    const drawing = chartOf((await draw("bar", result)).drawing);
    const mark = drawing.marks.bar;
    if (!mark) throw new Error("no bar mark");
    const row = rowWhere(mark.table, { product__category: "Garden" });
    const click = itemClick(mark.table, {
      markId: "bar",
      row,
      groups: [{ field: "product__category", value: "Garden" }],
    });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "product__category", value: "Garden" },
      { column: "sum_total", value: 287_115.9 },
    ]);
  });

  it("reads a row a chart's own table draws from none of the result's as a group with no number", async () => {
    const result = fixtures.revenueByCategory();
    const drawn = chartOf((await draw("bar", result)).drawing);
    const mark = drawn.marks.bar;
    if (!mark) throw new Error("no bar mark");
    const own = tableOf(
      {
        product__category: category(["Garden", "Nowhere"]),
        sum_total: Float64Array.of(287_115.9, 0),
      },
      mark.table,
      [rowWhere(mark.table, { product__category: "Garden" }), undefined],
    );
    const drawing = { ...drawn, marks: { bar: { ...mark, table: own } } };
    const click = (row: number) =>
      clickedValues(itemClick(own, { markId: "bar", row, groups: [] }), { result, drawing });
    expect(click(0)).toContainEqual({ column: "sum_total", value: 287_115.9 });
    expect(click(1)).toEqual([
      { column: "product__category", value: "Nowhere" },
      { column: "sum_total", of: [], whole: true },
    ]);
  });

  it("reads a bar along a number as its whole row, whatever order the result's rows came in", async () => {
    const result = fixtures.makeResult(
      [
        { name: "city", baseType: "string", kind: "breakout" },
        { name: "latitude", baseType: "float", kind: "breakout" },
        { name: "count", baseType: "integer", kind: "aggregation" },
      ],
      [
        ["Novi Sad", 45.267, 7],
        ["Podgorica", 42.441, 12],
      ],
    );
    for (const type of ["bar", "line"]) {
      const drawing = chartOf((await draw(type, result, { x: "latitude" })).drawing);
      const mark = drawing.marks[type];
      if (!mark) throw new Error(`no ${type} mark`);
      const row = rowWhere(mark.table, { latitude: 42.441, count: 12 });
      const click = itemClick(mark.table, { markId: type, row, groups: [] });
      expect(clickedValues(click, { result, drawing })).toEqual([
        { column: "latitude", value: 42.441 },
        { column: "city", value: "Podgorica" },
        { column: "count", value: 12 },
      ]);
    }
  });

  it("reads a point of a series split by a number as the number, not its name", async () => {
    const result = fixtures.revenueByMonthAndYearNumber();
    const drawing = chartOf((await draw("line", result)).drawing);
    const mark = drawing.marks.line;
    if (!mark) throw new Error("no line mark");
    // The years are names in the chart's table, so Herceg splits by them.
    expect(mark.table.kind("created_at_year")).toBe("category");
    expect(drawing.series.map((entry) => [entry.key, entry.label])).toEqual([
      ["2025", "2025"],
      ["2026", "2026"],
    ]);
    const row = rowWhere(mark.table, { created_at_year: "2026", sum_total: 1450 });
    const click = itemClick(mark.table, {
      markId: "line",
      row,
      series: "2026",
      groups: [{ field: "created_at_year", value: "2026" }],
    });
    const values = clickedValues(click, { result, drawing });
    expect(values).toContainEqual({ column: "created_at_year", value: 2026 });
    expect(values).toContainEqual({ column: "sum_total", value: 1450 });
  });

  it("reads a point of a month as the month's range in the result's time zone", async () => {
    const result = fixtures.revenueByMonthAndCategory(BERLIN);
    const drawing = chartOf((await draw("line", result, {}, { ...staticBerlin() })).drawing);
    const mark = drawing.marks.line;
    if (!mark) throw new Error("no line mark");
    // March 2024 in Berlin: it starts in winter time and ends in summer time.
    const march = zonedToEpoch({ year: 2024, month: 3, day: 1 }, BERLIN);
    const april = zonedToEpoch({ year: 2024, month: 4, day: 1 }, BERLIN);
    const row = rowWhere(mark.table, { created_at_month: march, product__category: "Kitchen" });
    const click = itemClick(mark.table, { markId: "line", row, series: "Kitchen", groups: [] });
    const values = clickedValues(click, { result, drawing });
    expect(values).toEqual([
      { column: "created_at_month", from: march, to: april },
      { column: "product__category", value: "Kitchen" },
      { column: "sum_total", value: resultValue(result, "sum_total", row) },
    ]);
    expect(april - march).toBe(31 * 86_400_000 - 3_600_000);
  });

  it("reads a bar of a month by Herceg's group as the month's range", async () => {
    const result = fixtures.revenueByMonth(BERLIN);
    const drawing = chartOf((await draw("bar", result, { y: ["count"] })).drawing);
    const mark = drawing.marks.bar;
    if (!mark) throw new Error("no bar mark");
    const october = zonedToEpoch({ year: 2024, month: 10, day: 1 }, BERLIN);
    const november = zonedToEpoch({ year: 2024, month: 11, day: 1 }, BERLIN);
    const click = itemClick(mark.table, {
      markId: "bar",
      groups: [{ field: "created_at_month", value: october, time: true }],
      positions: [],
    });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "created_at_month", from: october, to: november },
    ]);
  });

  it("reads an item of a time drawn by a coarser unit as that whole period, however it was found", async () => {
    // Orders by the hour in Berlin, over the day of 23 hours its summer time starts on.
    const hours = fixtures.periods({ year: 2026, month: 3, day: 28 }, 60, "hour", BERLIN);
    const result = fixtures.makeResult(
      [
        { name: "hour", baseType: "datetime", unit: "hour" },
        { name: "count", baseType: "integer", kind: "aggregation", additive: true },
      ],
      hours.map((hour, index) => [hour, index]),
      { timeZone: BERLIN },
    );
    const line = chartOf((await draw("line", result, {}, staticBerlin())).drawing);
    const mark = line.marks.line;
    if (!mark) throw new Error("no line mark");
    const drawing: ChartDrawing = {
      ...line,
      marks: { line: { ...mark, drawnBy: { hour: "day" } } },
    };
    const day = zonedToEpoch({ year: 2026, month: 3, day: 29 }, BERLIN);
    const next = zonedToEpoch({ year: 2026, month: 3, day: 30 }, BERLIN);
    expect(next - day).toBe(23 * 3_600_000);
    const range = { column: "hour", from: day, to: next };
    // One of its hours; several, which share the day and nothing finer.
    const one = itemClick(mark.table, { markId: "line", row: 30, groups: [] });
    // Its number is that hour's, and other hours of the day hold others.
    const hourAt = (row: number) => [
      {
        column: "hour",
        from: resultValue(result, "hour", row),
        to: Number(resultValue(result, "hour", row)) + 3_600_000,
      },
    ];
    expect(clickedValues(one, { result, drawing })).toEqual([
      range,
      { column: "count", value: 30, of: [hourAt(30)] },
    ]);
    const several = itemClick(mark.table, { markId: "line", groups: [], positions: [24, 30, 46] });
    expect(clickedValues(several, { result, drawing })).toEqual([
      range,
      { column: "count", of: [24, 30, 46].map(hourAt) },
    ]);
    // All 23 of them are the day's.
    const all = Array.from({ length: 23 }, (_, index) => index + 24);
    const whole = itemClick(mark.table, { markId: "line", groups: [], positions: all });
    expect(clickedValues(whole, { result, drawing })).toEqual([
      range,
      { column: "count", of: all.map(hourAt), whole: true },
    ]);
    // A group Herceg names by one of its hours is the day too.
    const group = { field: "hour", value: day + 5 * 3_600_000, time: true };
    const grouped = itemClick(mark.table, { markId: "line", groups: [group], positions: [] });
    expect(clickedValues(grouped, { result, drawing })).toEqual([range]);
    // Hours of two days share no day: the number says them by themselves.
    const across = itemClick(mark.table, { markId: "line", groups: [], positions: [23, 24] });
    expect(clickedValues(across, { result, drawing })).toEqual([
      { column: "count", of: [hourAt(23), hourAt(24)] },
    ]);
  });

  it("reads a pie slice as its category, and an Other slice as nothing", async () => {
    const result = fixtures.revenueByCategory();
    const drawing = chartOf((await draw("pie", result)).drawing);
    const mark = drawing.marks.pie;
    if (!mark) throw new Error("no pie mark");
    const row = rowWhere(mark.table, { product__category: "Toys" });
    // A slice is an aggregate: Herceg gives its rows, and its value range as a group.
    const click = itemClick(mark.table, {
      markId: "pie",
      groups: [
        { field: "product__category", value: "Toys" },
        { field: "sum_total", from: 1, to: 500_000 },
      ],
      positions: [row],
    });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "product__category", value: "Toys" },
      { column: "sum_total", value: 231_660.05 },
    ]);

    const products = fixtures.revenueByProduct();
    const gathered = chartOf(
      (await draw("pie", products, { dimension: "product__title" })).drawing,
    );
    const pie = gathered.marks.pie;
    if (!pie) throw new Error("no pie mark");
    const other = itemClick(pie.table, {
      markId: "pie",
      groups: [{ field: "product__title", value: OTHER }],
      positions: [rowWhere(pie.table, { product__title: OTHER })],
    });
    expect(clickedValues(other, { result: products, drawing: gathered })).toEqual([]);
  });

  it("reads a bin of a histogram as the bin's range", async () => {
    const result = fixtures.ordersByTotalBins();
    const drawing = chartOf((await draw("histogram", result)).drawing);
    const markId = Object.keys(drawing.marks)[0] ?? "";
    const mark = drawing.marks[markId];
    if (!mark) throw new Error("no histogram mark");
    const click = itemClick(mark.table, {
      markId,
      groups: [{ field: "total_bins", from: 40, to: 60 }],
    });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "total_bins", from: 40, to: 60 },
    ]);
  });

  it("reads a bin of exact numbers as its exact range, or as the bin where no range is", async () => {
    const result = fixtures.makeResult(
      [
        {
          name: "quantity_bins",
          baseType: "integer",
          encoding: "string",
          binning: { width: 10, origin: -10 },
        },
        { name: "count", baseType: "integer", kind: "aggregation" },
      ],
      [
        ["9223372036854775790", 3],
        ["9223372036854775800", 1],
        ["20", 4],
      ],
    );
    const { drawing } = await draw("table", result);
    const cell = (row: number) =>
      clickedValues({ kind: "cell", row, column: "quantity_bins" }, { result, drawing });
    expect(cell(0)).toEqual([
      { column: "quantity_bins", from: "9223372036854775790", to: "9223372036854775800" },
    ]);
    // The last bin's end is past 64 bits: the bin's own digits, for a drill to compare the bin.
    expect(cell(1)).toMatchObject([{ column: "quantity_bins", from: "9223372036854775800" }]);
    expect(cell(2)).toEqual([{ column: "quantity_bins", from: 20, to: 30 }]);
  });

  it("reads a cell of a summary table as the cell's value and its row's groupings", async () => {
    const result = fixtures.revenueByMonthAndCategory(BERLIN);
    const { drawing } = await draw("table", result);
    const row = 7; // February 2024, the third category
    const month = resultValue(result, "created_at_month", row);
    const values = clickedValues({ kind: "cell", row, column: "sum_total" }, { result, drawing });
    expect(values).toEqual([
      {
        column: "created_at_month",
        from: month,
        to: zonedToEpoch({ year: 2024, month: 3, day: 1 }, BERLIN),
      },
      { column: "product__category", value: resultValue(result, "product__category", row) },
      { column: "sum_total", value: resultValue(result, "sum_total", row) },
    ]);
  });

  it("reads a cell of a table of rows as that value alone", async () => {
    const result = fixtures.rawOrders(20);
    const { drawing } = await draw("table", result);
    expect(
      clickedValues({ kind: "cell", row: 3, column: "first_order" }, { result, drawing }),
    ).toEqual([{ column: "first_order", value: resultValue(result, "first_order", 3) }]);
    expect(clickedValues({ kind: "cell", row: 99, column: "status" }, { result, drawing })).toEqual(
      [],
    );
  });

  it("reads a tile as the cell it shows: a number's first row, a trend's last period", async () => {
    const total = fixtures.totalRevenue();
    const number = (await draw("number", total)).drawing;
    expect(clickedValues({ kind: "tile" }, { result: total, drawing: number })).toEqual([
      { column: "sum_total", value: 1_368_253.1 },
    ]);

    const result = fixtures.revenueTrend();
    const trend = (await draw("trend", result)).drawing;
    const last = result.rowCount - 1;
    const month = resultValue(result, "created_at_month", last);
    expect(typeof month).toBe("number");
    expect(clickedValues({ kind: "tile" }, { result, drawing: trend })).toEqual([
      {
        column: "created_at_month",
        from: month,
        to: addUnits(month as number, 1, "month", "UTC"),
      },
      { column: "sum_total", value: resultValue(result, "sum_total", last) },
    ]);

    const empty = fixtures.makeResult(total.columns, []);
    const none = (await draw("number", empty)).drawing;
    expect(clickedValues({ kind: "tile" }, { result: empty, drawing: none })).toEqual([]);
  });

  it("reads a brush across months as the months it touches, in the result's zone", async () => {
    const result = fixtures.revenueByMonth(BERLIN);
    const drawing = chartOf((await draw("line", result, { y: ["sum_total"] })).drawing);
    expect(drawing.brush).toBe("created_at_month");
    // From the middle of March 2024 (winter time) into May (summer time).
    const from = zonedToEpoch({ year: 2024, month: 3, day: 15 }, BERLIN);
    const to = zonedToEpoch({ year: 2024, month: 5, day: 2 }, BERLIN);
    expect(clickedValues({ kind: "brush", from, to }, { result, drawing })).toEqual([
      {
        column: "created_at_month",
        from: zonedToEpoch({ year: 2024, month: 3, day: 1 }, BERLIN),
        to: zonedToEpoch({ year: 2024, month: 6, day: 1 }, BERLIN),
      },
    ]);
    // A brush past the last period touches none.
    const later = zonedToEpoch({ year: 2030, month: 1, day: 1 }, BERLIN);
    expect(
      clickedValues({ kind: "brush", from: later, to: later + 86_400_000 }, { result, drawing }),
    ).toEqual([]);
    // Bars along names have no time to brush.
    const bars = chartOf((await draw("bar", fixtures.ordersByStatus())).drawing);
    expect(bars.brush).toBeUndefined();
  });

  it("reads a pivot's cell of several rows as its groupings and the group they are, never one row's number", async () => {
    const result = fixtures.averageByTeamAndRegion();
    const { drawing } = await draw("pivot", result, { rows: "team", pivot: "region" });
    const context = { result, drawing };
    expect(
      clickedValues(
        { kind: "pivot-cell", rows: "A", pivot: "East", measure: "avg_total" },
        context,
      ),
    ).toEqual([
      { column: "team", value: "A" },
      { column: "region", value: "East" },
      {
        column: "avg_total",
        of: [
          [
            { column: "team", value: "A" },
            { column: "region", value: "East" },
          ],
        ],
        whole: true,
      },
    ]);
    expect(
      clickedValues(
        { kind: "pivot-cell", rows: "A", pivot: "West", measure: "avg_total" },
        context,
      ),
    ).toContainEqual({ column: "avg_total", value: 30 });
  });

  it("reads a pivot's cell as its row's and column's groupings and its measure", async () => {
    const result = fixtures.revenueByCategoryAndStatus();
    const { drawing } = await draw("pivot", result, {
      rows: "product__category",
      pivot: "status",
      measures: ["count", "sum_total"],
    });
    const row = 6; // Outdoor, Paid
    const category = resultValue(result, "product__category", row);
    const status = resultValue(result, "status", row);
    expect([category, status]).toEqual(["Outdoor", "Paid"]);
    const context = { result, drawing };
    expect(
      clickedValues(
        { kind: "pivot-cell", rows: "Outdoor", pivot: "Paid", measure: "sum_total" },
        context,
      ),
    ).toEqual([
      { column: "product__category", value: "Outdoor" },
      { column: "status", value: "Paid" },
      { column: "sum_total", value: resultValue(result, "sum_total", row) },
    ]);
    // A totals column's cell: the row's grouping, and the cells it adds. The
    // cell naming the row: its grouping alone.
    const statuses = Array.from({ length: result.rowCount }, (_, each) => each)
      .filter((each) => resultValue(result, "product__category", each) === "Outdoor")
      .map((each) => resultValue(result, "status", each));
    expect(statuses.length).toBeGreaterThan(1);
    expect(
      clickedValues({ kind: "pivot-cell", rows: "Outdoor", measure: "sum_total" }, context),
    ).toEqual([
      { column: "product__category", value: "Outdoor" },
      {
        column: "sum_total",
        of: statuses.map((value) => [
          { column: "product__category", value: "Outdoor" },
          { column: "status", value },
        ]),
        whole: true,
      },
    ]);
    expect(clickedValues({ kind: "pivot-cell", rows: "Outdoor" }, context)).toEqual([
      { column: "product__category", value: "Outdoor" },
    ]);
    expect(
      clickedValues(
        { kind: "pivot-cell", rows: "Lamps", pivot: "Paid", measure: "count" },
        context,
      ),
    ).toEqual([]);
  });

  it("says the rows of no groups a part adds by their numbers, where a row beside them is left out", async () => {
    const rows = (...amounts: [string, number | null][]) =>
      fixtures.makeResult(
        [
          { name: "region", baseType: "string", kind: "raw" },
          { name: "amount", baseType: "float", kind: "raw", role: "measure" },
        ],
        amounts,
      );
    const clicked = async (result: ReturnType<typeof rows>) => {
      const drawing = chartOf((await draw("pie", result)).drawing);
      const mark = drawing.marks.pie;
      if (!mark) throw new Error("no slices");
      const positions = Array.from({ length: mark.table.length }, (_, row) => row).filter(
        (row) => mark.table.value("region", row) === "Retail",
      );
      const click = itemClick(mark.table, { markId: "pie", positions, groups: [] });
      return clickedValues(click, { result, drawing });
    };
    const retail = { column: "region", value: "Retail" };
    const number = (...values: number[]) => ({
      column: "amount",
      of: values.map((value) => [{ column: "amount", value }]),
    });
    const others: [string, number][] = [
      ["Retail", 4],
      ["Corporate", 9],
      ["Retail", 7],
      ["Retail", 4],
    ];
    // One below zero is not drawn: the two 4s are said once.
    expect(await clicked(rows(["Retail", -2], ...others))).toEqual([retail, number(4, 7)]);
    // Every row of the name but one with no number, which adds none: the name says them.
    expect(await clicked(rows(["Retail", null], ...others))).toEqual([retail]);
    // Rows the database cut off may hold the same numbers.
    const cut = { ...rows(["Retail", -2], ...others), truncated: true };
    expect(await clicked(cut)).toEqual([retail, number()]);
  });

  it("reads clicks on nothing that stands for values as nothing", async () => {
    const result = fixtures.revenueByCategory();
    const drawing = chartOf((await draw("bar", result)).drawing);
    expect(clickedValues({ target: { kind: "plot" } }, { result, drawing })).toEqual([]);
    expect(clickedValues({ target: undefined }, { result, drawing })).toEqual([]);
    expect(clickedValues({ target: { kind: "legendEntry" } }, { result, drawing })).toEqual([]);
  });
});

function staticBerlin() {
  return {
    timeZone: BERLIN,
    locale: "en-US",
    width: 640,
    height: 360,
    mode: "static" as const,
    theme: "light" as const,
  };
}

describe("the result rows behind a mark", () => {
  it("keeps a point's color and its hidden department after leaving out an invalid place", async () => {
    const result = fixtures.makeResult(
      [
        { name: "city", baseType: "string" },
        { name: "latitude", baseType: "float" },
        { name: "longitude", baseType: "float" },
        { name: "region", baseType: "string" },
        { name: "department", baseType: "string" },
        { name: "amount", baseType: "float", kind: "aggregation" },
      ],
      [
        ["London", 51, 0, "Retail", "Books", 100],
        ["Invalid", 99, 0, "Retail", "Bad", 100],
        ["London", 51, 0, "Retail", "Music", 100],
      ],
    );
    const drawing = chartOf(
      (await draw("map", result, { name: "city", color: "region", size: "amount" })).drawing,
    );
    const mark = drawing.marks.points;
    if (!mark) throw new Error("no points");
    expect(mark.dimensions).toContain("region");
    for (const [row, source] of [0, 2].entries()) {
      const click = itemClick(mark.table, { markId: "points", row, groups: [] });
      expect(clickedValues(click, { result, drawing })).toEqual(
        result.columns.map(({ name }) => ({
          column: name,
          value: resultValue(result, name, source),
        })),
      );
    }
  });
  for (const additive of [false, true]) {
    it(
      additive ? "a summed spoke selects both months" : "a retained spoke selects February alone",
      async () => {
        const january = Date.UTC(2026, 0, 1);
        const february = Date.UTC(2026, 1, 1);
        const result = fixtures.makeResult(
          [
            { name: "skill", baseType: "string" },
            { name: "at", baseType: "datetime", unit: "month" },
            { name: "amount", baseType: "float", kind: "aggregation", additive },
          ],
          ["Speed", "Power", "Range"].flatMap((skill, i) => [
            [skill, january, i + 1],
            [skill, february, (i + 1) * 10],
          ]),
        );
        // Named otherwise than its value, which the click stands for.
        const mappings = [{ value: "Speed", text: "Quickness" }];
        const settings = { columns: { skill: { display: { mappings } } } };
        const drawing = chartOf((await draw("radar", result, settings)).drawing);
        const mark = drawing.marks.radar;
        if (!mark) throw new Error("no radar");
        if (additive) expect(mark.members?.[0]).toEqual([0, 1]);
        const { items } = renderToSVG(
          { ...drawing.options, width: 640, height: 360 },
          { report: "items" },
        );
        const click = itemClick(mark.table, {
          markId: "radar",
          key: items[0]?.key ?? "",
          row: items[0]?.row,
          groups: [{ field: "skill", value: "Speed" }],
          positions: [...(items[0]?.rows ?? [])],
        });
        expect(clickedValues(click, { result, drawing })).toEqual([
          { column: "skill", value: "Speed" },
          ...(additive
            ? [
                {
                  column: "amount",
                  of: [january, february].map((from, month) => [
                    { column: "skill", value: "Speed" },
                    { column: "at", from, to: Date.UTC(2026, month + 1, 1) },
                  ]),
                  whole: true,
                },
              ]
            : [
                { column: "at", from: february, to: Date.UTC(2026, 2, 1) },
                { column: "amount", value: 10 },
              ]),
        ]);
      },
    );
  }
});
