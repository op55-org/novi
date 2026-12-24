import type { Join, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_FUNCTIONS,
  createFunctionRegistry,
  define,
  hasErrors,
  param,
  resolve,
  sentence,
} from "../src/index.ts";
import { metadata, ordersQuery, QUESTION } from "./fixtures.ts";

const productsQuery = (stage: Stage): StructuredQuery => ({
  ...ordersQuery(stage),
  source: { type: "table", schema: "public", table: "products" },
});
const ordersJoin: Join = {
  alias: "orders",
  source: { type: "table", schema: "public", table: "orders" },
  strategy: "left",
  on: call("=", [col("id"), col("product_id", { join: "orders" })]),
};
const productsJoin: Join = {
  alias: "products",
  source: { type: "table", schema: "public", table: "products" },
  strategy: "left",
  on: call("=", [col("product_id"), col("id", { join: "products" })]),
};
const warnings = (query: StructuredQuery) =>
  resolve(query, metadata).diagnostics.filter((d) => d.severity === "warning");

const peopleByStatus: Join = {
  alias: "people",
  source: { type: "table", schema: "public", table: "people" },
  strategy: "inner",
  on: call("=", [col("status"), col("name", { join: "people" })]),
};
const messages = (query: StructuredQuery, options?: Parameters<typeof resolve>[2]) =>
  resolve(query, metadata, options).diagnostics.map((d) => [d.path, d.message]);

describe("joins that repeat rows", () => {
  it("warn once, on the join, naming the summaries it changes, without changing the answer", () => {
    // Products priced 2.5, 10, and 7.25 with 3, 2, and 2 matching orders: the
    // sum is 42 (each price once per order), where the person meant 19.75.
    const query = productsQuery({
      joins: [ordersJoin],
      aggregations: [
        { name: "sum_price", expr: call("sum", [col("price")]) },
        { name: "count", expr: call("count", []) },
      ],
    });
    const diagnostics = resolve(query, metadata).diagnostics;
    expect(diagnostics).toEqual([
      {
        path: "stages[0].joins[0]",
        code: "join-repeats-rows",
        message:
          "Orders can match a row of Products several times, so Sum of Price and Count count those rows more than once. To count each row once, join a question that summarizes Orders instead.",
        severity: "warning",
      },
    ]);
    // A warning never prevents a run.
    expect(hasErrors(diagnostics)).toBe(false);
    // The sentence carries it on the join, and on no summary.
    const parts = sentence(query, metadata);
    expect(parts.find((part) => part.kind === "join")).toMatchObject({
      severity: "warning",
      diagnostics: [{ code: "join-repeats-rows" }],
    });
    for (const part of parts.filter((part) => part.kind === "measure")) {
      expect(part.diagnostics).toEqual([]);
    }
  });

  it("name only the summaries a repeated row changes, by the names the sentence gives them", () => {
    const query = ordersQuery({
      joins: [peopleByStatus],
      aggregations: [
        { name: "sum_total", expr: call("sum", [col("total")]) },
        { name: "max_total", expr: call("max", [col("total")]) },
        { name: "buyers", expr: call("count-distinct", [col("user_id")]) },
        { name: "people", expr: call("count", [col("id", { join: "people" })]) },
        { name: "half", expr: call("/", [call("sum", [col("quantity")]), lit(2)]) },
        { name: "named", displayName: "Units", expr: call("sum", [col("quantity")]) },
      ],
    });
    expect(messages(query)).toEqual([
      [
        "stages[0].joins[0]",
        "People can match a row of Orders several times, so Sum of Total, Sum of Quantity ÷ 2 and Units count those rows more than once. To count each row once, join a question that summarizes People instead.",
      ],
    ]);
  });

  it("say nothing for a join that changes no summary, or a question without summaries", () => {
    const safe = ordersQuery({
      joins: [peopleByStatus],
      aggregations: [
        { name: "max_total", expr: call("max", [col("total")]) },
        { name: "buyers", expr: call("count-distinct", [col("user_id")]) },
        { name: "avg_age", expr: call("avg", [col("id", { join: "people" })]) },
      ],
    });
    expect(resolve(safe, metadata).diagnostics).toEqual([]);
    expect(resolve(ordersQuery({ joins: [peopleByStatus] }), metadata).diagnostics).toEqual([]);
  });

  it("warn for each join that repeats rows, each naming what it changes", () => {
    const query = productsQuery({
      joins: [
        ordersJoin,
        { ...peopleByStatus, on: call("=", [col("title"), col("name", { join: "people" })]) },
      ],
      aggregations: [
        { name: "sum_price", expr: call("sum", [col("price")]) },
        { name: "quantity", expr: call("sum", [col("quantity", { join: "orders" })]) },
      ],
    });
    expect(messages(query)).toEqual([
      [
        "stages[0].joins[0]",
        "Orders can match a row of Products several times, so Sum of Price counts those rows more than once. To count each row once, join a question that summarizes Orders instead.",
      ],
      [
        "stages[0].joins[1]",
        "People can match a row of Products several times, so Sum of Price and Sum of Orders → Quantity count those rows more than once. To count each row once, join a question that summarizes People instead.",
      ],
    ]);
  });

  it("name what it is sure of, and say others may be changed, for an aggregate it cannot place", () => {
    const registry = createFunctionRegistry(BUILTIN_FUNCTIONS);
    registry.register(
      define({
        name: "mode",
        kind: "aggregate",
        category: "aggregate",
        displayName: "Most common",
        params: [param("value", "any")],
        returns: "same",
      }),
    );
    const sure = { name: "sum_total", expr: call("sum", [col("total")]) };
    const unsure = { name: "mode", expr: call("mode", [col("status")]) };
    const query = (aggregations: Stage["aggregations"]) =>
      ordersQuery({ joins: [peopleByStatus], aggregations });
    const said = (aggregations: Stage["aggregations"]) =>
      messages(query(aggregations), { functions: registry }).map(([, message]) => message);
    expect(said([sure, unsure])).toEqual([
      "People can match a row of Orders several times, so Sum of Total counts those rows more than once, and other summaries may too. To count each row once, join a question that summarizes People instead.",
    ]);
    expect(said([unsure])).toEqual([
      "People can match a row of Orders several times, so some summaries may count those rows more than once. To count each row once, join a question that summarizes People instead.",
    ]);
    // Of the join's own rows, it cannot be changed.
    expect(said([{ name: "mode", expr: call("mode", [col("name", { join: "people" })]) }])).toEqual(
      [],
    );
  });

  it("do not warn when the join matches at most one row: the joined table's key", () => {
    const query = ordersQuery({
      joins: [productsJoin],
      aggregations: [
        { name: "sum_total", expr: call("sum", [col("total")]) },
        { name: "avg_price", expr: call("avg", [col("price", { join: "products" })]) },
      ],
    });
    expect(resolve(query, metadata).diagnostics).toEqual([]);
    // The key may be one of several conditions, on either side.
    const both = ordersQuery({
      joins: [
        {
          ...productsJoin,
          on: call("and", [
            call("=", [col("id", { join: "products" }), col("product_id")]),
            call("not-null", [col("title", { join: "products" })]),
          ]),
        },
      ],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    });
    expect(warnings(both)).toEqual([]);
  });

  it("do not warn for columns reached through foreign keys", () => {
    const query = ordersQuery({
      aggregations: [
        { name: "sum_price", expr: call("sum", [col("price", { via: ["product_id"] })]) },
        { name: "sum_total", expr: call("sum", [col("total")]) },
      ],
    });
    expect(resolve(query, metadata).diagnostics).toEqual([]);
  });

  it("know a question returns one row for each value of its one grouping", () => {
    const query = ordersQuery({
      joins: [
        {
          alias: "q",
          source: { type: "question", questionId: QUESTION },
          strategy: "left",
          on: call("=", [col("category", { via: ["product_id"] }), col("category", { join: "q" })]),
        },
      ],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    });
    expect(resolve(query, metadata).diagnostics).toEqual([]);
  });
});

describe("custom columns built on each other", () => {
  it("are walked once each, so a 40-step chain resolves and describes in milliseconds", () => {
    // Each custom column adds the one before to itself: walked at each use, 2^40 visits.
    const custom = Array.from({ length: 40 }, (_, step) => ({
      name: `c${step}`,
      expr:
        step === 0
          ? col("price")
          : call("+", [
              { type: "custom" as const, name: `c${step - 1}` },
              { type: "custom" as const, name: `c${step - 1}` },
            ]),
    }));
    const query = productsQuery({
      joins: [ordersJoin],
      custom,
      aggregations: [
        { name: "sum", expr: call("sum", [{ type: "custom", name: "c39" }]) },
        {
          name: "both",
          expr: call("+", [call("sum", [{ type: "custom", name: "c39" }]), call("count", [])]),
        },
      ],
    });
    // Processor time: a busy machine makes it wait, which costs it nothing.
    const before = process.cpuUsage();
    const resolved = resolve(query, metadata);
    const parts = sentence(query, metadata);
    const used = process.cpuUsage(before);
    expect((used.user + used.system) / 1000).toBeLessThan(500);
    expect(resolved.diagnostics.map((d) => d.code)).toEqual(["join-repeats-rows"]);
    expect(parts.length).toBeGreaterThan(0);
    // Totals are drawn for a sum of a chain, and for sums added together.
    expect(resolved.stages[0]?.outputs.map((output) => output.column.additive)).toEqual([
      true,
      true,
    ]);
  });
});
