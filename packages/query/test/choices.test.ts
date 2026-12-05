import { call, col } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addAggregation,
  addBreakout,
  defaultTimeUnit,
  type EditContext,
  groupingsFor,
  measureExpr,
  measuresFor,
  newQuery,
  resolve,
  resultSort,
  sortByColumns,
} from "../src/index.ts";
import { DATASOURCE, metadata, ordersQuery } from "./fixtures.ts";

const context: EditContext = { metadata };
const DAY = 24 * 60 * 60 * 1000;

describe("measuresFor", () => {
  it("lists Count of rows, then the common summaries of one column, then the rest", () => {
    expect(measuresFor().map((choice) => choice.displayName)).toEqual([
      "Count of rows",
      "Sum",
      "Average",
      "Minimum",
      "Maximum",
      "Distinct values",
      "Median",
      "Variance",
      "Standard deviation",
      "Approximate number of distinct values",
    ]);
  });

  it("offers for a type only what summarizes it", () => {
    expect(measuresFor("string").map((choice) => choice.fn)).toEqual([
      "count",
      "min",
      "max",
      "count-distinct",
      "approx-distinct",
    ]);
    expect(measuresFor("boolean").map((choice) => choice.fn)).toEqual([
      "count",
      "count-distinct",
      "approx-distinct",
    ]);
  });

  it("leaves out what the data source cannot run", () => {
    const supports = new Set(["count", "sum"]);
    expect(measuresFor(undefined, { supports }).map((choice) => choice.fn)).toEqual([
      "count",
      "sum",
    ]);
  });

  it("makes expressions that resolve", () => {
    const [count, sum] = measuresFor();
    expect(measureExpr(count!)).toEqual(call("count", []));
    const query = addAggregation(ordersQuery(), 0, measureExpr(sum!, col("total")), context).query;
    expect(resolve(query, metadata).diagnostics).toEqual([]);
  });
});

describe("groupingsFor", () => {
  it("groups a time by units, preferring one that fits its range", () => {
    const choices = groupingsFor({
      ref: col("created_at"),
      baseType: "datetime",
      fingerprint: { min: 0, max: 3 * 365 * DAY },
    });
    expect(choices.map((choice) => choice.label)).toEqual([
      "Hour",
      "Day",
      "Week",
      "Month",
      "Quarter",
      "Year",
    ]);
    expect(choices.find((choice) => choice.preferred)?.expr).toEqual(
      call("time-bucket", [col("created_at")], { unit: "month" }),
    );
  });

  it("groups a number by its values first, or in bins", () => {
    const choices = groupingsFor({ ref: col("total"), baseType: "decimal" });
    expect(choices.map((choice) => [choice.kind, choice.label, choice.preferred])).toEqual([
      ["value", "Not binned", true],
      ["bins", "10 bins", false],
      ["bins", "50 bins", false],
      ["bins", "100 bins", false],
    ]);
    const query = addBreakout(ordersQuery(), 0, choices[1]!.expr, context).query;
    expect(resolve(query, metadata).diagnostics).toEqual([]);
  });

  it("groups a key by its values", () => {
    expect(groupingsFor({ ref: col("id"), baseType: "integer", semanticType: "key" })).toEqual([
      { kind: "value", label: "", expr: col("id"), preferred: true },
    ]);
  });

  it("groups other columns by their values", () => {
    expect(groupingsFor({ ref: col("status"), baseType: "string" })).toEqual([
      { kind: "value", label: "", expr: col("status"), preferred: true },
    ]);
  });

  it("picks a unit from the range, and a month without one", () => {
    expect(defaultTimeUnit(null)).toBe("month");
    expect(defaultTimeUnit({ min: 0, max: DAY })).toBe("hour");
    expect(defaultTimeUnit({ min: 0, max: DAY }, true)).toBe("day");
    expect(defaultTimeUnit({ min: 0, max: 30 * DAY })).toBe("day");
    expect(defaultTimeUnit({ min: 0, max: 200 * DAY })).toBe("week");
    expect(defaultTimeUnit({ min: 0, max: 20 * 365 * DAY })).toBe("quarter");
    expect(defaultTimeUnit({ min: 0, max: 80 * 365 * DAY })).toBe("year");
  });
});

describe("newQuery", () => {
  it("reads a source's rows", () => {
    const query = newQuery(DATASOURCE, { type: "table", schema: "public", table: "orders" });
    expect(resolve(query, metadata).diagnostics).toEqual([]);
    expect(query.stages).toEqual([{}]);
  });
});

describe("sorting by a result's columns", () => {
  it("sorts rows by a column of the table, and reads it back", () => {
    const result = sortByColumns(ordersQuery(), [{ column: "total", direction: "desc" }], context);
    expect(result.refused).toBeUndefined();
    expect(result.query.stages[0]?.orderBy).toEqual([{ by: col("total"), direction: "desc" }]);
    expect(resultSort(result.query, metadata)).toEqual([{ column: "total", direction: "desc" }]);
  });

  it("sorts a column reached through a key by its name in the result", () => {
    const result = sortByColumns(
      {
        ...ordersQuery(),
        stages: [{ fields: [col("id"), col("category", { via: ["product_id"] })] }],
      },
      [{ column: "product_id__category", direction: "asc" }],
      context,
    );
    expect(result.query.stages[0]?.orderBy).toEqual([
      { by: col("category", { via: ["product_id"] }), direction: "asc" },
    ]);
    expect(resultSort(result.query, metadata)).toEqual([
      { column: "product_id__category", direction: "asc" },
    ]);
  });

  it("sorts a summary by its outputs, and removes sorts given none", () => {
    let query = addAggregation(ordersQuery(), 0, call("sum", [col("total")]), context).query;
    query = addBreakout(query, 0, col("status"), context).query;
    expect(resultSort(query, metadata)).toEqual([]);
    query = sortByColumns(query, [{ column: "sum_total", direction: "desc" }], context).query;
    expect(query.stages[0]?.orderBy).toEqual([
      { by: { type: "output", name: "sum_total" }, direction: "desc" },
    ]);
    expect(resultSort(query, metadata)).toEqual([{ column: "sum_total", direction: "desc" }]);
    query = sortByColumns(query, [], context).query;
    expect(query.stages[0]?.orderBy).toBeUndefined();
  });

  it("refuses a column the result does not have", () => {
    const result = sortByColumns(ordersQuery(), [{ column: "nope", direction: "asc" }], context);
    expect(result.refused).toBe("That column cannot be sorted by.");
    expect(result.query).toEqual(ordersQuery());
  });
});
