import { DatabaseSync } from "node:sqlite";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { PGlite, types } from "@electric-sql/pglite";
import type { ColumnDecoding } from "@novi/core";
import { parseTime, SQLITE_FUNCTIONS } from "@novi/core";
import { inject } from "vitest";
import { clickhouse, type Dialect, duckdb, postgres, type SqlParam, sqlite } from "../src/index.ts";
import { type EngineId, SCHEMAS, TABLES } from "./fixtures.ts";

/**
 * The engines tests run compiled SQL on: SQLite (`node:sqlite`), DuckDB, and
 * PostgreSQL through PGlite, embedded, and ClickHouse, a real server started
 * for the run (`scripts/clickhouse-test-server.mjs`) when its binary is here.
 * Each holds the fixture tables. Results are decoded the way a driver and
 * the result normalizer would, from the decoding the compiler returns, so
 * engines can be compared value by value.
 *
 * A new engine is one more `open` function here, its types in `fixtures.ts`,
 * and its dialect in `dialects.ts`.
 */

export type Value = string | number | boolean | null;

export interface Engine {
  id: EngineId;
  dialect: Dialect;
  /** Runs a statement and gives its rows as the engine's driver would hand them over. */
  raw(text: string, params: readonly SqlParam[]): Promise<unknown[][]>;
  /**
   * Creates a table in the fixture's schema with `columns` (name and the
   * engine's type, which may hold missing values), and inserts `rows`.
   */
  create(table: string, columns: [string, string][], rows: readonly SqlParam[][]): Promise<void>;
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
    async create(table, columns, rows) {
      const name = tableName("sqlite", table);
      db.exec(`CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`);
      const insert = db.prepare(
        `INSERT INTO ${name} VALUES (${columns.map(() => "?").join(", ")})`,
      );
      for (const row of rows) insert.run(...(row as never[]));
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
    async create(table, columns, rows) {
      const name = tableName("duckdb", table);
      await connection.run(
        `CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`,
      );
      const values = columns.map(([, t], index) => `CAST($${index + 1} AS ${t})`).join(", ");
      for (const row of rows) {
        await connection.run(`INSERT INTO ${name} VALUES (${values})`, row as never);
      }
    },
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
    async create(table, columns, rows) {
      const name = tableName("postgres", table);
      await pg.exec(
        `CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`,
      );
      const values = columns.map(([, t], index) => `CAST($${index + 1} AS ${t})`).join(", ");
      for (const row of rows) await pg.query(`INSERT INTO ${name} VALUES (${values})`, [...row]);
    },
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

/** A value as ClickHouse reads a query parameter: its text, with backslash escapes. */
function clickhouseParam(value: SqlParam): string {
  if (value === null) return "\\N";
  if (typeof value !== "string") return String(value);
  return value.replace(/[\\\t\n\r\0']/g, (char) =>
    char === "\t"
      ? "\\t"
      : char === "\n"
        ? "\\n"
        : char === "\r"
          ? "\\r"
          : char === "\0"
            ? "\\0"
            : `\\${char}`,
  );
}

/** Output settings as the driver sends them: exact values as text, times in ISO 8601. */
const CLICKHOUSE_OUTPUT = {
  output_format_json_quote_64bit_integers: 1,
  output_format_json_quote_decimals: 1,
  output_format_json_quote_denormals: 1,
  date_time_output_format: "iso",
  date_time_input_format: "best_effort",
};

/**
 * ClickHouse, on the server started for the run, in a database of this
 * process's own. Statements run over HTTP with the dialect's settings and
 * their values as typed parameters, as the driver runs them. Null when no
 * server could be started; the reason is printed once.
 */
async function openClickhouse(): Promise<Engine | null> {
  const server = inject("clickhouse");
  if (server.url === null) {
    if (!skipNoted) console.warn(server.reason);
    skipNoted = true;
    return null;
  }
  const url = server.url;
  const database = SCHEMAS.clickhouse as string;
  const settings = { ...clickhouse.session?.settings, ...CLICKHOUSE_OUTPUT };
  const post = async (text: string, params: readonly SqlParam[], format = true) => {
    const body = new FormData();
    body.set("query", text);
    params.forEach((value, index) => {
      body.set(`param_p${index + 1}`, clickhouseParam(value));
    });
    const query = new URLSearchParams(
      Object.entries({
        ...settings,
        ...(format ? { default_format: "JSONCompactEachRow" } : {}),
      }).map(([key, value]): [string, string] => [key, String(value)]),
    );
    const response = await fetch(`${url}/?${query}`, { method: "POST", body });
    const output = await response.text();
    if (!response.ok || output.includes("__exception__")) {
      throw Object.assign(new Error(output), {
        code: response.headers.get("x-clickhouse-exception-code"),
      });
    }
    return output;
  };
  await post(`DROP DATABASE IF EXISTS ${quote(database)}`, [], false);
  await post(`CREATE DATABASE ${quote(database)}`, [], false);
  const create = async (
    table: string,
    columns: [string, string][],
    rows: readonly SqlParam[][],
  ) => {
    const name = tableName("clickhouse", table);
    const nullable = (type: string) => (type.startsWith("Nullable(") ? type : `Nullable(${type})`);
    const typed = columns.map(([column, type]) => [
      column,
      column === "id" ? type : nullable(type),
    ]);
    await post(
      `CREATE TABLE ${name} (${typed.map(([c, t]) => `${quote(c as string)} ${t}`).join(", ")}) ENGINE = MergeTree ORDER BY tuple()`,
      [],
      false,
    );
    // ISO 8601 instants as ClickHouse's parameters read them: UTC readings.
    const instant = /^(\d{4}-\d\d-\d\d)T([0-9:]{8})(?:\.0+)?Z$/;
    // One statement, so the table is one part, as a loaded table is.
    if (rows.length === 0) return;
    const tuples = rows.map(
      (_, row) =>
        `(${typed.map(([, t], index) => `{p${row * typed.length + index + 1}:${t}}`).join(", ")})`,
    );
    const params = rows.flatMap((row) =>
      row.map((value, index) =>
        typeof value === "string" && String(typed[index]?.[1]).includes("DateTime")
          ? value.replace(instant, "$1 $2")
          : value,
      ),
    );
    await post(`INSERT INTO ${name} VALUES ${tuples.join(", ")}`, params, false);
  };
  for (const table of TABLES) {
    await create(
      table.name,
      table.columns.map((column) => [column.name, column.sql.clickhouse]),
      table.rows as SqlParam[][],
    );
  }
  return {
    id: "clickhouse",
    dialect: clickhouse,
    create,
    async raw(text, params) {
      const output = await post(text, params);
      return output
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as unknown[]);
    },
    async close() {
      await post(`DROP DATABASE IF EXISTS ${quote(database)}`, [], false);
    },
  };
}

let skipNoted = false;

/** Opens every engine with the fixture data: the embedded ones, and ClickHouse when it is here. */
export async function openEngines(): Promise<Engine[]> {
  const engines = await Promise.all([openSqlite(), openDuckdb(), openPostgres(), openClickhouse()]);
  return engines.filter((engine): engine is Engine => engine !== null);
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

declare module "vitest" {
  export interface ProvidedContext {
    /** The ClickHouse server of the run (`scripts/clickhouse-test-server.mjs`), or why there is none. */
    clickhouse: { url: string | null; reason: string | null };
  }
}
