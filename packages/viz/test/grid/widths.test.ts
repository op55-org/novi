import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawWith,
  pivotModelOptions,
  toHercegTable,
} from "../../src/index.ts";

/**
 * A grid's columns are as wide as their kind of values needs written in
 * full, in a pivot table as in a table: Herceg's grids do not size
 * columns to what they hold, and their default cuts a date and time short.
 */

const registry = createVisualizationRegistry(builtinVisualizations());

/** The first and last order of each status and channel: a date and time, and a text, in each cell. */
function firstAndLast() {
  const at = Date.UTC(2023, 11, 18, 22, 42);
  return fixtures.makeResult(
    [
      { name: "status", displayName: "Status", baseType: "string" },
      { name: "channel", displayName: "Channel", baseType: "string" },
      {
        name: "min_created_at",
        displayName: "Minimum of Created at",
        baseType: "datetime",
        kind: "aggregation",
        role: "measure",
      },
      {
        name: "min_product__title",
        displayName: "Min of Product → Title",
        baseType: "string",
        kind: "aggregation",
        role: "measure",
      },
    ],
    [
      ["Cancelled", "Marketplace", at, "Bread knife"],
      ["Cancelled", "Mobile app", at + 86_400_000, "Kite"],
      ["Shipped", "Marketplace", at + 2 * 86_400_000, "Atlas of trees"],
    ],
  );
}
const context = {
  timeZone: "UTC",
  locale: "en-US",
  width: 960,
  height: 540,
  mode: "static",
  theme: "light",
} as const;

describe("the widths of a pivot table's columns", () => {
  it("fit what each measure and the rows hold: a time, a text", async () => {
    const result = firstAndLast();
    const pivot = await registry.load("pivot");
    const drawn = drawWith(pivot, "pivot", result, {}, context);
    if (drawn.drawing.kind !== "pivot") throw new Error(`A ${drawn.drawing.kind} is drawn.`);
    const widths = Object.fromEntries(
      drawn.drawing.measures.map((measure) => [measure.column, measure.width]),
    );
    expect(widths).toEqual({ min_created_at: 168, min_product__title: 180 });
    expect(drawn.drawing.rowsWidth).toBe(180);

    // Herceg's model is given them: its default, 120 pixels, cuts "Dec 18, 2023, 10:42 PM" short.
    const options = pivotModelOptions(drawn.drawing, toHercegTable(result));
    expect(options.aggregates?.min_created_at?.width).toBe(168);
    expect(options.aggregates?.min_product__title?.width).toBe(180);
    expect(options.rowColumn?.width).toBe(180);
  });

  it("are a table's widths for the same columns", async () => {
    const result = firstAndLast();
    const table = await registry.load("table");
    const drawn = drawWith(table, "table", result, {}, context);
    if (drawn.drawing.kind !== "grid") throw new Error(`A ${drawn.drawing.kind} is drawn.`);
    const widths = Object.fromEntries(
      drawn.drawing.columns.map((each) => [each.column, each.width]),
    );
    expect(widths.min_created_at).toBe(168);
    expect(widths.min_product__title).toBe(180);
  });
});
