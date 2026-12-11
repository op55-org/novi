import { type ResultSet, valueAt } from "@novi/core";
import { createGridModel } from "herceg/grid/model";
import { createRemoteGridModel } from "herceg/grid/remote";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  clickedValues,
  type Drawing,
  type GridDrawing,
  gridGroupClick,
  gridModelOptions,
  remoteGridModelOptions,
  tableSource,
  toHercegTable,
} from "../../src/index.ts";
import { table } from "../../src/visualizations/table/definition.ts";
import { WindowsFixture } from "../../src/windows-fixture.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw } from "../helpers.ts";

describeVisualization(table, {
  fits: () => fixtures.rawOrders(60),
  stored: { order: ["status", "id"], hidden: ["discount"], totals: true, groupBy: ["status"] },
  resolvesTo: { hidden: ["discount"], totals: true, groupBy: ["status"] },
  gone: { order: [GONE, "id"], hidden: [GONE], groupBy: [GONE] },
});

describe("a table's totals row", () => {
  it("totals the measures that add up, and names those that do not as not totalled", async () => {
    const result = fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        {
          name: "count",
          displayName: "Count",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
        },
        {
          name: "average",
          displayName: "Average",
          baseType: "float",
          kind: "aggregation",
          additive: false,
        },
        {
          name: "median",
          displayName: "Median",
          baseType: "float",
          kind: "aggregation",
          additive: false,
        },
      ],
      [
        ["A", 3, 1.5, 2],
        ["B", 4, 2.5, 3],
      ],
    );
    const drawn = await draw("table", result, {
      totals: true,
      hidden: ["median"],
      columns: { average: { title: "Mean" } },
    });
    if (drawn.drawing.kind !== "grid") throw new Error("not a grid");
    expect(drawn.drawing.totals).toEqual({ count: "sum" });
    expect(drawn.drawing.untotalled).toEqual([{ column: "average", name: "Mean is not totalled" }]);
  });
});

/** A result's value of a column at a row. */
function cell(result: ResultSet, name: string, row: number) {
  const data = result.data[result.columns.findIndex((column) => column.name === name)];
  return data === undefined ? null : valueAt(data, row);
}

/** The rows of a result whose column holds a value. */
function rowsWhere(result: ResultSet, name: string, value: unknown): number[] {
  return [...Array(result.rowCount).keys()].filter((row) => cell(result, name, row) === value);
}

function grid(drawing: Drawing): GridDrawing {
  if (drawing.kind !== "grid") throw new Error(`drew a ${drawing.kind}, not a grid`);
  return drawing;
}

describe("a table's groups", () => {
  it("groups by the columns of the answer that may group, in order, at most four", async () => {
    const result = fixtures.rawOrders(60);
    // A time that is no bucket is shown finer than it groups: it is not offered.
    await expect(draw("table", result, { groupBy: ["created_at"] })).rejects.toThrow(
      "Group rows by: Created at can no longer be used there.",
    );
    const drawn = await draw("table", result, {
      groupBy: ["status", "product__category", "quantity", "first_order", "id"],
    });
    expect(drawn.settings).toMatchObject({
      groupBy: ["status", "product__category", "quantity", "first_order"],
    });
    expect(grid(drawn.drawing).groupBy).toEqual([
      "status",
      "product__category",
      "quantity",
      "first_order",
    ]);
    const none = await draw("table", result);
    expect(none.settings).toMatchObject({ groupBy: [] });
    expect(grid(none.drawing).groupBy).toBeUndefined();
  });

  it("draws the grouping columns first, where a group's row names its group", async () => {
    const result = fixtures.rawOrders(20);
    const names = result.columns.map((column) => column.name);
    const order = (drawing: Drawing) => grid(drawing).columns.map((column) => column.column);
    // The order a person chose stands until the rows are grouped, and comes back after.
    expect(order((await draw("table", result)).drawing)).toEqual(names);
    const grouped = await draw("table", result, { groupBy: ["product__category", "status"] });
    expect(order(grouped.drawing)).toEqual([
      "product__category",
      "status",
      ...names.filter((name) => name !== "product__category" && name !== "status"),
    ]);
    expect(grouped.settings).toMatchObject({ order: names });
  });

  it("says on a group's row its value, how many rows it holds, and their totals", async () => {
    const result = fixtures.revenueByCategoryAndStatus();
    const drawing = grid(
      (await draw("table", result, { totals: true, groupBy: ["status"] })).drawing,
    );
    const model = createGridModel(gridModelOptions(drawing, toHercegTable(result)));
    const header = model.row(0);
    if (header.kind !== "group") throw new Error("The first row is no group's.");
    const own = rowsWhere(result, "status", header.key[0]);
    expect(header.rows).toBe(own.length);
    const column = model.columnLayout.findIndex((each) => each.id === "count");
    const total = own.reduce((sum, row) => sum + Number(cell(result, "count", row)), 0);
    expect(model.textAt(0, column)).toBe(total.toLocaleString("en-US"));
    // Opened, its rows follow it; a click on it stands for its value.
    model.setExpanded(header.key, true);
    expect(model.row(1).kind).toBe("row");
    const click = gridGroupClick(model, { rowIndex: 0, column: "status" }, result);
    if (click === undefined) throw new Error("The group's row takes no click.");
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "status", value: header.key[0] },
    ]);
    expect(gridGroupClick(model, { rowIndex: 1, column: "status" }, result)).toBeUndefined();
  });

  it("stands for an exact number's digits on a group's row, and a boolean's value", async () => {
    const result = fixtures.makeResult(
      [
        { name: "big", displayName: "Big", baseType: "decimal", encoding: "string" },
        { name: "ok", displayName: "OK", baseType: "boolean" },
        { name: "id", displayName: "ID", baseType: "integer", kind: "raw" },
      ],
      [
        ["9007199254740993.10", true, 1],
        ["9007199254740993.10", false, 2],
        ["9007199254740993.20", true, 3],
      ],
    );
    const drawing = grid((await draw("table", result, { groupBy: ["big", "ok"] })).drawing);
    const model = createGridModel(gridModelOptions(drawing, toHercegTable(result)));
    model.expandAll();
    const named = (rowIndex: number) => {
      const click = gridGroupClick(model, { rowIndex, column: "big" }, result);
      return click === undefined ? undefined : clickedValues(click, { result, drawing });
    };
    expect(named(0)).toEqual([{ column: "big", value: "9007199254740993.1" }]);
    expect(named(1)).toEqual([
      { column: "big", value: "9007199254740993.1" },
      { column: "ok", value: true },
    ]);
  });

  it("groups a table that reads on in the database, each group with its rows' totals", async () => {
    const result = fixtures.revenueByCategoryAndStatus();
    const drawing = grid(
      (await draw("table", result, { totals: true, groupBy: ["status"] })).drawing,
    );
    const server = new WindowsFixture({
      columns: result.columns,
      rows: [...Array(result.rowCount).keys()].map((row) =>
        Object.fromEntries(
          result.columns.map((column) => [column.name, cell(result, column.name, row)]),
        ),
      ),
    });
    const options = remoteGridModelOptions(
      drawing,
      tableSource({ columns: result.columns, read: server.read }),
      {
        blockSize: 16,
      },
    );
    expect(options.query?.group).toEqual({
      by: ["status"],
      aggregate: Object.entries(drawing.totals ?? {}).map(([field, op]) => ({
        op,
        field,
        as: field,
      })),
    });
    const model = createRemoteGridModel({ ...options, settleDelay: 0 });
    model.setViewport(800, 400);
    for (
      let turn = 0;
      turn < 500 && !(model.rowCount > 0 && model.row(0).kind === "group");
      turn++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const header = model.row(0);
    if (header.kind !== "group") throw new Error("The first row is no group's.");
    expect(header.rows).toBe(rowsWhere(result, "status", header.key[0]).length);
    model.dispose();
  });
});
