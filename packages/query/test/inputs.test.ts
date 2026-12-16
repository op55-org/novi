import { call, col, custom, lit } from "@novi/core";
import { expect, it } from "vitest";
import { choiceFields, outputFields, resolve, rowFields, withFilterTargets } from "../src/index.ts";
import { DATASOURCE, metadata, ordersQuery, QUESTION } from "./fixtures.ts";

const field = (table: string, column: string, role: "value" | "used" = "value") => ({
  role,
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
    { name: "client", fields: [field("people", "name", "used")] },
    {
      name: "revenue",
      fields: [field("orders", "total", "used"), field("orders", "quantity", "used")],
    },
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
  expect(choiceFields(resolved, target, lookup)).toEqual([field("orders", "total", "used")]);
});

it("separates returned branches and fallbacks from conditions and computed arguments", () => {
  const positive = call(">", [col("quantity"), lit(0)]);
  const customColumns = [
    {
      name: "direct",
      expr: call("case", [col("active", { via: ["user_id"] }), col("status"), lit("unused")]),
    },
    { name: "label", expr: call("case", [positive, col("status"), lit("unpaid")]) },
    { name: "fallback", expr: call("coalesce", [lit("first"), col("note")]) },
    { name: "otherwise", expr: call("case", [positive, lit("paid"), col("status")]) },
    { name: "mixed", expr: call("coalesce", [call("upper", [col("status")]), col("note")]) },
    { name: "spelling", expr: call("concat", [col("status"), lit("!")]) },
    { name: "converted", expr: call("to-text", [col("quantity")]) },
    { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
    { name: "test", expr: positive },
    { name: "area", expr: call("*", [col("quantity"), col("total")]) },
  ];
  const resolved = resolve(
    ordersQuery({ custom: customColumns, fields: customColumns.map((c) => custom(c.name)) }),
    metadata,
  );
  expect(resolved.diagnostics).toEqual([]);
  expect(rowFields(resolved)).toEqual(
    expect.arrayContaining([field("orders", "user_id", "used"), field("people", "id", "used")]),
  );
  expect(outputFields(resolved).map((o) => o.fields.map((f) => [f.column, f.role]))).toEqual([
    [
      ["active", "used"],
      ["status", "value"],
    ],
    [
      ["quantity", "used"],
      ["status", "value"],
    ],
    [["note", "value"]],
    [
      ["quantity", "used"],
      ["status", "value"],
    ],
    [
      ["status", "used"],
      ["note", "value"],
    ],
    [["status", "used"]],
    [["quantity", "used"]],
    [["created_at", "used"]],
    [["quantity", "used"]],
    [
      ["quantity", "used"],
      ["total", "used"],
    ],
  ]);
});

it("carries only values returned by aggregates through to a later stage", () => {
  const names = [
    "min",
    "max",
    "count",
    "count-distinct",
    "sum",
    "avg",
    "median",
    "stddev",
    "variance",
  ];
  const resolved = resolve(
    ordersQuery(
      {
        aggregations: names.map((name) => ({
          name: name.replace("-", "_"),
          expr: call(name, [col("total")]),
        })),
      },
      { fields: names.map((name) => col(name.replace("-", "_"))) },
    ),
    metadata,
  );
  expect(resolved.diagnostics).toEqual([]);
  expect(outputFields(resolved).map((o) => o.fields[0]?.role)).toEqual([
    "value",
    "value",
    ...names.slice(2).map(() => "used"),
  ]);
});

it("follows matching, filtering and ordering in a saved source without assigning them to displayed values", () => {
  const source = resolve(
    ordersQuery({
      joins: [
        {
          alias: "buyer",
          source: { type: "table", schema: "public", table: "people" },
          strategy: "left",
          on: call("=", [col("user_id"), col("id", { join: "buyer" })]),
        },
      ],
      fields: [col("status")],
      filters: [call(">", [col("quantity"), lit(0)])],
      orderBy: [{ by: col("total"), direction: "desc" }],
      limit: 3,
    }),
    metadata,
  );
  expect(source.diagnostics).toEqual([]);
  const resolved = resolve(
    { ...ordersQuery({}), source: { type: "question", questionId: QUESTION } },
    metadata,
  );
  const lookup = (id: string) => (id === QUESTION ? source : undefined);
  expect(rowFields(resolved, lookup)).toEqual(
    expect.arrayContaining([
      field("orders", "user_id", "used"),
      field("people", "id", "used"),
      field("orders", "quantity", "used"),
      field("orders", "total", "used"),
    ]),
  );
  const target = { type: "column" as const, stage: 0, column: col("status") };
  expect(
    choiceFields(
      resolve(withFilterTargets(ordersQuery({ fields: [col("id")] }), [target]), metadata),
      target,
    ),
  ).toEqual([field("orders", "status")]);
});
