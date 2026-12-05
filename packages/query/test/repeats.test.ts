import type { Join, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import { hasErrors, resolve, sentence } from "../src/index.ts";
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

describe("joins that repeat rows", () => {
  it("warn on a measure of the rows a join repeats, without changing the answer", () => {
    // Products priced 2.5, 10, and 7.25 with 3, 2, and 2 matching orders: the
    // sum is 42 (each price once per order), where the person meant 19.75.
    const query = productsQuery({
      joins: [ordersJoin],
      aggregations: [{ name: "sum_price", expr: call("sum", [col("price")]) }],
    });
    const diagnostics = resolve(query, metadata).diagnostics;
    expect(diagnostics).toEqual([
      {
        path: "stages[0].aggregations[0]",
        code: "join-repeats-rows",
        message:
          "Sum of Price counts each row of Products once for every matching row of Orders. To count each row once, join a question that summarizes Orders instead.",
        severity: "warning",
      },
    ]);
    // A warning never prevents a run.
    expect(hasErrors(diagnostics)).toBe(false);
    const measure = sentence(query, metadata).find((part) => part.kind === "measure");
    expect(measure).toMatchObject({
      severity: "warning",
      diagnostics: [{ code: "join-repeats-rows" }],
    });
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

  it("warn for a join on a column that is not the joined table's key", () => {
    const query = ordersQuery({
      joins: [
        {
          alias: "people",
          source: { type: "table", schema: "public", table: "people" },
          strategy: "inner",
          on: call("=", [col("status"), col("name", { join: "people" })]),
        },
      ],
      aggregations: [
        { name: "sum_total", expr: call("sum", [col("total")]) },
        { name: "count", expr: call("count", []) },
        { name: "max_total", expr: call("max", [col("total")]) },
        { name: "buyers", expr: call("count-distinct", [col("user_id")]) },
        { name: "share", expr: call("/", [call("sum", [col("quantity")]), lit(2)]) },
      ],
    });
    expect(warnings(query).map((d) => d.path)).toEqual([
      "stages[0].aggregations[0]",
      "stages[0].aggregations[4]",
    ]);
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
          expr: call("+", [
            call("sum", [{ type: "custom", name: "c39" }]),
            call("count", []),
          ]),
        },
      ],
    });
    const started = performance.now();
    const resolved = resolve(query, metadata);
    const parts = sentence(query, metadata);
    expect(performance.now() - started).toBeLessThan(500);
    expect(resolved.diagnostics.map((d) => d.code)).toEqual([
      "join-repeats-rows",
      "join-repeats-rows",
    ]);
    expect(parts.length).toBeGreaterThan(0);
    // Totals are drawn for a sum of a chain, and for sums added together.
    expect(resolved.stages[0]?.outputs.map((output) => output.column.additive)).toEqual([
      true,
      true,
    ]);
  });
});
