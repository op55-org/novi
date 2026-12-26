import type { StructuredQuery } from "@novi/core";
import { call, col, custom, lit, structuredQuerySchema } from "@novi/core";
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
  type EditResult,
  joinCondition,
  removeField,
  removePart,
  removeStage,
  replacePart,
  resolve,
  sentence,
  setDisplayName,
  setFields,
  setLimit,
  setSource,
  useDefaultFields,
} from "../src/index.ts";
import { metadata, ordersQuery, QUESTION } from "./fixtures.ts";

const context: EditContext = { metadata };
const valid = (query: StructuredQuery) => expect(resolve(query, metadata).diagnostics).toEqual([]);
/** The query of an edit that must have been made. */
const made = (result: EditResult): StructuredQuery => {
  expect(result.refused).toBeUndefined();
  return result.query;
};
const people = { type: "table" as const, schema: "public", table: "people" };
const products = { type: "table" as const, schema: "public", table: "products" };

describe("edits", () => {
  it("assigns names to the parts they add, once", () => {
    let query = ordersQuery();
    let result = addAggregation(query, 0, call("sum", [col("total")]), context);
    expect(result.name).toBe("sum_total");
    query = result.query;
    query = made(addAggregation(query, 0, call("count", []), context));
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
    const breakout = query.stages[0]!.breakouts![0]!;
    const replaced = replacePart(
      query,
      { stage: 0, clause: "breakouts", index: 0 },
      {
        ...breakout,
        name: "anything",
        expr: call("time-bucket", [col("created_at")], { unit: "year" }),
      },
      context,
    );
    expect(replaced.name).toBe("created_at_month");
    expect(made(replaced).stages[0]!.breakouts![0]).toEqual({
      name: "created_at_month",
      expr: call("time-bucket", [col("created_at")], { unit: "year" }),
    });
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

  it("drops later references to a removed part, and says so", () => {
    let query = ordersQuery({
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [
        { name: "sum_total", expr: call("sum", [col("total")]) },
        { name: "count", expr: call("count", []) },
      ],
      orderBy: [{ by: { type: "output", name: "sum_total" }, direction: "desc" }],
    });
    query = made(addStage(query));
    query = made(addFilter(query, 1, call(">", [col("sum_total"), lit(10)]), context));
    query = made(addFilter(query, 1, call(">", [col("count"), lit(1)]), context));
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
        displayName: "Sum of Total is more than 10",
        reason: "There is no column named sum_total here.",
      },
    ]);
  });

  it("names a filter it dropped with its times on the report's clock, as the sentence did", () => {
    const query = ordersQuery({
      filters: [call(">", [col("created_at"), lit("2026-03-05T14:30:00.000Z", "datetime")])],
    });
    valid(query);
    const timeZone = "America/New_York";
    const said = sentence(query, metadata, { timeZone }).find((part) => part.kind === "filter");
    expect(said?.text).toContain("March 5, 2026 at 09:30");
    const dropped = (given: EditContext) =>
      setSource(query, products, given).dropped[0]?.displayName;
    expect(dropped({ metadata, timeZone })).toBe(said?.text);
    expect(dropped(context)).toContain("March 5, 2026 at 14:30");
  });

  it("drops what depended on what was dropped, until the query settles", () => {
    const query = ordersQuery({
      joins: [
        {
          alias: "people",
          source: people,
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
    query = made(addOrderBy(result.query, 0, { type: "output", name: "count" }, "desc", context));
    result = removePart(query, { stage: 0, clause: "aggregations", index: 0 }, context);
    expect(result.query.stages[0]).toEqual({});
    expect(result.dropped.map((part) => part.clause)).toEqual(["orderBy"]);
  });

  it("changes the source, keeping what still resolves", () => {
    const query = ordersQuery({
      filters: [call("=", [col("id"), lit(1)]), call(">", [col("total"), lit(1)])],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const result = setSource(query, products, context);
    valid(result.query);
    expect(result.query.stages[0]!.filters).toEqual([call("=", [col("id"), lit(1)])]);
    expect(result.dropped).toHaveLength(1);
  });

  it("sets limits, display names, and stages", () => {
    let query = ordersQuery();
    expect(made(setLimit(query, 0, 0)).stages[0]!.limit).toBe(1);
    expect(
      made(setLimit(made(setLimit(query, 0, 10)), 0, undefined)).stages[0]!.limit,
    ).toBeUndefined();
    expect(setLimit(query, 0, Number.NaN)).toEqual({
      query,
      dropped: [],
      refused: "A limit must be a number of rows.",
    });

    query = made(addAggregation(query, 0, call("count", []), context));
    const renamed = setDisplayName(
      query,
      { stage: 0, clause: "aggregations", index: 0 },
      " Orders ",
    );
    expect(renamed.name).toBe("count");
    query = made(renamed);
    expect(query.stages[0]!.aggregations![0]).toEqual({
      name: "count",
      expr: call("count", []),
      displayName: "Orders",
    });
    expect(
      setDisplayName(query, { stage: 0, clause: "aggregations", index: 0 }, "x".repeat(256))
        .refused,
    ).toBe("A name can be at most 255 characters.");

    query = made(addStage(query));
    query = made(addFilter(query, 1, call(">", [col("count"), lit(1)]), context));
    query = made(addStage(query));
    query = made(addFilter(query, 2, call(">", [col("count"), lit(2)]), context));
    const removed = removeStage(query, 1, context);
    expect(removed.query.stages).toHaveLength(2);
    expect(removed.dropped).toEqual([]);
    expect(removeStage(query, 0, context)).toEqual({
      query,
      dropped: [],
      refused: "The first step reads the data and cannot be removed.",
    });

    let full = ordersQuery();
    for (let i = 1; i < 16; i++) full = made(addStage(full));
    expect(addStage(full).refused).toBe("A question can have at most 16 steps.");
  });
});

describe("refused edits", () => {
  const query = ordersQuery({ filters: [call("=", [col("status"), lit("paid")])] });

  it("refuse a stage or part that is not there, the same way for every edit", () => {
    // Before, addFilter and addOrderBy threw here while other edits returned the query.
    for (const stage of [1, -1, 0.5, Number.NaN]) {
      for (const result of [
        addFilter(query, stage, lit(true), context),
        addOrderBy(query, stage, col("id"), "asc", context),
        addBreakout(query, stage, col("status"), context),
        addAggregation(query, stage, call("count", []), context),
        addCustomColumn(query, stage, lit(1), "One", context),
        addJoin(query, stage, { source: people, strategy: "left" }, context),
        addField(query, stage, col("id"), context),
        removeField(query, stage, col("id"), context),
        setFields(query, stage, [col("id")], context),
        useDefaultFields(query, stage, context),
        setLimit(query, stage, 5),
        removeStage(query, stage, context),
      ]) {
        expect(result).toEqual({
          query,
          dropped: [],
          refused: "That step is no longer in the question.",
        });
      }
    }
    for (const index of [1, -1, 0.5]) {
      const ref = { stage: 0, clause: "filters" as const, index };
      for (const result of [
        removePart(query, ref, context),
        replacePart(query, ref, lit(true), context),
        setDisplayName(query, ref, "x"),
      ]) {
        expect(result).toEqual({
          query,
          dropped: [],
          refused: "That part is no longer in the question.",
        });
      }
    }
  });

  it("refuse a value its clause cannot hold", () => {
    const filter = { stage: 0, clause: "filters" as const, index: 0 };
    expect(replacePart(query, filter, { by: col("id"), direction: "asc" }, context).refused).toBe(
      "That cannot be used as a filter.",
    );
    const summary = ordersQuery({ aggregations: [{ name: "count", expr: call("count", []) }] });
    const aggregation = { stage: 0, clause: "aggregations" as const, index: 0 };
    expect(replacePart(summary, aggregation, call("sum", [col("total")]), context).refused).toBe(
      "That cannot be used as a summary.",
    );
    expect(addFilter(query, 0, col(""), context).refused).toBe("That cannot be used as a filter.");
    expect(
      replacePart(summary, aggregation, { name: "x", expr: call("sum", [col("total")]) }, context)
        .query.stages[0]!.aggregations,
    ).toEqual([{ name: "count", expr: call("sum", [col("total")]) }]);
  });

  it("refuse more parts than the schema allows", () => {
    let many = ordersQuery();
    for (let i = 0; i < 32; i++) many = made(addOrderBy(many, 0, col("id"), "asc", context));
    expect(addOrderBy(many, 0, col("id"), "asc", context).refused).toBe(
      "A step can have at most 32 sorts.",
    );
  });
});

describe("columns of an unsummarized stage", () => {
  it("start the list from the default columns", () => {
    const query = made(
      addField(ordersQuery(), 0, col("category", { via: ["product_id"] }), context),
    );
    expect(query.stages[0]!.fields).toHaveLength(8);
    valid(query);
    // A `details` column is not among the defaults.
    expect(removeField(ordersQuery(), 0, col("note"), context).refused).toBe(
      "That column is not among the step's columns.",
    );
    const hidden = made(removeField(ordersQuery(), 0, col("status"), context));
    expect(hidden.stages[0]!.fields).toEqual([
      col("id"),
      col("product_id"),
      col("user_id"),
      col("total"),
      col("quantity"),
      col("created_at"),
    ]);
  });

  it("never remove the last column; going back to the defaults is its own edit", () => {
    const query = made(setFields(ordersQuery(), 0, [col("id"), col("total")], context));
    const one = made(removePart(query, { stage: 0, clause: "fields", index: 0 }, context));
    expect(one.stages[0]!.fields).toEqual([col("total")]);
    // Before, this removed the list and so restored every default column.
    expect(removePart(one, { stage: 0, clause: "fields", index: 0 }, context)).toEqual({
      query: one,
      dropped: [],
      refused: "A question needs at least one column.",
    });
    expect(removeField(one, 0, col("total"), context).refused).toBe(
      "A question needs at least one column.",
    );
    expect(setFields(one, 0, [], context).refused).toBe("A question needs at least one column.");
    expect(made(useDefaultFields(one, 0, context)).stages[0]!.fields).toBeUndefined();
  });

  it("are not chosen in a summarized stage", () => {
    const summary = ordersQuery({ aggregations: [{ name: "count", expr: call("count", []) }] });
    expect(addField(summary, 0, col("id"), context).refused).toMatch(/summarized/);
  });
});

describe("joins", () => {
  it("allocate the alias and pass it to the condition", () => {
    const join = {
      source: people,
      strategy: "left" as const,
      on: (alias: string) => call("=", [col("user_id"), col("id", { join: alias })]),
    };
    let result = addJoin(ordersQuery(), 0, join, context);
    expect(result.name).toBe("people");
    valid(result.query);
    result = addJoin(result.query, 0, join, context);
    expect(result.name).toBe("people_2");
    expect(result.query.stages[0]!.joins![1]!.on).toEqual(
      call("=", [col("user_id"), col("id", { join: "people_2" })]),
    );
    valid(result.query);
    const question = addJoin(
      ordersQuery(),
      0,
      {
        source: { type: "question", questionId: QUESTION },
        strategy: "inner",
        on: () => lit(true),
      },
      context,
    );
    expect(question.name).toBe("revenue_by_category");
  });

  it("suggest the condition from a foreign key in either direction", () => {
    // Orders refers to products.
    const forward = joinCondition(ordersQuery(), 0, products, context);
    expect(forward?.("p")).toEqual(call("=", [col("product_id"), col("id", { join: "p" })]));
    // Orders refers to products, read from products.
    const productsQuery: StructuredQuery = { ...ordersQuery(), source: products };
    const orders = { type: "table" as const, schema: "public", table: "orders" };
    const backward = joinCondition(productsQuery, 0, orders, context);
    expect(backward?.("o")).toEqual(call("=", [col("id"), col("product_id", { join: "o" })]));
    // Without a condition, addJoin uses the suggestion.
    const added = made(addJoin(productsQuery, 0, { source: orders, strategy: "left" }, context));
    expect(added.stages[0]!.joins).toEqual([
      {
        alias: "orders",
        source: orders,
        strategy: "left",
        on: call("=", [col("id"), col("product_id", { join: "orders" })]),
      },
    ]);
    valid(added);
    // A question's columns carry the fields they come from.
    const summary = ordersQuery({
      breakouts: [{ name: "product_id", expr: col("product_id") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    expect(joinCondition(summary, 0, products, context)).toBeDefined();
  });

  it("suggest nothing when no single key links the two", () => {
    const vendors = { type: "table" as const, schema: "public", table: "vendors" };
    expect(joinCondition(ordersQuery(), 0, vendors, context)).toBeUndefined();
    const self = joinCondition(
      ordersQuery(),
      0,
      { type: "table", schema: "public", table: "orders" },
      context,
    );
    expect(self).toBeUndefined();
    expect(joinCondition(ordersQuery(), 3, products, context)).toBeUndefined();
    const vendorsQuery: StructuredQuery = { ...ordersQuery(), source: vendors };
    expect(addJoin(vendorsQuery, 0, { source: people, strategy: "left" }, context).refused).toBe(
      "Novi found no single key that links these. Choose the columns whose values must match.",
    );
  });
});

describe("edits and resolve", () => {
  it("make questions that resolve with no new problems, and that parse", () => {
    const steps: ((query: StructuredQuery) => EditResult)[] = [
      (q) => addFilter(q, 0, call("=", [col("status"), lit("paid")]), context),
      (q) => addJoin(q, 0, { source: people, strategy: "left" }, context),
      (q) => addCustomColumn(q, 0, call("*", [col("total"), lit(2)]), "Double", context),
      (q) => addBreakout(q, 0, col("name", { join: "people" }), context),
      (q) => addAggregation(q, 0, call("sum", [custom("double")]), context),
      (q) => addOrderBy(q, 0, { type: "output", name: "sum_double" }, "desc", context),
      (q) => setLimit(q, 0, 10),
      (q) => addStage(q),
      (q) => addFilter(q, 1, call(">", [col("sum_double"), lit(100)]), context),
      (q) =>
        replacePart(
          q,
          { stage: 0, clause: "filters", index: 0 },
          call("!=", [col("status"), lit("paid")]),
          context,
        ),
      (q) => removePart(q, { stage: 0, clause: "orderBy", index: 0 }, context),
      (q) => removeStage(q, 1, context),
    ];
    let query = ordersQuery();
    for (const step of steps) {
      const result = step(query);
      query = made(result);
      expect(result.dropped).toEqual([]);
      valid(query);
      expect(structuredQuerySchema.safeParse(query).success).toBe(true);
    }
  });
});
