import type {
  BaseType,
  ColumnInfo,
  MetadataProvider,
  QueryColumn,
  RelationInfo,
  Stage,
  StructuredQuery,
  TemporalStorage,
} from "@novi/core";
import { call, col, custom, lit, metadataFrom } from "@novi/core";

/** Test metadata: orders → products → vendors, orders → people. */

export const DATASOURCE = "0193a000-0000-7000-8000-000000000001";
export const QUESTION = "0193a000-0000-7000-8000-0000000000aa";
export const MISSING_QUESTION = "0193a000-0000-7000-8000-0000000000bb";

export function column(
  name: string,
  baseType: BaseType,
  extra: Partial<ColumnInfo> = {},
): ColumnInfo {
  const temporalStorage: TemporalStorage | null =
    baseType === "datetime" ? "instant" : baseType === "date" ? "date" : null;
  return {
    name,
    displayName: name
      .replace(/_/g, " ")
      .replace(/^./, (c) => c.toUpperCase())
      .replace(/\bid$/i, "ID"),
    baseType,
    databaseType: null,
    semanticType: null,
    temporalStorage,
    primaryKey: false,
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
    ...extra,
  };
}

export const orders: RelationInfo = {
  schema: "public",
  name: "orders",
  displayName: "Orders",
  columns: [
    column("id", "integer", { primaryKey: true, semanticType: "key" }),
    column("product_id", "integer", {
      semanticType: "foreign-key",
      foreignKey: { schema: "public", table: "products", column: "id" },
    }),
    column("user_id", "integer", {
      semanticType: "foreign-key",
      foreignKey: { schema: "public", table: "people", column: "id" },
    }),
    column("total", "decimal", {
      semanticType: "currency",
      display: { format: { style: "currency", currency: "USD" } },
      fingerprint: {
        distinctCount: 100,
        nullShare: 0,
        min: 3,
        max: 487,
        sampledAt: "2026-01-01T00:00:00Z",
        complete: true,
      },
    }),
    column("quantity", "integer", { semanticType: "quantity" }),
    column("status", "string", { semanticType: "category" }),
    column("created_at", "datetime", { semanticType: "created-at" }),
    column("note", "string", { visibility: "details" }),
    column("secret", "string", { visibility: "hidden" }),
  ],
};

export const products: RelationInfo = {
  schema: "public",
  name: "products",
  displayName: "Products",
  columns: [
    column("id", "integer", { primaryKey: true, semanticType: "key" }),
    column("title", "string", { semanticType: "title" }),
    column("category", "string", { semanticType: "category" }),
    column("price", "float"),
    column("vendor_id", "integer", {
      foreignKey: { schema: "public", table: "vendors", column: "id" },
    }),
  ],
};

export const vendors: RelationInfo = {
  schema: "public",
  name: "vendors",
  displayName: "Vendors",
  columns: [
    column("id", "integer", { primaryKey: true }),
    column("name", "string", { semanticType: "name" }),
    column("country", "string", { semanticType: "country" }),
  ],
};

export const people: RelationInfo = {
  schema: "public",
  name: "people",
  displayName: "People",
  columns: [
    column("id", "integer", { primaryKey: true }),
    column("name", "string", { semanticType: "name" }),
    column("email", "string", { semanticType: "email" }),
    column("signed_up", "date"),
    column("active", "boolean"),
  ],
};

export const questionColumns: QueryColumn[] = [
  {
    name: "category",
    displayName: "Product → Category",
    baseType: "string",
    semanticType: "category",
    kind: "breakout",
    role: "dimension",
    field: { schema: "public", table: "products", column: "category", via: ["product_id"] },
  },
  {
    name: "sum_total",
    displayName: "Sum of Total",
    baseType: "decimal",
    semanticType: "currency",
    kind: "aggregation",
    role: "measure",
  },
];

export const metadata: MetadataProvider = metadataFrom([orders, products, vendors, people], {
  [QUESTION]: { name: "Revenue by category", columns: questionColumns },
});

/** A structured query over `orders` with the given stages. */
export function ordersQuery(...stages: Stage[]): StructuredQuery {
  return {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: "public", table: "orders" },
    stages: stages.length > 0 ? stages : [{}],
  };
}

const ordersOf = (stages: Stage[], source?: StructuredQuery["source"]): StructuredQuery => ({
  ...ordersQuery(...stages),
  ...(source ? { source } : {}),
});

/** Questions as people build them, each with the sentence it reads as. */
export const sampleQuestions: { name: string; query: StructuredQuery; text: string }[] = [
  {
    name: "revenue by month and category",
    query: ordersOf([
      {
        filters: [call("=", [col("status"), lit("Paid")])],
        breakouts: [
          {
            name: "created_at_month",
            expr: call("time-bucket", [col("created_at")], { unit: "month" }),
          },
          { name: "category", expr: col("category", { via: ["product_id"] }) },
        ],
        aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
        orderBy: [{ by: { type: "output", name: "sum_total" }, direction: "desc" }],
      },
    ]),
    text: "Sum of Total from Orders by Created at: Month and Product → Category where Status is Paid , sorted by Sum of Total, largest first",
  },
  {
    name: "recent orders",
    query: ordersOf([
      {
        filters: [
          call("time-relative", [col("created_at")], {
            direction: "last",
            amount: 30,
            unit: "day",
            includeCurrent: false,
          }),
        ],
        orderBy: [{ by: col("created_at"), direction: "desc" }],
        limit: 10,
      },
    ]),
    text: "Orders where Created at is in the previous 30 days , sorted by Created at, newest first , first 10 rows",
  },
  {
    name: "busy statuses",
    query: ordersOf([
      {
        breakouts: [{ name: "status", expr: col("status") }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
      { filters: [call(">", [col("count"), lit(1000)])] },
    ]),
    text: "Count from Orders by Status , keeping rows where Count is more than 1,000",
  },
  {
    name: "orders with buyers",
    query: ordersOf([
      {
        joins: [
          {
            alias: "people",
            source: { type: "table", schema: "public", table: "people" },
            strategy: "left",
            on: call("=", [col("user_id"), col("id", { join: "people" })]),
          },
        ],
        custom: [
          {
            name: "with_tax",
            expr: call("*", [col("total"), lit(1.2)]),
            displayName: "With tax",
          },
        ],
        fields: [col("id"), col("name", { join: "people" }), custom("with_tax")],
        filters: [call("in", [col("status"), lit("paid"), lit("pending")])],
      },
    ]),
    text: "Orders with People , adding With tax , showing ID, People → Name and With tax where Status is paid or pending",
  },
  {
    name: "a question on a question",
    query: ordersOf(
      [
        {
          aggregations: [{ name: "avg", expr: call("avg", [col("sum_total")]) }],
          filters: [call("not-null", [col("category")])],
        },
      ],
      { type: "question", questionId: QUESTION },
    ),
    text: "Average of Sum of Total from Revenue by category where Product → Category is not missing",
  },
  {
    name: "distinct categories",
    query: ordersOf([
      { breakouts: [{ name: "category", expr: col("category", { via: ["product_id"] }) }] },
    ]),
    text: "Distinct values from Orders by Product → Category",
  },
];
