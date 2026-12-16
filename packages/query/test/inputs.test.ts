import { call, col, custom, lit } from "@novi/core";
import { expect, it } from "vitest";
import { choiceFields, outputFields, resolve, withFilterTargets } from "../src/index.ts";
import { DATASOURCE, metadata, ordersQuery, QUESTION } from "./fixtures.ts";

const field = (table: string, column: string) => ({
  datasourceId: DATASOURCE,
  schema: "public",
  table,
  column,
});

it("traces renamed outputs through joins, multiple inputs, custom columns and stages", () => {
  const query = ordersQuery(
    {
      joins: [
        {
          alias: "buyer",
          source: { type: "table", schema: "public", table: "people" },
          strategy: "left",
          on: call("=", [col("user_id"), col("id", { join: "buyer" })]),
        },
      ],
      custom: [{ name: "cost", expr: call("*", [col("total"), col("quantity")]) }],
      fields: [col("name", { join: "buyer" }), custom("cost")],
      filters: [call("=", [col("status"), lit("Paid")])],
    },
    {
      breakouts: [{ name: "client", expr: call("lower", [col("buyer__name")]) }],
      aggregations: [
        { name: "revenue", expr: call("sum", [col("cost")]) },
        { name: "orders", expr: call("count", []) },
      ],
    },
  );
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  expect(outputFields(resolved)).toEqual([
    { name: "client", fields: [field("people", "name")] },
    { name: "revenue", fields: [field("orders", "total"), field("orders", "quantity")] },
    { name: "orders", fields: [] },
  ]);
});

it("traces a question's output and a filter choice back to the fields the saved calculation reads", () => {
  const source = resolve(
    ordersQuery({
      breakouts: [{ name: "category", expr: col("category", { via: ["product_id"] }) }],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    }),
    metadata,
  );
  const target = { type: "column" as const, stage: 0, column: col("sum_total") };
  const query = withFilterTargets(
    {
      ...ordersQuery({ fields: [col("category")] }),
      source: { type: "question", questionId: QUESTION },
    },
    [target],
  );
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  const lookup = (id: string) => (id === QUESTION ? source : undefined);
  expect(outputFields(resolved, lookup)).toEqual([
    { name: "category", fields: [field("products", "category")] },
  ]);
  expect(choiceFields(resolved, target, lookup)).toEqual([field("orders", "total")]);
});
