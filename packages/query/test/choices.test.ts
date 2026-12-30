import { call, col, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addAggregation,
  addBreakout,
  type EditContext,
  groupingColumns,
  groupingsFor,
  measureColumns,
  measureExpr,
  measuresFor,
  newQuery,
  resolve,
  resultSort,
  type ScopeGroup,
  scope,
  sortByColumns,
  unitNow,
  wholeMeasures,
} from "../src/index.ts";
import { DATASOURCE, metadata, ordersQuery } from "./fixtures.ts";

const context: EditContext = { metadata };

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

describe("the columns a list offers", () => {
  const groups = scope(ordersQuery(), 0, "breakouts", metadata);
  const labels = (offered: readonly ScopeGroup[]) =>
    offered.map((group) => group.columns.map((column) => column.label));
  const measure = (fn: string) => measuresFor().find((choice) => choice.fn === fn)!;

  it("has a table's keys after its amounts, and a table of keys alone after the others", () => {
    const [own, ...others] = labels(measureColumns(measure("sum"), groups));
    expect(own).toEqual(["Total", "Quantity", "ID", "Product ID", "User ID"]);
    expect(others).toEqual([
      ["Product → Price", "Product → Vendor ID", "Product → ID"],
      ["User → ID"],
    ]);
    // Orders without its amounts: its keys go after the prices of its products.
    const keysOnly = groups.map((group) =>
      group.kind === "input"
        ? { ...group, columns: group.columns.filter(({ name }) => /(^|_)id$/.test(name)) }
        : group,
    );
    expect(labels(measureColumns(measure("avg"), keysOnly))[0]?.[0]).toBe("Product → Price");
  });

  it("has the keys last to group by, and in their place to count what is distinct", () => {
    const first = (offered: readonly ScopeGroup[]) => offered[0]?.columns.map(({ name }) => name);
    expect(first(groupingColumns(groups))).toEqual([
      "total",
      "quantity",
      "status",
      "created_at",
      "note",
      "id",
      "product_id",
      "user_id",
    ]);
    expect(first(measureColumns(measure("count-distinct"), groups))?.slice(0, 3)).toEqual([
      "id",
      "product_id",
      "user_id",
    ]);
  });

  it("are summarized whole for a search, amounts by their sums and keys by how many there are", () => {
    const whole = wholeMeasures(groups);
    const of = (column: string) =>
      whole.filter((each) => each.column === column).map((each) => each.label);
    expect(of("Total total").slice(0, 5)).toEqual([
      "Sum of Total",
      "Average of Total",
      "Minimum of Total",
      "Maximum of Total",
      "Distinct values of Total",
    ]);
    expect(of("Product ID product_id")[0]).toBe("Distinct values of Product ID");
    expect(of("Status status")[0]).toBe("Distinct values of Status");
    expect(of("Created at created_at")[0]).toBe("Minimum of Created at");
    expect(whole[0]?.label).toBe("Sum of Total");
    expect(whole.at(-1)?.label).toMatch(/ID$/);
    const query = addAggregation(ordersQuery(), 0, whole[0]!.expr, context).query;
    expect(resolve(query, metadata).stages[0]?.outputs[0]?.column.displayName).toBe(
      whole[0]?.label,
    );
  });
});

describe("groupingsFor", () => {
  it("groups a time by the unit that fits the period shown, or one a person names", () => {
    const choices = groupingsFor({ ref: col("created_at"), baseType: "datetime" });
    expect(choices.map((choice) => choice.label)).toEqual([
      "Automatic",
      "Minute",
      "Hour",
      "Day",
      "Week",
      "Month",
      "Quarter",
      "Year",
    ]);
    expect(choices.filter((choice) => choice.preferred).map((choice) => choice.expr)).toEqual([
      call("time-bucket", [col("created_at")], { unit: "auto" }),
    ]);
    // A date has no minutes or hours to group by.
    expect(
      groupingsFor({ ref: col("signed_up"), baseType: "date" }).map((choice) => choice.label),
    ).toEqual(["Automatic", "Day", "Week", "Month", "Quarter", "Year"]);
    const query = addBreakout(ordersQuery(), 0, choices[0]!.expr, context).query;
    expect(query.stages[0]?.breakouts?.[0]?.name).toBe("created_at_auto");
    expect(resolve(query, metadata).diagnostics).toEqual([]);
  });

  it("groups a number by its values first, or in bins", () => {
    const choices = groupingsFor({ ref: col("total"), baseType: "decimal" });
    expect(choices.map((choice) => [choice.kind, choice.label, choice.preferred])).toEqual([
      ["value", "Not binned", true],
      ["bins", "About 10 bins", false],
      ["bins", "About 50 bins", false],
      ["bins", "About 100 bins", false],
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
});

describe("unitNow", () => {
  const automatic = call("time-bucket", [col("created_at")], { unit: "auto" });
  const month = call("time-bucket", [col("created_at")], { unit: "month" });
  const inMarch = call("time-range", [
    col("created_at"),
    lit("2026-03-01", "date"),
    lit("2026-04-01", "date"),
  ]);

  it("says what an automatic grouping would take in the question as it stands", () => {
    const march = ordersQuery({
      filters: [inMarch],
      breakouts: [{ name: "at", expr: month }],
    });
    // Added to the step's groupings, or in the place of one of them.
    expect(unitNow(ordersQuery({ filters: [inMarch] }), { stage: 0 }, automatic, metadata)).toBe(
      "day",
    );
    expect(unitNow(march, { stage: 0, index: 0 }, automatic, metadata)).toBe("day");
    expect(unitNow(ordersQuery(), { stage: 0 }, automatic, metadata)).toBe("month");
  });

  it("has nothing to say of a unit a person named, or of a step there is not", () => {
    expect(unitNow(ordersQuery(), { stage: 0 }, month, metadata)).toBeUndefined();
    expect(unitNow(ordersQuery(), { stage: 3 }, automatic, metadata)).toBeUndefined();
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
