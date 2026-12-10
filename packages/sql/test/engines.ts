import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  type DuckDBConnection,
  DuckDBInstance,
  type DuckDBPreparedStatement,
} from "@duckdb/node-api";
import { PGlite, types } from "@electric-sql/pglite";
import type { ColumnDecoding } from "@novi/core";
import { clockStart, parseTime, SQLITE_FUNCTIONS, zonedParts } from "@novi/core";
import mysql2 from "mysql2/promise";
import pg from "pg";
import { inject } from "vitest";
import {
  clickhouse,
  type Dialect,
  duckdb,
  influxdb,
  mariadb,
  mysql,
  type ParamKind,
  postgres,
  redshift,
  type SqlParam,
  sqlite,
} from "../src/index.ts";
import { type EngineId, SCHEMAS, TABLES } from "./fixtures.ts";
import { onPostgres, POSTGRES_SETTINGS, STAND_INS } from "./redshift-stand-ins.ts";

/**
 * The engines tests run compiled SQL on: SQLite (`node:sqlite`), DuckDB, and
 * PostgreSQL through PGlite, embedded; PostgreSQL again on a real server
 * started for the run (`scripts/postgres-test-server.mjs`) when its programs
 * are here, or the one `NOVI_TEST_POSTGRES_URL` names; ClickHouse, a real
 * server started for the run (`scripts/clickhouse-test-server.mjs`) when its
 * binary is here; Redshift: a real cluster when `NOVI_TEST_REDSHIFT_URL`
 * names one, or else PGlite with stand-ins for Redshift's functions
 * (`redshift-stand-ins.ts`); MariaDB, a real server started for the run
 * (`scripts/mariadb-test-server.mjs`) when an installation is here; MySQL
 * when `NOVI_TEST_MYSQL_URL` names a server; and InfluxDB 3, a real server
 * started for the run (`scripts/influxdb-test-server.mjs`) when its binary
 * is here. Each holds the fixture tables. Results are decoded the way a
 * driver and the result normalizer would, from the decoding the compiler
 * returns, so engines can be compared value by value.
 *
 * A new engine is one more `open` function here, its types in `fixtures.ts`,
 * and its dialect in `dialects.ts`.
 */

export type Value = string | number | boolean | null;

export interface Engine {
  id: EngineId;
  /**
   * How a failure names it: its id, or more where two engines share one
   * (PostgreSQL on PGlite and on a server answer to the same expectations).
   */
  name: string;
  dialect: Dialect;
  /**
   * Whether another engine runs this one's statements, with stand-ins for
   * its functions: results check the dialect's logic, not this engine's
   * planner or limits.
   */
  standIn: boolean;
  /**
   * Runs a statement and gives its rows as the engine's driver would hand
   * them over; `kinds` are the parameters' kinds, which a driver may bind by.
   */
  raw(
    text: string,
    params: readonly SqlParam[],
    kinds?: readonly ParamKind[],
  ): Promise<unknown[][]>;
  /**
   * Creates a table in the fixture's schema with `columns` (name and the
   * engine's type, which may hold missing values), and inserts `rows`.
   */
  create(table: string, columns: [string, string][], rows: readonly SqlParam[][]): Promise<void>;
  /**
   * Adds rows to a table `create` made, for an engine whose SQL cannot
   * (InfluxDB's query API only reads): tests that load a table with
   * `INSERT` give such an engine the rows instead.
   */
  append?(table: string, rows: readonly SqlParam[][]): Promise<void>;
  /** Runs InfluxQL (InfluxDB), values named by number: the answer's JSON lines as the server sent them. */
  influxql?(text: string, params: readonly SqlParam[]): Promise<string>;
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
    name: "sqlite",
    dialect: sqlite,
    standIn: false,
    async raw(text, params, kinds) {
      const statement = db.prepare(text);
      statement.setReturnArrays(true);
      // Whole numbers as BigInts, as the driver reads and binds them.
      statement.setReadBigInts(true);
      const bound = params.map((value, index) =>
        kinds?.[index] === "integer" && typeof value === "number" && Number.isSafeInteger(value)
          ? BigInt(value)
          : value,
      );
      return statement.all(...(bound as never[])) as unknown as unknown[][];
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

/** Binds values as the driver does: a whole double past 64 bits as the double it is. */
function bindDuckdb(prepared: DuckDBPreparedStatement, params: readonly SqlParam[]): void {
  params.forEach((value, index) => {
    if (typeof value === "number" && (value >= 2 ** 63 || value < -(2 ** 63))) {
      prepared.bindDouble(index + 1, value);
    } else {
      prepared.bindValue(index + 1, value);
    }
  });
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
    name: "duckdb",
    dialect: duckdb,
    standIn: false,
    async create(table, columns, rows) {
      const name = tableName("duckdb", table);
      await connection.run(
        `CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`,
      );
      const values = columns.map(([, t], index) => `CAST($${index + 1} AS ${t})`).join(", ");
      for (const row of rows) {
        const prepared = await connection.prepare(`INSERT INTO ${name} VALUES (${values})`);
        bindDuckdb(prepared, row);
        await prepared.run();
        prepared.destroySync();
      }
    },
    async raw(text, params) {
      const prepared = await connection.prepare(text);
      bindDuckdb(prepared, params);
      const reader = await prepared.runAndReadAll();
      prepared.destroySync();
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
  return {
    id: "postgres",
    name: "postgres",
    dialect: postgres,
    standIn: false,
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

let postgresNoted = false;

/**
 * What the PostgreSQL driver sets in every session it runs a statement in
 * (`packages/connectors`, `drivers/postgres/driver.ts`).
 */
const POSTGRES_SESSION = [
  "SET TimeZone = 'UTC'",
  "SET DateStyle = 'ISO, YMD'",
  "SET IntervalStyle = 'postgres'",
  "SET extra_float_digits = 3",
  "SET bytea_output = 'hex'",
];

/**
 * PostgreSQL on a real server: the one started for the run, or the one
 * `NOVI_TEST_POSTGRES_URL` names; null without one (the reason is printed
 * once). Each test process has a database of its own there, dropped when it
 * closes, so files running side by side never meet, and statements run as
 * the driver runs them: in its session settings, read by its parsers. It is
 * the PostgreSQL engine, held to the same expectations as PGlite: where the
 * two answer differently, the test fails.
 *
 * Its database orders text by code point and maps case by Unicode's simple
 * mappings (PostgreSQL 17's built-in `C.UTF-8`), as PGlite does. Novi does
 * not override either on PostgreSQL: on a database of another locale, text
 * orders by that locale's collation and case follows its character tables
 * (`docs/architecture.md`), so the expectations shared with the other
 * engines would not hold there. Before 17 the server's default is kept.
 */
async function openPostgresServer(): Promise<Engine | null> {
  const started = inject("postgres");
  if (started.url === null) {
    if (!postgresNoted) console.warn(started.reason);
    postgresNoted = true;
    return null;
  }
  const admin = new pg.Client({ connectionString: started.url });
  await admin.connect();
  // Letters and digits only; quoted as an identifier all the same.
  const database = `novi_test_${process.pid}_${randomBytes(4).toString("hex")}`;
  try {
    const version = Number(
      (await admin.query("show server_version_num")).rows[0]?.server_version_num,
    );
    await admin.query(
      version >= 170000
        ? `CREATE DATABASE ${quote(database)} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'`
        : `CREATE DATABASE ${quote(database)}`,
    );
  } catch (error) {
    await admin.end();
    throw error;
  }
  const url = new URL(started.url);
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  for (const statement of POSTGRES_SESSION) await client.query(statement);
  const types: pg.CustomTypesConfig = {
    getTypeParser: ((oid: number) =>
      parsers[oid] ?? pg.types.getTypeParser(oid)) as pg.CustomTypesConfig["getTypeParser"],
  };
  const query = async (text: string, values: readonly unknown[]) =>
    (await client.query<unknown[]>({ text, values: [...values], rowMode: "array", types })).rows;
  const create = async (
    table: string,
    columns: [string, string][],
    rows: readonly SqlParam[][],
  ) => {
    const name = tableName("postgres", table);
    await query(
      `CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`,
      [],
    );
    if (rows.length === 0) return;
    // One statement for all rows: each is a round trip to the server.
    const tuples = rows.map(
      (_, row) =>
        `(${columns.map(([, t], index) => `CAST($${row * columns.length + index + 1} AS ${t})`).join(", ")})`,
    );
    await query(`INSERT INTO ${name} VALUES ${tuples.join(", ")}`, rows.flat());
  };
  for (const table of TABLES) {
    await create(
      table.name,
      table.columns.map((column) => [column.name, column.sql.postgres]),
      table.rows as SqlParam[][],
    );
  }
  return {
    id: "postgres",
    name: "postgres (server)",
    dialect: postgres,
    standIn: false,
    create,
    raw: (text, params) => query(text, params),
    async close() {
      await client.end();
      await admin.query(`DROP DATABASE IF EXISTS ${quote(database)} WITH (FORCE)`);
      await admin.end();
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
  const post = async (
    text: string,
    params: readonly SqlParam[],
    format = true,
    kinds: readonly ParamKind[] = [],
  ) => {
    const body = new FormData();
    body.set("query", text);
    // A list is sent as the dialect wrote it, as the driver sends one.
    params.forEach((value, index) => {
      const list = kinds[index] === "list" && typeof value === "string";
      body.set(`param_p${index + 1}`, list ? value : clickhouseParam(value));
    });
    const query = new URLSearchParams(
      Object.entries({
        ...settings,
        ...(format ? { default_format: "JSONCompactEachRow" } : {}),
      }).map(([key, value]): [string, string] => [key, String(value)]),
    );
    const response = await fetch(`${url}/?${query}`, { method: "POST", body });
    const output = await response.text();
    // An error after the response began is framed by the response's own tag.
    const tag = response.headers.get("x-clickhouse-exception-tag");
    if (!response.ok || (tag !== null && output.includes(`__exception__\r\n${tag}\r\n`))) {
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
    // A fraction that is not zero is kept, for a \`DateTime64\`.
    const instant = /^(\d{4}-\d\d-\d\d)T([0-9:]{8})(?:\.0+|(\.\d+))?Z$/;
    // One statement, so the table is one part, as a loaded table is.
    if (rows.length === 0) return;
    // Past the thousand values ClickHouse takes as parameters, the rows go in the body.
    if (rows.length * typed.length > 900) {
      const body = rows.map((row) => JSON.stringify(row)).join("\n");
      const query = new URLSearchParams({
        ...Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, String(value)])),
        query: `INSERT INTO ${name} FORMAT JSONCompactEachRow`,
      });
      const response = await fetch(`${url}/?${query}`, { method: "POST", body });
      if (!response.ok) throw new Error(await response.text());
      return;
    }
    const tuples = rows.map(
      (_, row) =>
        `(${typed.map(([, t], index) => `{p${row * typed.length + index + 1}:${t}}`).join(", ")})`,
    );
    const params = rows.flatMap((row) =>
      row.map((value, index) =>
        typeof value === "string" && String(typed[index]?.[1]).includes("DateTime")
          ? value.replace(instant, "$1 $2$3")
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
    name: "clickhouse",
    dialect: clickhouse,
    standIn: false,
    create,
    async raw(text, params, kinds) {
      const output = await post(text, params, true, kinds);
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

/** A server of the MySQL family the tests reach: MariaDB's, started for the run, or a MySQL one. */
type MysqlServer = mysql2.ConnectionOptions;

let mariadbNoted = false;

/**
 * An engine of the MySQL family in a database of this process's own,
 * dropped when it closes. Statements run as the drivers run them: prepared,
 * with the dialect's session settings, times and large numbers as text.
 */
async function openMysqlFamily(
  id: "mariadb" | "mysql",
  dialect: Dialect,
  server: MysqlServer,
): Promise<Engine> {
  const connection = await mysql2.createConnection({
    ...server,
    charset: "utf8mb4",
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    jsonStrings: true,
    timezone: "Z",
    rowsAsArray: true,
    maxPreparedStatements: 64,
  });
  const settings = Object.entries(dialect.session?.settings ?? {});
  await connection.query(
    `SET ${settings.map(([name]) => `${name} = ?`).join(", ")}`,
    settings.map(([, value]) => value),
  );
  const database = SCHEMAS[id] as string;
  const name = (identifier: string) => `\`${identifier.replaceAll("`", "``")}\``;
  await connection.query(`DROP DATABASE IF EXISTS ${name(database)}`);
  await connection.query(`CREATE DATABASE ${name(database)}`);
  // ISO 8601 instants as the server reads them: UTC readings, the session being in UTC.
  const instant = /^(\d{4}-\d\d-\d\d)T([0-9:.]+)Z$/;
  const create = async (
    table: string,
    columns: [string, string][],
    rows: readonly SqlParam[][],
  ) => {
    const full = `${name(database)}.${name(table)}`;
    // NULL, or a TIMESTAMP would take the current time for a missing value.
    await connection.query(
      `CREATE TABLE ${full} (${columns.map(([c, t]) => `${name(c)} ${t} NULL`).join(", ")})`,
    );
    if (rows.length === 0) return;
    const tuples = rows.map(() => `(${columns.map(() => "?").join(", ")})`);
    const times = columns.map(([, type]) => /^(?:timestamp|datetime)/i.test(type));
    const values = rows.flatMap((row) =>
      row.map((value, index) =>
        typeof value === "string" && times[index] ? value.replace(instant, "$1 $2") : value,
      ),
    );
    await connection.query(`INSERT INTO ${full} VALUES ${tuples.join(", ")}`, values);
  };
  for (const table of TABLES) {
    await create(
      table.name,
      table.columns.map((column) => [column.name, column.sql[id]]),
      table.rows as SqlParam[][],
    );
  }
  return {
    id,
    name: id,
    dialect,
    standIn: false,
    create,
    async raw(text, params) {
      const [rows] = await connection.execute({
        sql: text,
        values: [...params],
        rowsAsArray: true,
      });
      return Array.isArray(rows) ? (rows as unknown[][]) : [];
    },
    async close() {
      await connection.query(`DROP DATABASE IF EXISTS ${name(database)}`);
      await connection.end();
    },
  };
}

/** MariaDB, on the server started for the run; null without one (the reason is printed once). */
async function openMariadb(): Promise<Engine | null> {
  const started = inject("mariadb");
  if (started.server === null) {
    if (!mariadbNoted) console.warn(started.reason);
    mariadbNoted = true;
    return null;
  }
  return openMysqlFamily("mariadb", mariadb, started.server);
}

/** MySQL, on the server `NOVI_TEST_MYSQL_URL` names; null without one. */
async function openMysql(): Promise<Engine | null> {
  const url = process.env.NOVI_TEST_MYSQL_URL;
  if (url === undefined || url === "") return null;
  return openMysqlFamily("mysql", mysql, { uri: url });
}

const asText = (value: string) => value;
/** PostgreSQL's types as the PostgreSQL and Redshift drivers read them. */
const parsers: Record<number, (value: string) => unknown> = {
  [types.TIMESTAMPTZ]: (value: string) =>
    Date.parse(value.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")),
  [types.TIMESTAMP]: asText,
  [types.DATE]: asText,
  [types.NUMERIC]: asText,
  [types.INT8]: asText,
  // A real as the double that is exactly its value, as the drivers read it.
  [types.FLOAT4]: (value: string) => Math.fround(Number(value)),
};

/** Runs `text` with `values`, and gives the rows as arrays read by `parsers`. */
type Query = (text: string, values: readonly SqlParam[]) => Promise<unknown[][]>;

interface Session {
  query: Query;
  close(): Promise<void>;
}

/**
 * Redshift on PGlite: the stand-ins created, the dialect's settings that
 * PostgreSQL has set, and each statement rewritten where PostgreSQL cannot
 * parse Redshift's syntax.
 */
async function standInRedshift(): Promise<Session> {
  const db = new PGlite();
  await db.exec(STAND_INS);
  for (const [name, value] of Object.entries(redshift.session?.settings ?? {})) {
    if (POSTGRES_SETTINGS.has(name)) await db.exec(`SET ${name} TO '${String(value)}'`);
  }
  return {
    async query(text, values) {
      const result = await db.query<unknown[]>(onPostgres(text), values as unknown[], {
        rowMode: "array",
        parsers,
      });
      return result.rows;
    },
    close: () => db.close(),
  };
}

/** A real Redshift cluster or workgroup, with every setting of the dialect, as the driver runs it. */
async function clusterRedshift(url: string): Promise<Session> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  for (const [name, value] of Object.entries(redshift.session?.settings ?? {})) {
    await client.query(`SET ${name} TO '${String(value)}'`);
  }
  const types: pg.CustomTypesConfig = {
    getTypeParser: ((oid: number) =>
      parsers[oid] ?? pg.types.getTypeParser(oid)) as pg.CustomTypesConfig["getTypeParser"],
  };
  return {
    async query(text, values) {
      const result = await client.query<unknown[]>({
        text,
        values: [...values],
        rowMode: "array",
        types,
      });
      return result.rows;
    },
    close: () => client.end(),
  };
}

let standInNoted = false;

/**
 * Redshift, in a schema of this process's own that is dropped when it
 * closes: a real cluster when `NOVI_TEST_REDSHIFT_URL` names one, PGlite
 * with stand-ins otherwise (said once per test file).
 */
async function openRedshift(): Promise<Engine> {
  const url = process.env.NOVI_TEST_REDSHIFT_URL;
  if (url === undefined && !standInNoted) {
    console.info(
      "Redshift: running on PostgreSQL with stand-ins. Set NOVI_TEST_REDSHIFT_URL to run on a cluster.",
    );
    standInNoted = true;
  }
  const session = url === undefined ? await standInRedshift() : await clusterRedshift(url);
  const schema = quote(SCHEMAS.redshift as string);
  const clear = () => session.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`, []);
  await clear();
  await session.query(`CREATE SCHEMA ${schema}`, []);
  const create = async (
    table: string,
    columns: [string, string][],
    rows: readonly SqlParam[][],
  ) => {
    const name = tableName("redshift", table);
    await session.query(
      `CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`,
      [],
    );
    if (rows.length === 0) return;
    // One statement for all rows: each statement takes a while on a cluster.
    const tuples = rows.map(
      (_, row) =>
        `(${columns.map(([, t], index) => `CAST($${row * columns.length + index + 1} AS ${t})`).join(", ")})`,
    );
    await session.query(`INSERT INTO ${name} VALUES ${tuples.join(", ")}`, rows.flat());
  };
  for (const table of TABLES) {
    await create(
      table.name,
      table.columns.map((column) => [column.name, column.sql.redshift]),
      table.rows as SqlParam[][],
    );
  }
  return {
    id: "redshift",
    name: "redshift",
    dialect: redshift,
    standIn: url === undefined,
    create,
    raw: (text, params) => session.query(text, params),
    async close() {
      await clear();
      await session.close();
    },
  };
}

let influxdbNoted = false;
/** How many times this process opened InfluxDB: each opening's tables have a prefix of their own. */
let influxdbOpened = 0;

/** InfluxDB's types of a table's columns, as the table API names them; a tag is the dictionary type. */
const INFLUX_FIELDS: Record<string, string> = {
  Utf8: "utf8",
  Int64: "int64",
  UInt64: "uint64",
  Float64: "float64",
  Boolean: "bool",
};
const INFLUX_TAG = "Dictionary(Int32, Utf8)";

/** A name, tag value, or text as line protocol escapes it. */
const lineName = (text: string) => text.replace(/[\\, =]/g, (char) => `\\${char}`);
const lineText = (text: string) => `"${text.replace(/[\\"]/g, (char) => `\\${char}`)}"`;

/** A field's value as line protocol writes it, by the column's type. */
function lineValue(value: SqlParam, type: string): string {
  switch (type) {
    case "Int64":
      return `${typeof value === "boolean" ? Number(value) : String(value)}i`;
    case "UInt64":
      return `${String(value)}u`;
    case "Float64": {
      const number = Number(value);
      return Object.is(number, -0) ? "-0.0" : String(number);
    }
    case "Boolean":
      return value === true || value === 1 ? "true" : "false";
    default:
      return lineText(String(value));
  }
}

/** A JSON line's values with numbers kept as written, so exact digits reach the decoder. */
function exactRow(line: string): Record<string, unknown> {
  const reviver = (_key: string, value: unknown, context?: { source?: string }): unknown =>
    typeof value === "number" && context?.source !== undefined ? context.source : value;
  return JSON.parse(line, reviver as never) as Record<string, unknown>;
}

/**
 * InfluxDB 3, on the server started for the run, or on `server`, one a
 * test started with settings of its own. InfluxDB 3 Core holds at
 * most five databases, so every test process shares one, and each names
 * its tables with a prefix of its own: the engine's dialect quotes a
 * table's name with the prefix (`quoteIdentifier`), so statements compiled
 * for `orders` read this process's `p1234_orders`. Tables are made with the
 * table API (a column of `Dictionary(Int32, Utf8)` is a tag, the rest are
 * fields), each row written as a line at its own nanosecond, or at the
 * nanoseconds since 1970 given as the value of a column `time` of type
 * `Timestamp(ns)`, with a field `novi_row` so a row of missing values is
 * still a line. Statements run as
 * the driver runs them: the query API's JSON lines, read in the order
 * `DESCRIBE` gives, numbers kept as written, a timestamp without a zone
 * read on UTC.
 */
export async function openInfluxdb(
  server?: { url: string; token: string } | undefined,
): Promise<Engine | null> {
  const started = server ?? inject("influxdb");
  if (started.url === null || started.token === null) {
    if (!influxdbNoted && "reason" in started) console.warn(started.reason);
    influxdbNoted = true;
    return null;
  }
  const { url, token } = started;
  const database = "novi_test";
  influxdbOpened += 1;
  const prefix = `p${process.pid}_${influxdbOpened}_`;
  const tables = new Set<string>();
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(text);
    return text;
  };
  const query = async (text: string, params: readonly SqlParam[]) => {
    const named = Object.fromEntries(params.map((value, index) => [String(index + 1), value]));
    const output = await post("/api/v3/query_sql", {
      db: database,
      q: text,
      params: named,
      format: "jsonl",
    }).catch((error: unknown) => {
      if (process.env.NOVI_TEST_SHOW_SQL) console.error(text, JSON.stringify(named));
      throw error;
    });
    return output
      .split("\n")
      .filter((line) => line !== "")
      .map(exactRow);
  };
  // Every process makes the database if it is not there; one of them does.
  await post("/api/v3/configure/database", { db: database }).catch(() => undefined);
  const drop = async (table: string) => {
    const at = new URLSearchParams({
      db: database,
      table: `${prefix}${table}`,
      hard_delete_at: "now",
    });
    await fetch(`${url}/api/v3/configure/table?${at}`, { method: "DELETE", headers });
  };
  const isTime = ([name, type]: [string, string]) => name === "time" && type === "Timestamp(ns)";
  /** Each table's columns, and how many rows it was given (the next row's nanosecond). */
  const made = new Map<string, { columns: [string, string][]; written: number }>();
  const append = async (table: string, rows: readonly SqlParam[][]) => {
    const target = made.get(table);
    if (target === undefined) throw new Error(`No table ${table} was made.`);
    const { columns } = target;
    const stored = `${prefix}${table}`;
    const timeAt = columns.findIndex(isTime);
    const lines = rows.map((row) => {
      const index = target.written++;
      const tags = columns
        .map(([name, type], column) => [name, type, row[column]] as const)
        .filter(([, type, value]) => type === INFLUX_TAG && value !== null && value !== "")
        .map(([name, , value]) => `,${lineName(name)}=${lineName(String(value))}`);
      const fields = columns
        .map(([name, type], column) => [name, type, row[column], column] as const)
        .filter(
          ([, type, value, column]) => type !== INFLUX_TAG && value !== null && column !== timeAt,
        )
        .map(([name, type, value]) => `${lineName(name)}=${lineValue(value as SqlParam, type)}`);
      fields.push(`novi_row=${index}i`);
      const at = timeAt < 0 ? String(index) : String(row[timeAt]);
      return `${lineName(stored)}${tags.join("")} ${fields.join(",")} ${at}`;
    });
    // In pieces well within the server's 10 MB a request.
    for (let start = 0; start < lines.length; start += 20_000) {
      const response = await fetch(`${url}/api/v3/write_lp?db=${database}&precision=nanosecond`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: lines.slice(start, start + 20_000).join("\n"),
      });
      if (!response.ok) throw new Error(await response.text());
    }
  };
  const create = async (
    table: string,
    columns: [string, string][],
    rows: readonly SqlParam[][],
  ) => {
    const stored = `${prefix}${table}`;
    if (tables.has(table)) await drop(table);
    tables.add(table);
    made.set(table, { columns, written: 0 });
    await post("/api/v3/configure/table", {
      db: database,
      table: stored,
      tags: columns.filter(([, type]) => type === INFLUX_TAG).map(([name]) => name),
      fields: [
        ...columns
          .filter((column) => column[1] !== INFLUX_TAG && !isTime(column))
          .map(([name, type]) => ({ name, type: INFLUX_FIELDS[type] ?? "utf8" })),
        { name: "novi_row", type: "int64" },
      ],
    });
    if (rows.length > 0) await append(table, rows);
  };
  for (const table of TABLES) {
    await create(
      table.name,
      table.columns.map((column) => [column.name, column.sql.influxdb]),
      table.rows as SqlParam[][],
    );
  }
  return {
    id: "influxdb",
    name: "influxdb",
    dialect: {
      ...influxdb,
      quoteIdentifier: (name) =>
        influxdb.quoteIdentifier(tables.has(name) ? `${prefix}${name}` : name),
    },
    standIn: false,
    create,
    append,
    influxql: (text, params) =>
      post("/api/v3/query_influxql", {
        db: database,
        q: text,
        params: Object.fromEntries(params.map((value, index) => [String(index + 1), value])),
        format: "jsonl",
      }),
    async raw(text, params) {
      const described = await query(`DESCRIBE ${text}`, params);
      const columns = described.map((row) => ({
        name: String(row.column_name),
        type: String(row.data_type),
      }));
      const rows = await query(text, params);
      // A timestamp without a zone is an instant on UTC, as the driver reads it.
      return rows.map((row) =>
        columns.map(({ name, type }) => {
          const value = row[name];
          if (value === undefined) return null;
          return /^Timestamp\([^,]*\)$/.test(type) && typeof value === "string"
            ? `${value}Z`
            : value;
        }),
      );
    },
    async close() {
      for (const table of tables) await drop(table);
    },
  };
}

/**
 * Opens every engine with the fixture data: the embedded ones, PostgreSQL's
 * server, ClickHouse, MariaDB, and InfluxDB when they are here, Redshift,
 * and MySQL when a server is named.
 */
export async function openEngines(): Promise<Engine[]> {
  const engines = await Promise.all([
    openSqlite(),
    openDuckdb(),
    openPostgres(),
    openPostgresServer(),
    openClickhouse(),
    openRedshift(),
    openMariadb(),
    openMysql(),
    openInfluxdb(),
  ]);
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
      case "report-local": {
        // A reading Novi computed: a bucket's first reading stands for its first moment.
        const at = parseTime(text, "UTC");
        return at === null ? null : clockStart(zonedParts(at, "UTC"), zones.reportTimeZone);
      }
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
  request: { text: string; params: readonly SqlParam[]; kinds?: readonly ParamKind[] },
  decoding: readonly ColumnDecoding[],
  zones: Zones,
): Promise<Value[][]> {
  const rows = await engine.raw(request.text, request.params, request.kinds);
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
    /**
     * The PostgreSQL server of the run (`scripts/postgres-test-server.mjs`):
     * the one `NOVI_TEST_POSTGRES_URL` names, or one started for the run;
     * or why there is none.
     */
    postgres: {
      url: string | null;
      ca: string | null;
      version: string | null;
      locale: string | null;
      reason: string | null;
    };
    /** The ClickHouse server of the run (`scripts/clickhouse-test-server.mjs`), or why there is none. */
    clickhouse: { url: string | null; reason: string | null };
    /** The MariaDB server of the run (`scripts/mariadb-test-server.mjs`), or why there is none. */
    mariadb: {
      server: { host: string; port: number; user: string; password: string } | null;
      reason: string | null;
    };
    /** The InfluxDB server of the run (`scripts/influxdb-test-server.mjs`) and its admin token, or why there is none. */
    influxdb: { url: string | null; token: string | null; reason: string | null };
    /**
     * A second InfluxDB server, which reads at most two of a table's files in
     * one query (`scripts/influxdb-files-test-server.mjs`), or why there is none.
     */
    influxdbFiles: { url: string | null; token: string | null; reason: string | null };
  }
}
