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

/**
 * The test data source: the same tables and rows in every engine. Column
 * types differ only where engines differ (SQLite keeps times as text; so
 * does InfluxDB, whose tables hold one timestamp, `time`, and whose
 * numbers are 64-bit whole numbers and doubles).
 */

export type EngineId =
  | "sqlite"
  | "duckdb"
  | "postgres"
  | "clickhouse"
  | "redshift"
  | "mariadb"
  | "mysql"
  | "influxdb";

export const DATASOURCE = "0193a000-0000-7000-8000-000000000001";

/** The schema tables live in, as each engine reports it. */
export const SCHEMAS: Record<EngineId, string | null> = {
  sqlite: null,
  duckdb: "main",
  postgres: "public",
  // A database of this test process's own: test files run side by side on one server.
  clickhouse: `novi_test_${process.pid}`,
  // A schema of this test process's own, on PostgreSQL with stand-ins or on a real cluster.
  redshift: `novi_test_${process.pid}`,
  // Databases of this test process's own, on the servers the tests were given.
  mariadb: `novi_test_${process.pid}`,
  mysql: `novi_test_${process.pid}`,
  // A database of this test process's own; InfluxDB's tables are offered without a schema.
  influxdb: null,
};

type ColumnSpec = {
  name: string;
  type: BaseType;
  /** The engine's type in each engine (ClickHouse's is made `Nullable` but for `id`). */
  sql: Record<EngineId, string>;
  storage?: Partial<Record<EngineId, TemporalStorage>>;
  info?: Partial<ColumnInfo>;
};

/** A whole number, in each engine. */
export const INTEGER = {
  postgres: "integer",
  duckdb: "INTEGER",
  sqlite: "INTEGER",
  clickhouse: "Int32",
  redshift: "integer",
  mariadb: "int",
  mysql: "int",
  influxdb: "Int64",
};
const INT = INTEGER;
const BIG = {
  postgres: "bigint",
  duckdb: "BIGINT",
  sqlite: "INTEGER",
  clickhouse: "Int64",
  redshift: "bigint",
  mariadb: "bigint",
  mysql: "bigint",
  influxdb: "Int64",
};
/** Text, in each engine. Redshift's TEXT is VARCHAR(256), counted in bytes. */
export const TEXT = {
  postgres: "text",
  duckdb: "VARCHAR",
  sqlite: "TEXT",
  clickhouse: "String",
  redshift: "varchar(1024)",
  mariadb: "varchar(255) character set utf8mb4 collate utf8mb4_unicode_ci",
  mysql: "varchar(255) character set utf8mb4 collate utf8mb4_unicode_ci",
  influxdb: "Utf8",
};
const MONEY = {
  postgres: "numeric(10,2)",
  duckdb: "DECIMAL(10,2)",
  sqlite: "REAL",
  clickhouse: "Decimal(10, 2)",
  redshift: "numeric(10,2)",
  mariadb: "decimal(10,2)",
  mysql: "decimal(10,2)",
  influxdb: "Float64",
};
const FLOAT = {
  postgres: "double precision",
  duckdb: "DOUBLE",
  sqlite: "REAL",
  clickhouse: "Float64",
  redshift: "double precision",
  mariadb: "double",
  mysql: "double",
  influxdb: "Float64",
};
const BOOL = {
  postgres: "boolean",
  duckdb: "BOOLEAN",
  sqlite: "INTEGER",
  clickhouse: "Bool",
  redshift: "boolean",
  mariadb: "tinyint(1)",
  mysql: "tinyint(1)",
  influxdb: "Boolean",
};
/** A date, in each engine. */
export const DATE = {
  postgres: "date",
  duckdb: "DATE",
  sqlite: "TEXT",
  clickhouse: "Date",
  redshift: "date",
  mariadb: "date",
  mysql: "date",
  influxdb: "Utf8",
};
const DATE32 = { ...DATE, clickhouse: "Date32" };
// ClickHouse: a zone-less column, which the server's own zone (not UTC) would read.
const INSTANT = {
  postgres: "timestamptz",
  duckdb: "TIMESTAMPTZ",
  sqlite: "TEXT",
  clickhouse: "DateTime",
  redshift: "timestamptz",
  mariadb: "timestamp(3)",
  mysql: "timestamp(3)",
  influxdb: "Utf8",
};
const LOCAL = {
  postgres: "timestamp",
  duckdb: "TIMESTAMP",
  sqlite: "TEXT",
  clickhouse: "DateTime64(3, 'UTC')",
  redshift: "timestamp",
  mariadb: "datetime(3)",
  mysql: "datetime(3)",
  influxdb: "Utf8",
};

/** Text InfluxDB keeps as a tag, which it reads as a dictionary of text. */
const TAG = { ...TEXT, influxdb: "Dictionary(Int32, Utf8)" };

const fk = (table: string) => ({ foreignKey: { schema: "", table, column: "id" } });

interface TableSpec {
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
      { name: "id", type: "integer", sql: INT, info: { primaryKey: true } },
      { name: "name", type: "string", sql: TEXT },
      { name: "country", type: "string", sql: TAG },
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
      { name: "id", type: "integer", sql: INT, info: { primaryKey: true } },
      { name: "title", type: "string", sql: TEXT },
      { name: "category", type: "string", sql: TAG, info: { semanticType: "category" } },
      { name: "price", type: "float", sql: FLOAT },
      { name: "vendor_id", type: "integer", sql: INT, info: fk("vendors") },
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
      { name: "id", type: "integer", sql: INT, info: { primaryKey: true } },
      { name: "name", type: "string", sql: TEXT },
      { name: "email", type: "string", sql: TEXT },
      {
        name: "signed_up",
        type: "date",
        sql: DATE,
        storage: {
          postgres: "date",
          duckdb: "date",
          sqlite: "date",
          clickhouse: "date",
          redshift: "date",
          mariadb: "date",
          mysql: "date",
          influxdb: "date",
        },
      },
      { name: "active", type: "boolean", sql: BOOL },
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
      { name: "id", type: "integer", sql: INT, info: { primaryKey: true } },
      { name: "product_id", type: "integer", sql: INT, info: fk("products") },
      { name: "user_id", type: "integer", sql: INT, info: fk("people") },
      { name: "total", type: "decimal", sql: MONEY, info: { semanticType: "currency" } },
      { name: "quantity", type: "integer", sql: INT },
      { name: "status", type: "string", sql: TAG, info: { semanticType: "category" } },
      {
        name: "created_at",
        type: "datetime",
        sql: INSTANT,
        storage: {
          postgres: "instant",
          duckdb: "instant",
          sqlite: "instant",
          clickhouse: "instant",
          redshift: "instant",
          mariadb: "instant",
          mysql: "instant",
          influxdb: "instant",
        },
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
      { name: "id", type: "integer", sql: INT, info: { primaryKey: true } },
      {
        name: "at_local",
        type: "datetime",
        sql: LOCAL,
        storage: {
          postgres: "local",
          duckdb: "local",
          sqlite: "local",
          clickhouse: "local",
          redshift: "local",
          mariadb: "local",
          mysql: "local",
          influxdb: "local",
        },
      },
      {
        name: "at_text",
        type: "datetime",
        sql: TEXT,
        storage: {
          postgres: "iso-text",
          duckdb: "iso-text",
          sqlite: "iso-text",
          clickhouse: "iso-text",
          redshift: "iso-text",
          mariadb: "iso-text",
          mysql: "iso-text",
          influxdb: "iso-text",
        },
      },
      {
        name: "at_seconds",
        type: "datetime",
        sql: BIG,
        storage: {
          postgres: "epoch-seconds",
          duckdb: "epoch-seconds",
          sqlite: "epoch-seconds",
          clickhouse: "epoch-seconds",
          redshift: "epoch-seconds",
          mariadb: "epoch-seconds",
          mysql: "epoch-seconds",
          influxdb: "epoch-seconds",
        },
      },
      {
        name: "at_ms",
        type: "datetime",
        sql: BIG,
        storage: {
          postgres: "epoch-ms",
          duckdb: "epoch-ms",
          sqlite: "epoch-ms",
          clickhouse: "epoch-ms",
          redshift: "epoch-ms",
          mariadb: "epoch-ms",
          mysql: "epoch-ms",
          influxdb: "epoch-ms",
        },
      },
      {
        name: "day",
        type: "date",
        sql: DATE32,
        storage: {
          postgres: "date",
          duckdb: "date",
          sqlite: "date",
          clickhouse: "date",
          redshift: "date",
          mariadb: "date",
          mysql: "date",
          influxdb: "date",
        },
      },
      { name: "label", type: "string", sql: TEXT },
      { name: "amount", type: "float", sql: FLOAT },
      { name: "count", type: "integer", sql: INT },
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

/** The metadata of the test tables, as one engine's driver would report it. */
export function relations(engine: EngineId): RelationInfo[] {
  const schema = SCHEMAS[engine];
  return TABLES.map((table) => ({
    schema,
    name: table.name,
    displayName: table.displayName,
    columns: table.columns.map((spec): ColumnInfo => {
      const info: ColumnInfo = {
        name: spec.name,
        displayName: spec.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
        baseType: spec.type,
        databaseType: spec.sql[engine],
        semanticType: null,
        temporalStorage: spec.storage?.[engine] ?? null,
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
  engine: { id: EngineId; dialect: { quoteIdentifier(name: string): string } },
  name: string,
): string {
  const schema = SCHEMAS[engine.id];
  const quote = (part: string) => engine.dialect.quoteIdentifier(part);
  return schema === null ? quote(name) : `${quote(schema)}.${quote(name)}`;
}

/** A structured query over one of the test tables, in one engine's schema. */
export function tableQuery(engine: EngineId, table: string, ...stages: Stage[]): StructuredQuery {
  return {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: SCHEMAS[engine], table },
    stages: stages.length > 0 ? stages : [{}],
  };
}
