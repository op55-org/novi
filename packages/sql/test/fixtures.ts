import type {
  BaseType,
  ColumnInfo,
  MetadataProvider,
  RelationInfo,
  Stage,
  StructuredQuery,
  TemporalStorage,
} from "@novi/core";
import { metadataFrom } from "@novi/core";
import { schemaPath } from "@novi/query";
import type { Dialect } from "../src/index.ts";
import { type ColumnTypes, type EngineDescriptor, isLacking } from "./engines/descriptor.ts";
import { DESCRIPTORS } from "./engines/index.ts";

/**
 * The test data source: the same tables and rows in every engine. Column
 * types differ only where engines differ (SQLite keeps times as text; so
 * does InfluxDB, whose tables hold one timestamp, `time`, and whose
 * numbers are 64-bit whole numbers and doubles).
 */

/** An engine's id: its dialect's (`EngineDescriptor.id`). */
export type EngineId = string;

export const DATASOURCE = "0193a000-0000-7000-8000-000000000001";

/** An engine's descriptor, by its id. */
export function descriptorOf(engine: EngineId): EngineDescriptor {
  const found = DESCRIPTORS.find((descriptor) => descriptor.id === engine);
  if (found === undefined) throw new Error(`No engine ${engine} is registered for tests.`);
  return found;
}

/** The schema an engine's test tables live in, as it reports it. */
export const schemaOf = (engine: EngineId): string | null => descriptorOf(engine).schema;

/** The kind of a fixture column: one of an engine's column types, or money. */
type ColumnKind = keyof ColumnTypes | "money";

type ColumnSpec = {
  name: string;
  type: BaseType;
  /** Which of the engine's types it has (ClickHouse's is made `Nullable` but for `id`). */
  kind: ColumnKind;
  storage?: TemporalStorage;
  info?: Partial<ColumnInfo>;
};

/** Why an engine keeps no decimals exactly; undefined where it does. */
export function inexactDecimals(descriptor: EngineDescriptor): string | undefined {
  const decimals = descriptor.decimals;
  return isLacking(decimals) ? decimals.lacking : decimals.inexact;
}

/**
 * An engine's decimal of `precision` digits, `scale` of them after the
 * point; its double where it keeps no decimals exactly.
 */
export function decimalType(
  descriptor: EngineDescriptor,
  precision: number,
  scale: number,
): string {
  const decimals = descriptor.decimals;
  return isLacking(decimals) || decimals.inexact !== undefined
    ? descriptor.types.double
    : decimals.type(precision, scale);
}

/**
 * A fixture column's type in an engine: money is its decimal of ten digits
 * and two places, or a double where it keeps no decimals exactly.
 */
export function typeOf(descriptor: EngineDescriptor, kind: ColumnKind): string {
  return kind === "money" ? decimalType(descriptor, 10, 2) : descriptor.types[kind];
}

/**
 * A column of a relation a test describes, as an engine's driver reports
 * it; `databaseType` is null where the type is not known. The one named
 * `id` is the primary key, unless `primaryKey` says otherwise.
 */
export const describedColumn = (
  name: string,
  baseType: BaseType,
  databaseType: string | null,
  temporalStorage: TemporalStorage | null = null,
  primaryKey = name === "id",
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType,
  semanticType: null,
  temporalStorage,
  primaryKey,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

const fk = (table: string) => ({ foreignKey: { schema: "", table, column: "id" } });

export interface TableSpec {
  name: string;
  displayName: string;
  columns: ColumnSpec[];
  rows: unknown[][];
}

export const TABLES: TableSpec[] = [
  {
    name: "vendors",
    displayName: "Vendors",
    columns: [
      { name: "id", type: "integer", kind: "integer", info: { primaryKey: true } },
      { name: "name", type: "string", kind: "text" },
      { name: "country", type: "string", kind: "tag" },
    ],
    rows: [
      [1, "Acme", "US"],
      [2, "Globex", "ME"],
    ],
  },
  {
    name: "products",
    displayName: "Products",
    columns: [
      { name: "id", type: "integer", kind: "integer", info: { primaryKey: true } },
      { name: "title", type: "string", kind: "text" },
      { name: "category", type: "string", kind: "tag", info: { semanticType: "category" } },
      { name: "price", type: "float", kind: "double" },
      { name: "vendor_id", type: "integer", kind: "integer", info: fk("vendors") },
    ],
    rows: [
      [1, "Widget", "Gadgets", 2.5, 1],
      [2, "Gizmo 100% _new_", "Gadgets", 10, 2],
      [3, "Doohickey", null, 7.25, null],
    ],
  },
  {
    name: "people",
    displayName: "People",
    columns: [
      { name: "id", type: "integer", kind: "integer", info: { primaryKey: true } },
      { name: "name", type: "string", kind: "text" },
      { name: "email", type: "string", kind: "text" },
      {
        name: "signed_up",
        type: "date",
        kind: "date",
        storage: "date",
      },
      { name: "active", type: "boolean", kind: "boolean" },
    ],
    rows: [
      [1, "Ana", "ana@example.com", "2025-12-31", true],
      [2, "Bo", null, "2026-03-08", false],
      [3, "Cy", "CY@Example.com", null, null],
    ],
  },
  {
    name: "orders",
    displayName: "Orders",
    columns: [
      { name: "id", type: "integer", kind: "integer", info: { primaryKey: true } },
      { name: "product_id", type: "integer", kind: "integer", info: fk("products") },
      { name: "user_id", type: "integer", kind: "integer", info: fk("people") },
      { name: "total", type: "decimal", kind: "money", info: { semanticType: "currency" } },
      { name: "quantity", type: "integer", kind: "integer" },
      { name: "status", type: "string", kind: "tag", info: { semanticType: "category" } },
      {
        name: "created_at",
        type: "datetime",
        kind: "commonInstant",
        storage: "instant",
      },
    ],
    rows: [
      [1, 1, 1, 10.5, 1, "paid", "2026-01-15T10:00:00.000Z"],
      [2, 2, 1, 20, 2, "paid", "2026-02-01T03:30:00.000Z"],
      [3, 1, 2, 5.25, 1, "pending", "2026-03-08T06:30:00.000Z"],
      [4, 3, 2, null, 3, "paid", "2026-03-08T07:30:00.000Z"],
      [5, 2, 3, 100, 1, null, "2026-03-09T04:00:00.000Z"],
      [6, null, 3, 7.75, 5, "refunded", "2026-11-01T05:30:00.000Z"],
      [7, 3, null, 42, 0, "paid", "2026-11-01T06:30:00.000Z"],
      [8, 1, 1, 0, 2, "Paid", null],
    ],
  },
  {
    name: "events",
    displayName: "Events",
    columns: [
      { name: "id", type: "integer", kind: "integer", info: { primaryKey: true } },
      {
        name: "at_local",
        type: "datetime",
        kind: "local",
        storage: "local",
      },
      {
        name: "at_text",
        type: "datetime",
        kind: "text",
        storage: "iso-text",
      },
      {
        name: "at_seconds",
        type: "datetime",
        kind: "bigint",
        storage: "epoch-seconds",
      },
      {
        name: "at_ms",
        type: "datetime",
        kind: "bigint",
        storage: "epoch-ms",
      },
      {
        name: "day",
        type: "date",
        kind: "wideDate",
        storage: "date",
      },
      { name: "label", type: "string", kind: "text" },
      { name: "amount", type: "float", kind: "double" },
      { name: "count", type: "integer", kind: "integer" },
    ],
    rows: [
      [
        1,
        "2026-03-08 01:30:00",
        "2026-03-08 01:30:00",
        1772951400,
        1772951400000,
        "2026-03-08",
        "100% Off_Sale",
        2.5,
        4,
      ],
      [
        2,
        "2026-03-08 03:30:00",
        "2026-03-08T03:30:00",
        1772955000,
        1772955000000,
        "2026-03-09",
        "half_price",
        -2.5,
        0,
      ],
      [
        3,
        "2026-11-01 01:30:00",
        "2026-11-01 01:30:00.250",
        1793511000,
        1793511000250,
        "2026-11-01",
        "Plain",
        0,
        -3,
      ],
      [
        4,
        "2025-12-31 23:59:59",
        "2025-12-31 23:59:59",
        1767225599,
        1767225599000,
        "2025-12-31",
        "x!y",
        null,
        null,
      ],
      [5, null, null, null, null, null, null, 9, 7],
    ],
  },
];

/** A fixture table's columns as `Engine.create` takes them: each name and its type in the engine. */
export const columnsOf = (table: TableSpec, descriptor: EngineDescriptor): [string, string][] =>
  table.columns.map((column) => [column.name, typeOf(descriptor, column.kind)]);

/** The metadata of the test tables, as one engine's driver would report it. */
export function relations(engine: EngineId): RelationInfo[] {
  const descriptor = descriptorOf(engine);
  const schema = descriptor.schema;
  return TABLES.map((table) => ({
    schema,
    name: table.name,
    displayName: table.displayName,
    columns: table.columns.map((spec): ColumnInfo => {
      const info: ColumnInfo = {
        name: spec.name,
        displayName: spec.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
        baseType: spec.type,
        databaseType: typeOf(descriptor, spec.kind),
        semanticType: null,
        temporalStorage: spec.storage ?? null,
        primaryKey: false,
        foreignKey: null,
        visibility: "visible",
        display: null,
        fingerprint:
          spec.name === "total"
            ? {
                distinctCount: 7,
                nullShare: 0.1,
                min: 0,
                max: 100,
                sampledAt: "2026-01-01T00:00:00Z",
              }
            : null,
        ...spec.info,
      };
      if (info.foreignKey) info.foreignKey = { ...info.foreignKey, schema };
      return info;
    }),
  }));
}

export const metadataFor = (engine: EngineId): MetadataProvider => metadataFrom(relations(engine));

/** A test table's name as native SQL on an engine writes it: in its schema, quoted as its dialect quotes names. */
export function nativeTable(
  engine: { id: EngineId; dialect: Pick<Dialect, "quoteIdentifier" | "syntax"> },
  name: string,
): string {
  const schema = descriptorOf(engine.id).schema;
  const path = schema === null ? [] : schemaPath(schema, engine.dialect.syntax);
  return [...path, name].map((part) => engine.dialect.quoteIdentifier(part)).join(".");
}

/** A structured query over one of the test tables, in one engine's schema. */
export function tableQuery(engine: EngineId, table: string, ...stages: Stage[]): StructuredQuery {
  return {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: descriptorOf(engine).schema, table },
    stages: stages.length > 0 ? stages : [{}],
  };
}
