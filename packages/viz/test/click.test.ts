import { type ResultSet, valueAt, zonedToEpoch } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  type ChartClick,
  type ChartDrawing,
  clickedValues,
  type Drawing,
  type HercegTable,
} from "../src/index.ts";
import * as fixtures from "./fixtures.ts";
import { draw } from "./helpers.ts";

const BERLIN = "Europe/Berlin";

function chart(drawing: Drawing): ChartDrawing {
  if (drawing.kind !== "chart") throw new Error(`drew a ${drawing.kind}, not a chart`);
  return drawing;
}

/** The row of a mark's table where each field has the value given. */
function rowWhere(table: HercegTable, values: Record<string, string | number>): number {
  for (let row = 0; row < table.length; row++) {
    if (Object.entries(values).every(([field, value]) => table.value(field, row) === value)) {
      return row;
    }
  }
  throw new Error(`no row with ${JSON.stringify(values)}`);
}

/** A value of the result, by column and row. */
function resultValue(result: ResultSet, column: string, row: number) {
  const index = result.columns.findIndex((entry) => entry.name === column);
  const data = result.data[index];
  if (!data) throw new Error(`no column ${column}`);
  return valueAt(data, row);
}

type Group =
  | { field: string; value: unknown; time?: boolean }
  | { field: string; from: number; to: number };

/**
 * A click on an item, shaped as Herceg reports it (`guide/interaction.md`,
 * "What a clicked item stands for"): the mark, the row where the item is
 * one, its provenance's groups, and its rows.
 */
function itemClick(
  table: HercegTable,
  item: { markId: string; row?: number; series?: string; groups: Group[]; positions?: number[] },
): ChartClick {
  const target = {
    kind: "item",
    mark: 0,
    markId: item.markId,
    item: `${item.markId}:${item.row ?? "aggregate"}`,
    series: item.series,
    row: item.row,
    panel: 0,
    box: { x: 0, y: 0, width: 10, height: 10 },
    provenance: { groups: item.groups, condition: null },
    rows: () => ({
      table,
      positions: item.positions ?? (item.row === undefined ? [] : [item.row]),
    }),
  };
  return { target };
}

describe("clickedValues", () => {
  it("reads a bar of a category as the category and its measure", async () => {
    const result = fixtures.revenueByCategory();
    const drawing = chart((await draw("bar", result)).drawing);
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

  it("reads a point of a month as the month's range in the result's time zone", async () => {
    const result = fixtures.revenueByMonthAndCategory(BERLIN);
    const drawing = chart((await draw("line", result, {}, { ...staticBerlin() })).drawing);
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
    const drawing = chart((await draw("bar", result, { y: ["count"] })).drawing);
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

  it("reads a pie slice as its category, and an Other slice as nothing", async () => {
    const result = fixtures.revenueByCategory();
    const drawing = chart((await draw("pie", result)).drawing);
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
    const gathered = chart((await draw("pie", products, { dimension: "product__title" })).drawing);
    const pie = gathered.marks.pie;
    if (!pie) throw new Error("no pie mark");
    const other = itemClick(pie.table, {
      markId: "pie",
      groups: [{ field: "product__title", value: "Other" }],
      positions: [rowWhere(pie.table, { product__title: "Other" })],
    });
    expect(clickedValues(other, { result: products, drawing: gathered })).toEqual([]);
  });

  it("reads a bin of a histogram as the bin's range", async () => {
    const result = fixtures.ordersByTotalBins();
    const drawing = chart((await draw("histogram", result)).drawing);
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

  it("reads clicks on nothing that stands for values as nothing", async () => {
    const result = fixtures.revenueByCategory();
    const drawing = chart((await draw("bar", result)).drawing);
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
