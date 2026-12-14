import { valueAt } from "@novi/core";
import { displayOf } from "herceg/fields";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  clickedValues,
  type Drawing,
  type GridDrawing,
  gridCellClick,
  gridModelOptions,
  type PivotDrawing,
  pivotCellClick,
  pivotModelOptions,
  toHercegTable,
} from "../src/index.ts";
import { draw } from "./helpers.ts";

function grid(drawing: Drawing): GridDrawing {
  if (drawing.kind !== "grid") throw new Error(`drew a ${drawing.kind}, not a grid`);
  return drawing;
}

function pivot(drawing: Drawing): PivotDrawing {
  if (drawing.kind !== "pivot") throw new Error(`drew a ${drawing.kind}, not a pivot`);
  return drawing;
}

describe("grid models of drawings", () => {
  it("distinguishes years on either side of year one in the result's time zone", async () => {
    const dates = fixtures.makeResult(
      [
        { name: "stamp", baseType: "datetime" },
        { name: "day", baseType: "date" },
      ],
      [
        [-62135650740000, Date.parse("0001-01-01")],
        [-62135596800000, Date.parse("2026-01-01")],
      ],
    );
    const { fields } = grid((await draw("table", dates)).drawing);
    const write = (field: string, value: number) =>
      displayOf(fields, { field, kind: "time" }, { timeZone: "UTC", locale: "en-US" }).text(value);
    expect(write("stamp", -62135650740000)).toContain("1 BC");
    expect(write("stamp", -62135596800000)).toContain("1 AD");
    expect(write("day", Date.parse("2026-01-01"))).toBe("Jan 1, 2026");
  });

  it("keeps a page's view, so its sort survives new columns and fields", async () => {
    const result = fixtures.revenueByMonth();
    const table = toHercegTable(result);
    const first = grid((await draw("table", result)).drawing);
    const options = gridModelOptions(first, table);
    const model = createGridModel(options);
    model.setSort([{ field: "sum_total", order: "descending" }]);
    const sorted = model.rowAt(0);

    const next = grid((await draw("table", result, { totals: true, hidden: ["count"] })).drawing);
    const again = gridModelOptions(next, table, model.data);
    expect(again.data).toBe(model.data);
    model.setColumns(again.columns);
    model.update({ fields: again.fields, totals: again.totals ?? null });
    expect(model.rowAt(0)).toBe(sorted);
    expect(model.totalsRow).not.toBeNull();
    expect(model.columnLayout.map((column) => column.id)).not.toContain("count");
  });

  it("puts the totals label under the first shown column that is not a measure", async () => {
    const result = fixtures.makeResult(
      [
        {
          name: "average",
          displayName: "Average",
          baseType: "float",
          kind: "aggregation",
          additive: false,
        },
        { name: "region", displayName: "Region", baseType: "string" },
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
        [1.5, "North", "A", 3],
        [2.5, "South", "B", 4],
      ],
    );
    const drawing = grid((await draw("table", result, { totals: true })).drawing);
    const options = gridModelOptions(drawing, toHercegTable(result));
    expect(options.totalsLabel).toEqual({ column: ["region", "team"] });
    const model = createGridModel(options);
    const row = () => {
      const totals = model.totalsRow;
      if (totals === null) throw new Error("no totals row");
      return model.columnLayout.map((_, index) => totals.textAt(index));
    };
    expect(row()).toEqual(["", "Total", "", "7"]);
    // The average does not add up: its empty cell is named, and no other is.
    const names = () => {
      const totals = model.totalsRow;
      if (totals === null) throw new Error("no totals row");
      return model.columnLayout.map((_, index) => totals.cellAt(index).name);
    };
    expect(names()).toEqual(["Average is not totalled", undefined, undefined, undefined]);
    // Herceg's own moving, hiding, and pinning: the word follows the first shown grouping.
    model.moveColumn("team", "region");
    expect(row()).toEqual(["", "Total", "", "7"]);
    expect(model.columnLayout[1]?.id).toBe("team");
    model.setColumnVisible("team", false);
    expect(row()).toEqual(["", "Total", "7"]);
    model.pinColumn("count", "left");
    expect(row()).toEqual(["7", "", "Total"]);
    expect(names()).toEqual([undefined, "Average is not totalled", undefined]);
    model.setColumnVisible("region", false);
    expect(row()).toEqual(["7", ""]);
    expect(model.totalsRow?.label).toBe(-1);
    expect(model.totalsRow?.name).toBe("Total");
  });

  it("reads a grid's cell click as the result's row and column, however it is sorted", async () => {
    const result = fixtures.revenueByMonth();
    const drawing = grid((await draw("table", result)).drawing);
    const model = createGridModel(gridModelOptions(drawing, toHercegTable(result)));
    model.setSort([{ field: "sum_total", order: "descending" }]);
    const click = gridCellClick(model, { rowIndex: 0, column: "sum_total" });
    const totals = result.data[result.columns.findIndex((c) => c.name === "sum_total")];
    if (!totals || click === undefined) throw new Error("no click");
    const largest = Math.max(...(totals as number[]));
    expect(valueAt(totals, click.row)).toBe(largest);
    const values = clickedValues(click, { result, drawing });
    expect(values.at(-1)).toEqual({ column: "sum_total", value: largest });
    expect(values[0]).toMatchObject({ column: "created_at_month" });
    expect(gridCellClick(model, { rowIndex: model.rowCount, column: "sum_total" })).toBeUndefined();
    expect(gridCellClick(model, { rowIndex: -1, column: "sum_total" })).toBeUndefined();
  });

  it("reads a pivot's cell click by the column the pivot generated", async () => {
    const result = fixtures.revenueByCategoryAndStatus();
    const drawing = pivot(
      (
        await draw("pivot", result, {
          rows: "product__category",
          pivot: "status",
          measures: ["count", "sum_total"],
          totals: true,
        })
      ).drawing,
    );
    const options = pivotModelOptions(drawing, toHercegTable(result));
    const model = createPivotGridModel(options);
    const columns = model.columnLayout.map((column) => column.id);
    const rowIndex = [...Array(model.rowCount).keys()].find((index) => {
      const row = model.row(index);
      return row.kind === "group" && row.key[0] === "Outdoor";
    });
    if (rowIndex === undefined) throw new Error("no Outdoor row");
    const snapshot = options.data.read();
    const paidTotal = snapshot.columns.find(
      (column) =>
        column.kind === "value" && column.value === "Paid" && column.aggregate.name === "sum_total",
    );
    const total = snapshot.columns.find(
      (column) => column.kind === "total" && column.aggregate.name === "count",
    );
    if (!paidTotal || !total) throw new Error("columns missing");
    expect(columns).toContain(paidTotal.id);

    const cell = pivotCellClick(options.data, model, { rowIndex, column: paidTotal.id });
    expect(cell).toEqual({
      kind: "pivot-cell",
      rows: "Outdoor",
      pivot: "Paid",
      measure: "sum_total",
    });
    expect(
      clickedValues(cell ?? { kind: "tile" }, { result, drawing }).map((v) => v.column),
    ).toEqual(["product__category", "status", "sum_total"]);
    expect(pivotCellClick(options.data, model, { rowIndex, column: total.id })).toEqual({
      kind: "pivot-cell",
      rows: "Outdoor",
      measure: "count",
    });
    expect(pivotCellClick(options.data, model, { rowIndex, column: "product__category" })).toEqual({
      kind: "pivot-cell",
      rows: "Outdoor",
    });
    expect(
      pivotCellClick(options.data, model, { rowIndex: model.rowCount, column: total.id }),
    ).toBeUndefined();
  });
});
