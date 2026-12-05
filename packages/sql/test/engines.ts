import { DatabaseSync } from "node:sqlite";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { PGlite, types } from "@electric-sql/pglite";
import type { ColumnDecoding } from "@novi/core";
import { parseTime, SQLITE_FUNCTIONS } from "@novi/core";
import { type Dialect, duckdb, postgres, type SqlParam, sqlite } from "../src/index.ts";
import { type EngineId, SCHEMAS, TABLES } from "./fixtures.ts";

/**
 * The embedded engines tests run compiled SQL on: SQLite (`node:sqlite`),
 * DuckDB, and PostgreSQL through PGlite, each holding the fixture tables.
 * Results are decoded the way a driver and the result normalizer would, from
 * the decoding the compiler returns, so engines can be compared value by value.
 */

export type Value = string | number | boolean | null;

export interface Engine {
  id: EngineId;
  dialect: Dialect;
  /** Runs a statement and gives its rows as the engine's driver would hand them over. */
  raw(text: string, params: readonly SqlParam[]): Promise<unknown[][]>;
  close(): Promise<void>;
}

export interface Zones {
  reportTimeZone: string;
  sourceTimeZone: string;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const tableName = (engine: EngineId, table: string) =>
  SCHEMAS[engine] === null ? quote(table) : `${quote(SCHEMAS[engine] as string)}.${quote(table)}`;

async function openSqlite(): Promise<Engine> {
  const db = new DatabaseSync(":memory:");
  // As the SQLite driver does: every function the dialect declares, integers as BigInts.
  const options = { deterministic: true, directOnly: true, useBigIntArguments: true };
  for (const [name, fn] of Object.entries(SQLITE_FUNCTIONS.scalar)) {
    db.function(name, options, fn as never);
  }
  for (const [name, aggregate] of Object.entries(SQLITE_FUNCTIONS.aggregate)) {
    db.aggregate(name, { ...options, ...aggregate } as never);
  }
  for (const table of TABLES) {
    const columns = table.columns
      .map((column) => `${quote(column.name)} ${column.sql.sqlite}`)
      .join(", ");
    db.exec(`CREATE TABLE ${tableName("sqlite", table.name)} (${columns})`);
    const insert = db.prepare(
      `INSERT INTO ${tableName("sqlite", table.name)} VALUES (${table.columns.map(() => "?").join(", ")})`,
    );
    for (const row of table.rows) {
      insert.run(
        ...(row.map((value) => (typeof value === "boolean" ? (value ? 1 : 0) : value)) as never[]),
      );
    }
  }
  return {
    id: "sqlite",
    dialect: sqlite,
    async raw(text, params) {
      const statement = db.prepare(text);
      statement.setReturnArrays(true);
      return statement.all(...(params as never[])) as unknown as unknown[][];
    },
    async close() {
      db.close();
    },
  };
}

async function openDuckdb(): Promise<Engine> {
  const instance = await DuckDBInstance.create(":memory:", { TimeZone: "UTC" });
  const connection: DuckDBConnection = await instance.connect();
  for (const table of TABLES) {
    const columns = table.columns
      .map((column) => `${quote(column.name)} ${column.sql.duckdb}`)
      .join(", ");
    await connection.run(`CREATE TABLE ${tableName("duckdb", table.name)} (${columns})`);
    const values = table.columns
      .map((column, index) => `CAST($${index + 1} AS ${column.sql.duckdb})`)
      .join(", ");
    for (const row of table.rows) {
      await connection.run(
        `INSERT INTO ${tableName("duckdb", table.name)} VALUES (${values})`,
        row as never,
      );
    }
  }
  return {
    id: "duckdb",
    dialect: duckdb,
    async raw(text, params) {
      const reader = await connection.runAndReadAll(text, params as never);
      const kinds = reader.columnTypes().map((type) => String(type));
      return reader.getRowsJS().map((row) =>
        row.map((value, index) => {
          const kind = kinds[index] ?? "";
          if (value instanceof Date) {
            if (kind === "DATE") return value.toISOString().slice(0, 10);
            if (kind === "TIMESTAMP" || kind.startsWith("TIMESTAMP_"))
              return value.toISOString().slice(0, 23);
            return value.getTime();
          }
          return value;
        }),
      );
    },
    async close() {
      connection.closeSync();
      instance.closeSync();
    },
  };
}

async function openPostgres(): Promise<Engine> {
  const pg = new PGlite();
  await pg.exec("SET TIME ZONE 'UTC'");
  for (const table of TABLES) {
    const columns = table.columns
      .map((column) => `${quote(column.name)} ${column.sql.postgres}`)
      .join(", ");
    await pg.exec(`CREATE TABLE ${tableName("postgres", table.name)} (${columns})`);
    const values = table.columns.map((_, index) => `$${index + 1}`).join(", ");
    for (const row of table.rows) {
      await pg.query(`INSERT INTO ${tableName("postgres", table.name)} VALUES (${values})`, row);
    }
  }
  const asText = (value: string) => value;
  const parsers = {
    [types.TIMESTAMPTZ]: (value: string) =>
      Date.parse(value.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")),
    [types.TIMESTAMP]: asText,
    [types.DATE]: asText,
    [types.NUMERIC]: asText,
    [types.INT8]: asText,
  };
  return {
    id: "postgres",
    dialect: postgres,
    async raw(text, params) {
      const result = await pg.query<unknown[]>(text, params as unknown[], {
        rowMode: "array",
        parsers,
      });
      return result.rows;
    },
    async close() {
      await pg.close();
    },
  };
}

/** Opens every embedded engine with the fixture data. */
export async function openEngines(): Promise<Engine[]> {
  return Promise.all([openSqlite(), openDuckdb(), openPostgres()]);
}

/**
 * A driver's value read the way the result normalizer reads it: numbers as
 * numbers, booleans as booleans, times as epoch milliseconds.
 */
export function decode(value: unknown, decoding: ColumnDecoding, zones: Zones): Value {
  if (value === null || value === undefined) return null;
  const time = decoding.time;
  if (time !== undefined) {
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    const text = String(value);
    switch (time) {
      case "instant":
        return parseTime(text, "UTC");
      case "report-local":
        return parseTime(text, zones.reportTimeZone);
      case "source-local":
        return parseTime(text, zones.sourceTimeZone);
      case "date":
        return parseTime(text.slice(0, 10), zones.reportTimeZone);
    }
  }
  switch (decoding.baseType) {
    case "integer":
    case "float":
    case "decimal": {
      const number = typeof value === "number" ? value : Number(String(value));
      return Number.isFinite(number) ? number : null;
    }
    case "boolean":
      return value === true || value === 1 || value === 1n || value === "t" || value === "true";
    case "date":
    case "datetime":
      return parseTime(String(value), zones.reportTimeZone);
    default:
      return typeof value === "bigint" ? value.toString() : (value as Value);
  }
}

/** Runs a compiled statement and decodes its rows. */
export async function run(
  engine: Engine,
  request: { text: string; params: readonly SqlParam[] },
  decoding: readonly ColumnDecoding[],
  zones: Zones,
): Promise<Value[][]> {
  const rows = await engine.raw(request.text, request.params);
  return rows.map((row) =>
    row.map((value, index) => decode(value, decoding[index] ?? { baseType: "unknown" }, zones)),
  );
}

/** Rounds floating-point noise away so engines can be compared. */
export const tidy = (rows: Value[][]): Value[][] =>
  rows.map((row) =>
    row.map((value) => (typeof value === "number" ? Number(value.toPrecision(12)) : value)),
  );
