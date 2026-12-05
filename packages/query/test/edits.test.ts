import { call, col, custom, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addAggregation,
  addBreakout,
  addCustomColumn,
  addField,
  addFilter,
  addJoin,
  addOrderBy,
  addStage,
  type EditContext,
  removePart,
  removeStage,
  replacePart,
  resolve,
  setDisplayName,
  setFields,
  setLimit,
  setSource,
} from "../src/index.ts";
import { metadata, ordersQuery, QUESTION } from "./fixtures.ts";

const context: EditContext = { metadata };
const valid = (query: Parameters<typeof resolve>[0]) =>
  expect(resolve(query, metadata).diagnostics).toEqual([]);

describe("edits", () => {
  it("assigns names to the parts they add, once", () => {
    let query = ordersQuery();
    let result = addAggregation(query, 0, call("sum", [col("total")]), context);
    expect(result.name).toBe("sum_total");
    query = result.query;
    result = addAggregation(query, 0, call("count", []), context);
    query = result.query;
    result = addAggregation(query, 0, call("count", []), context);
    expect(result.name).toBe("count_2");
    query = result.query;
    result = addBreakout(
      query,
      0,
      call("time-bucket", [col("created_at")], { unit: "month" }),
      context,
    );
    expect(result.name).toBe("created_at_month");
    query = result.query;
    valid(query);
    expect(query.stages[0]!.aggregations!.map((part) => part.name)).toEqual([
      "sum_total",
      "count",
      "count_2",
    ]);

    // Replacing keeps the name, so later references stay bound.
    const replaced = replacePart(
      query,
      { stage: 0, clause: "breakouts", index: 0 },
      call("time-bucket", [col("created_at")], { unit: "year" }),
      context,
    );
    expect(replaced.query.stages[0]!.breakouts![0]!.name).toBe("created_at_month");
  });

  it("names custom columns from their display names, apart from what the stage reads", () => {
    const result = addCustomColumn(
      ordersQuery(),
      0,
      call("*", [col("total"), lit(2)]),
      "Total",
      context,
    );
    expect(result.name).toBe("total_2");
    expect(result.query.stages[0]!.custom).toEqual([
      { name: "total_2", expr: call("*", [col("total"), lit(2)]), displayName: "Total" },
    ]);
    valid(result.query);
  });

  it("aliases joins after the joined table", () => {
    const join = {
      source: { type: "table" as const, schema: "public", table: "people" },
      strategy: "left" as const,
      on: call("=", [col("user_id"), col("id", { join: "people" })]),
    };
    let result = addJoin(ordersQuery(), 0, join, context);
    expect(result.name).toBe("people");
    valid(result.query);
    result = addJoin(
      result.query,
      0,
      { ...join, on: call("=", [col("user_id"), col("id", { join: "people_2" })]) },
      context,
    );
    expect(result.name).toBe("people_2");
    valid(result.query);
    const question = addJoin(
      ordersQuery(),
      0,
      { source: { type: "question", questionId: QUESTION }, strategy: "inner", on: lit(true) },
      context,
    );
    expect(question.name).toBe("revenue_by_category");
  });

  it("drops later references to a removed part, and says so", () => {
    let query = ordersQuery({
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [
        { name: "sum_total", expr: call("sum", [col("total")]) },
        { name: "count", expr: call("count", []) },
      ],
      orderBy: [{ by: { type: "output", name: "sum_total" }, direction: "desc" }],
    });
    query = addStage(query);
    query = addFilter(query, 1, call(">", [col("sum_total"), lit(10)]), context).query;
    query = addFilter(query, 1, call(">", [col("count"), lit(1)]), context).query;
    valid(query);

    const result = removePart(query, { stage: 0, clause: "aggregations", index: 0 }, context);
    valid(result.query);
    expect(result.query.stages[0]!.orderBy).toBeUndefined();
    expect(result.query.stages[1]!.filters).toEqual([call(">", [col("count"), lit(1)])]);
    expect(result.dropped).toEqual([
      {
        stage: 0,
        clause: "orderBy",
        displayName: "Sort by Sum of Total",
        reason: "This step has no grouping or summary named sum_total.",
      },
      {
        stage: 1,
        clause: "filters",
        displayName: "Sum of Total > 10",
        reason: "There is no column named sum_total here.",
      },
    ]);
  });

  it("drops what depended on what was dropped, until the query settles", () => {
    const query = ordersQuery({
      joins: [
        {
          alias: "people",
          source: { type: "table", schema: "public", table: "people" },
          strategy: "left",
          on: call("=", [col("user_id"), col("id", { join: "people" })]),
        },
      ],
      custom: [{ name: "person", expr: col("name", { join: "people" }) }],
      filters: [call("=", [custom("person"), lit("Ana")]), call(">", [col("total"), lit(1)])],
    });
    valid(query);
    const result = removePart(query, { stage: 0, clause: "joins", index: 0 }, context);
    valid(result.query);
    expect(result.query.stages[0]).toEqual({ filters: [call(">", [col("total"), lit(1)])] });
    expect(result.dropped.map((part) => part.clause)).toEqual(["custom", "filters"]);
  });

  it("leaves parts that were broken before the edit, and the part it made", () => {
    const query = ordersQuery({ filters: [call("=", [col("gone"), lit(1)])] });
    const result = addFilter(query, 0, call("=", [col("also_gone"), lit(1)]), context);
    expect(result.dropped).toEqual([]);
    expect(result.query.stages[0]!.filters).toHaveLength(2);
  });

  it("turns a stage into a summary and back", () => {
    let query = ordersQuery({
      fields: [col("id"), col("total")],
      orderBy: [{ by: col("total"), direction: "asc" }],
    });
    let result = addAggregation(query, 0, call("count", []), context);
    // A column list and a sort by an input column do not fit a summary.
    expect(result.query.stages[0]).toEqual({
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    expect(result.dropped.map((part) => part.clause)).toEqual(["fields", "fields", "orderBy"]);
    query = addOrderBy(result.query, 0, { type: "output", name: "count" }, "desc", context).query;
    result = removePart(query, { stage: 0, clause: "aggregations", index: 0 }, context);
    expect(result.query.stages[0]).toEqual({});
    expect(result.dropped.map((part) => part.clause)).toEqual(["orderBy"]);
  });

  it("changes the source, keeping what still resolves", () => {
    const query = ordersQuery({
      filters: [call("=", [col("id"), lit(1)]), call(">", [col("total"), lit(1)])],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const result = setSource(
      query,
      { type: "table", schema: "public", table: "products" },
      context,
    );
    valid(result.query);
    expect(result.query.stages[0]!.filters).toEqual([call("=", [col("id"), lit(1)])]);
    expect(result.dropped).toHaveLength(1);
  });

  it("sets fields, limits, display names, and stages", () => {
    let query = addField(ordersQuery(), 0, col("category", { via: ["product_id"] }), context).query;
    expect(query.stages[0]!.fields).toHaveLength(8);
    valid(query);
    query = setFields(query, 0, [col("id")], context).query;
    expect(query.stages[0]!.fields).toEqual([col("id")]);
    query = setFields(query, 0, undefined, context).query;
    expect(query.stages[0]!.fields).toBeUndefined();
    expect(setLimit(query, 0, 0).stages[0]!.limit).toBe(1);
    expect(setLimit(setLimit(query, 0, 10), 0, undefined).stages[0]!.limit).toBeUndefined();

    query = addAggregation(query, 0, call("count", []), context).query;
    query = setDisplayName(query, { stage: 0, clause: "aggregations", index: 0 }, "Orders");
    expect(query.stages[0]!.aggregations![0]).toEqual({
      name: "count",
      expr: call("count", []),
      displayName: "Orders",
    });

    query = addStage(query);
    query = addFilter(query, 1, call(">", [col("count"), lit(1)]), context).query;
    query = addStage(query);
    query = addFilter(query, 2, call(">", [col("count"), lit(2)]), context).query;
    const removed = removeStage(query, 1, context);
    expect(removed.query.stages).toHaveLength(2);
    expect(removed.dropped).toEqual([]);
    expect(removeStage(query, 0, context).query).toBe(query);
  });

  it("leaves a query alone when the part does not exist", () => {
    const query = ordersQuery();
    expect(removePart(query, { stage: 3, clause: "filters", index: 0 }, context).query).toBe(query);
    expect(
      replacePart(query, { stage: 0, clause: "filters", index: 4 }, lit(true), context).query,
    ).toBe(query);
  });
});
