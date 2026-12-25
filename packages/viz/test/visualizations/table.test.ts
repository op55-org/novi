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
  NUMBER_WIDTH_MOST,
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

describe("a number column's first width", () => {
  const result = fixtures.makeResult(
    [
      {
        name: "exact",
        displayName: "Exact",
        baseType: "integer",
        encoding: "string",
        role: "measure",
      },
      { name: "code", displayName: "Code", baseType: "integer", encoding: "string" },
      { name: "small", displayName: "Small", baseType: "integer" },
      { name: "huge", displayName: "Huge", baseType: "decimal", encoding: "string" },
      { name: "named", displayName: "Orders shipped late this quarter", baseType: "integer" },
      { name: "label", displayName: "Label", baseType: "string" },
    ],
    [
      ["9007199254740993", "9007199254740993", 1, "123456789012345678901234567890123456.5", 2, "a"],
      ["9007199254740994", "9007199254740994", 22, "1", 3, "b"],
    ],
  );
  const widths = (drawing: Drawing) =>
    Object.fromEntries(
      (drawing as GridDrawing).columns.map((column) => [column.column, column.width]),
    );

  it("fits the widest number of the rows and the heading, up to a most, the same for a table that reads on", async () => {
    const shown = widths((await draw("table", result)).drawing);
    // Two neighbours past 2^53 are not cut where they first show ("9,007,199,254,740,993" needs
    // 150 pixels), where a number's first width was 120.
    expect(shown.exact).toBeGreaterThanOrEqual(150);
    expect(shown.exact).toBeLessThan(NUMBER_WIDTH_MOST);
    // A dimension's whole numbers are written without separators ("9007199254740993").
    expect(shown.code).toBeGreaterThan(120);
    expect(shown.code).toBeLessThan(shown.exact ?? 0);
    expect(shown.small).toBe(120);
    // Past the most, a number is cut; its title and its copy hold it whole.
    expect(shown.huge).toBe(NUMBER_WIDTH_MOST);
    // A heading wider than the numbers under it.
    expect(shown.named).toBeGreaterThan(200);
    expect(shown.label).toBe(180);
    const cut = { ...result, truncated: true, readsOn: true as const };
    expect(widths((await draw("table", cut)).drawing)).toEqual(shown);
    // Written in the column's format: places past what a number's 120 holds, a wider column.
    const placed = await draw("table", result, {
      columns: {
        small: { display: { format: { minimumFractionDigits: 16, maximumFractionDigits: 16 } } },
      },
    });
    expect(widths(placed.drawing).small).toBeGreaterThan(120);
  });

  it("is the width a person or a saved setting gave", async () => {
    const saved = await draw("table", result, { widths: { exact: 90, huge: 400 } });
    expect(widths(saved.drawing)).toMatchObject({ exact: 90, huge: 400 });
  });

  it("fits a column the rows are grouped by to its group rows: toggle, value, and count", async () => {
    const plain = widths((await draw("table", result)).drawing);
    const grouped = widths((await draw("table", result, { groupBy: ["exact"] })).drawing);
    expect(grouped.exact).toBeGreaterThan(plain.exact ?? 0);
  });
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
    const sum = own.reduce((sum, row) => sum + Number(cell(result, "count", row)), 0);
    expect(model.textAt(0, column)).toBe(sum.toLocaleString("en-US"));
    // Opened, its rows follow it; a click on it stands for its value.
    model.setExpanded(header.key, true);
    expect(model.row(1).kind).toBe("row");
    const click = gridGroupClick(model, { rowIndex: 0, column: "status" }, result);
    if (click === undefined) throw new Error("The group's row takes no click.");
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "status", value: header.key[0] },
    ]);
    expect(gridGroupClick(model, { rowIndex: 1, column: "status" }, result)).toBeUndefined();
    // A click on its total is on a number of its rows' groups: every one there is of its value,
    // unless the result was cut short.
    const total = (of: ResultSet) => {
      const at = gridGroupClick(model, { rowIndex: 0, column: "count" }, of);
      return at && clickedValues(at, { result: of, drawing });
    };
    const status = { column: "status", value: header.key[0] };
    const of = own.map((row) => [
      { column: "product__category", value: cell(result, "product__category", row) },
      { column: "status", value: cell(result, "status", row) },
    ]);
    expect(total(result)).toEqual([status, { column: "count", of, whole: true }]);
    expect(total({ ...result, truncated: true })).toEqual([status, { column: "count", of }]);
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
