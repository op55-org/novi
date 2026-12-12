import type { GridColumn } from "herceg/grid";
import { describe, expect, it } from "vitest";
import { keptColumns } from "../../src/features/visualization/drawing/columnLayout.ts";

const given: GridColumn[] = [
  { field: "id", width: 120 },
  { field: "status", width: 180 },
  { field: "amount", width: 120, hidden: false },
];
// The person moved id last, widened it, and hid amount.
const left: GridColumn[] = [
  { field: "status", width: 180 },
  { field: "amount", width: 120, hidden: true },
  { field: "id", width: 152 },
];

describe("a grid's columns given anew", () => {
  it("keeps where the person put each column, its width, and its hiding, where the drawing gives it as before", () => {
    expect(keptColumns(given, given, left)).toEqual(left);
    // A title changed: the column takes it, and keeps its width and place.
    const titled = given.map((column) =>
      column.field === "id" ? { ...column, title: "Order" } : column,
    );
    expect(keptColumns(given, titled, left).at(-1)).toEqual({
      field: "id",
      width: 152,
      title: "Order",
    });
  });

  it("takes what the drawing itself changed: a saved width, a column shown in the settings", () => {
    const changed = given.map((column) =>
      column.field === "id"
        ? { ...column, width: 200 }
        : column.field === "amount"
          ? { ...column, hidden: false, width: 140 }
          : column,
    );
    expect(keptColumns(given, changed, left)).toEqual([
      { field: "status", width: 180 },
      { field: "amount", width: 140, hidden: true },
      { field: "id", width: 200 },
    ]);
    const shown = given.map((column) =>
      column.field === "amount" ? { ...column, hidden: true } : column,
    );
    expect(keptColumns(shown, given, left)[1]).toEqual({
      field: "amount",
      width: 120,
      hidden: false,
    });
  });

  it("places a column that came after its neighbor in the drawing, drops one that went, and takes the drawing's order where it reordered its columns", () => {
    const more = [...given.slice(0, 1), { field: "placed", width: 168 }, ...given.slice(1)];
    expect(keptColumns(given, more, left).map((column) => column.field)).toEqual([
      "status",
      "amount",
      "id",
      "placed",
    ]);
    const fewer = given.filter((column) => column.field !== "status");
    expect(keptColumns(given, fewer, left).map((column) => column.field)).toEqual(["amount", "id"]);
    const reordered = [given[2], given[0], given[1]].flatMap((column) =>
      column === undefined ? [] : [column],
    );
    expect(keptColumns(given, reordered, left)).toEqual([
      { field: "amount", width: 120, hidden: true },
      { field: "id", width: 152 },
      { field: "status", width: 180 },
    ]);
  });

  it("is the drawing's columns where the grid was given none before", () => {
    expect(keptColumns(undefined, given, left)).toEqual(given);
  });
});
