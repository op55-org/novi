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
import { metadataFrom } from "@novi/core";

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
