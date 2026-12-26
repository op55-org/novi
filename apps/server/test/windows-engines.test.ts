import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  type NativeQuery,
  type Query,
  questionRoutes,
  type ResultSet,
  ROOT_COLLECTION_ID,
  type RunEvent,
  resultRows,
  runRoutes,
  SQL_LANGUAGE,
  type StructuredQuery,
  type TableView,
  type ViewWindow,
  visitorRoutes,
} from "@novi/core";
import mysql2 from "mysql2/promise";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { builtinEngines } from "../src/engines.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { runEvents, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A table read on in windows, on every engine the suites start, over the
 * values a driver hands over as something else than the database holds:
 * not a number and the infinities of a double or of PostgreSQL's
 * `numeric` (handed over as missing), infinite dates and times, MariaDB's
 * dates that name no day, decimals a double rounds (and SQLite's, which are
 * doubles), and text padded to its width. Each is read through the window
 * route, as a question written in SQL and as a table (with a key and
 * without), sorted by each column both ways, in windows of 1, 3, and 7,
 * and each reading is held to the same view read in one window, and that
 * to the whole answer: every row once, its values as the run shows them.
 * A reading may instead be refused before its first window, with the
 * reason the person is told; and one sorted by a decimal with more digits
 * than a double holds stops where it meets one, saying so (exact decimals
 * travel as doubles until they travel as digits).
 */

declare module "vitest" {
  export interface ProvidedContext {
    clickhouse: { url: string | null; reason: string | null };
    mariadb: {
      server: {
        host: string;
        port: number;
        user: string;
        password: string;
        ca: string | null;
      } | null;
      reason: string | null;
    };
  }
}

const clickhouse = inject("clickhouse");
const mariadb = inject("mariadb");
const DATABASE = `novi_windows_${process.pid}`;

/** The rows a run keeps, so every table of a few rows reads on. */
const CUT = 3;
const SIZES = [1, 3, 7];

/** Why a reading of decimals a double rounds may stop where it meets one. */
const MORE_DIGITS = /more digits than Novi can compare exactly/;

/**
 * A type and its values, as SQL literals of its engine. `rounded`: its
 * values have more digits than a double holds, where a reading may stop.
 */
interface Kind {
  name: string;
  type: string;
  values: string[];
  rounded?: true;
}

/** Decimals a double rounds: past a double's whole numbers, the ends of 64 bits, a fraction past 2^53. */
const ROUNDED = [
  "0.1",
  "12345678901234567168",
  "0.0000001",
  "9223372036854775807",
  "-9223372036854775808",
  "9007199254740993.5",
  "0.1",
  "NULL",
];
/** Decimals of few digits, which a double rounds only in their last bit. */
const SHORT = ["0.1", "0.0000001", "2.5", "0.1", "NULL", "-0.3", "2.5"];

/** A day past the last a result's calendar has: it shows blank, and is there. */
const PAST = "'290000-01-01'";

const KINDS: Record<string, Kind[]> = {
  postgres: [
    {
      name: "num",
      type: "numeric",
      values: ["'NaN'", "1", "1.0", "'Infinity'", "'-Infinity'", "0.1", "NULL", "'NaN'", "2"],
    },
    { name: "numt", type: "numeric(10,2)", values: ["'NaN'", "1.5", "NULL", "2.25", "'NaN'"] },
    {
      name: "dbl",
      type: "double precision",
      values: ["0", "'NaN'", "'Infinity'", "'-Infinity'", "0.1", "NULL", "'NaN'"],
    },
    { name: "short", type: "numeric(20,10)", values: SHORT },
    { name: "rounded", type: "numeric", values: ROUNDED, rounded: true },
    {
      name: "day",
      type: "date",
      values: [
        "'infinity'",
        "'2026-01-01'",
        "'-infinity'",
        "NULL",
        "'2026-01-01'",
        "'0044-03-15 BC'",
        "'infinity'",
        PAST,
      ],
    },
    {
      name: "local",
      type: "timestamp",
      values: [
        "'infinity'",
        "'2026-01-01 00:00:00.000001'",
        "'-infinity'",
        "NULL",
        "'2026-01-01 00:00:00.000001'",
        "'0044-03-15 12:00 BC'",
        PAST,
      ],
    },
    {
      name: "instant",
      type: "timestamptz",
      values: [
        "'infinity'",
        "'2026-01-01 00:00:00+00'",
        "'-infinity'",
        "NULL",
        "'2026-01-01 00:00:00+00'",
        PAST,
      ],
    },
    { name: "chr", type: "char(3)", values: ["'a'", "'a  '", "' a'", "'b'", "NULL", "'a'", "''"] },
  ],
  mariadb: [
    { name: "short", type: "DECIMAL(20,10)", values: SHORT },
    { name: "rounded", type: "DECIMAL(38,17)", values: ROUNDED, rounded: true },
    {
      name: "day",
      type: "DATE",
      values: [
        "'0000-00-00'",
        "'2026-01-01'",
        "'2026-00-00'",
        "NULL",
        "'2026-01-01'",
        "'0000-00-00'",
      ],
    },
    {
      name: "local",
      type: "DATETIME(6)",
      values: [
        "'0000-00-00 00:00:00'",
        "'2026-01-01 00:00:00.000001'",
        "NULL",
        "'2026-01-01 00:00:00.000001'",
      ],
    },
    { name: "chr", type: "CHAR(3)", values: ["'a'", "'a  '", "' a'", "'b'", "NULL", "'a'", "''"] },
  ],
  clickhouse: [
    {
      name: "dbl",
      type: "Nullable(Float64)",
      values: ["0", "nan", "inf", "-inf", "0.1", "NULL", "nan"],
    },
    { name: "short", type: "Nullable(Decimal(20, 10))", values: SHORT },
    { name: "rounded", type: "Nullable(Decimal(38, 17))", values: ROUNDED, rounded: true },
    {
      name: "fixed",
      type: "Nullable(FixedString(3))",
      values: ["'a'", "'a\\0'", "' a'", "'b'", "NULL", "'a'"],
    },
  ],
  sqlite: [
    { name: "real", type: "REAL", values: ["0.0", "1e999", "-1e999", "0.1", "NULL", "1e999"] },
    // A decimal SQLite holds as a double, or as a whole number of 64 bits.
    {
      name: "held",
      type: "DECIMAL(38,17)",
      values: [
        "12345678901234567168",
        "0.1",
        "0.0000001",
        "9223372036854775808",
        "-9223372036854775808",
        "9007199254740993.5",
        "0.1",
        "NULL",
        "12345678901234567168",
      ],
    },
    { name: "rounded", type: "DECIMAL(38,17)", values: ROUNDED, rounded: true },
  ],
  duckdb: [
    {
      name: "dbl",
      type: "DOUBLE",
      values: ["0", "'nan'", "'inf'", "'-inf'", "0.1", "NULL", "'nan'"],
    },
    { name: "short", type: "DECIMAL(20,10)", values: SHORT },
    { name: "rounded", type: "DECIMAL(38,17)", values: ROUNDED, rounded: true },
    {
      name: "day",
      type: "DATE",
      values: ["'infinity'", "'2026-01-01'", "'-infinity'", "NULL", "'2026-01-01'", PAST],
    },
    {
      name: "local",
      type: "TIMESTAMP",
      values: [
        "'infinity'",
        "'2026-01-01 00:00:00.000001'",
        "'-infinity'",
        "NULL",
        "'2026-01-01 00:00:00.000001'",
        PAST,
      ],
    },
  ],
};

let server: TestServer;
let admin: TestClient;
let dir: string;
let database: FreshDatabase | null = null;
const sources: Record<string, string> = {};
const schemas: Record<string, string | null> = {};

const chQuery = async (text: string) => {
  const response = await fetch(`${clickhouse.url}/?session_timezone=UTC`, {
    method: "POST",
    body: text,
  });
  if (!response.ok) throw new Error(await response.text());
};

const mariaConnection = () => {
  const s = mariadb.server;
  if (s === null) throw new Error("No MariaDB server.");
  return mysql2.createConnection({
    host: s.host,
    port: s.port,
    user: s.user,
    password: s.password,
    ...(s.ca ? { ssl: { ca: s.ca } } : {}),
  });
};

/** Each kind's rows: keyless ones repeat each value under two `n`s; keyed ones number them. */
const keyless = (kind: Kind) =>
  kind.values.map((value, i) => `(${(i % 2) + 1}, ${value})`).join(", ");
const keyed = (kind: Kind) => kind.values.map((value, i) => `(${i + 1}, ${value})`).join(", ");

async function addSource(engine: string, settings: Record<string, unknown>, schema: string | null) {
  const made = await admin.ok(datasourceRoutes.create, {
    body: { name: engine, engine, settings, timeZone: null, access: "none" } as never,
  });
  sources[engine] = made.id;
  schemas[engine] = schema;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "novi-windows-engines-"));
  server = await createTestServer({ engines: builtinEngines(), runLimits: { maxRows: CUT } });
  admin = await server.setupAdmin();
  if (hasPostgres) {
    database = await freshDatabase();
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    for (const kind of KINDS.postgres ?? []) {
      await client.query(`CREATE TABLE t_${kind.name} (n int NOT NULL, v ${kind.type})`);
      await client.query(`INSERT INTO t_${kind.name} VALUES ${keyless(kind)}`);
      await client.query(`CREATE TABLE k_${kind.name} (id int PRIMARY KEY, v ${kind.type})`);
      await client.query(`INSERT INTO k_${kind.name} VALUES ${keyed(kind)}`);
    }
    await client.end();
    const url = new URL(database.url);
    await addSource(
      "postgres",
      {
        host: url.hostname,
        port: Number(url.port),
        database: url.pathname.slice(1),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        tls: "disable",
      },
      "public",
    );
  }
  if (mariadb.server !== null) {
    const connection = await mariaConnection();
    await connection.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await connection.query(`CREATE DATABASE ${DATABASE} CHARACTER SET utf8mb4`);
    // Dates that name no day are taken only where the mode allows them.
    await connection.query("SET SESSION sql_mode = ''");
    for (const kind of KINDS.mariadb ?? []) {
      await connection.query(
        `CREATE TABLE ${DATABASE}.t_${kind.name} (n INT NOT NULL, v ${kind.type})`,
      );
      await connection.query(`INSERT INTO ${DATABASE}.t_${kind.name} VALUES ${keyless(kind)}`);
      await connection.query(
        `CREATE TABLE ${DATABASE}.k_${kind.name} (id INT PRIMARY KEY, v ${kind.type})`,
      );
      await connection.query(`INSERT INTO ${DATABASE}.k_${kind.name} VALUES ${keyed(kind)}`);
    }
    await connection.end();
    const s = mariadb.server;
    await addSource(
      "mariadb",
      {
        host: s.host,
        port: s.port,
        database: DATABASE,
        user: s.user,
        password: s.password,
        tls: s.ca ? "require" : "disable",
      },
      DATABASE,
    );
  }
  if (clickhouse.url !== null) {
    await chQuery(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await chQuery(`CREATE DATABASE ${DATABASE}`);
    for (const kind of KINDS.clickhouse ?? []) {
      await chQuery(
        `CREATE TABLE ${DATABASE}.t_${kind.name} (n Int32, v ${kind.type}) ENGINE = MergeTree ORDER BY tuple()`,
      );
      await chQuery(`INSERT INTO ${DATABASE}.t_${kind.name} VALUES ${keyless(kind)}`);
    }
    const url = new URL(clickhouse.url);
    await addSource(
      "clickhouse",
      {
        host: url.hostname,
        port: Number(url.port),
        database: DATABASE,
        user: "default",
        tls: "disable",
      },
      DATABASE,
    );
  }
  const path = join(dir, "windows.sqlite");
  const lite = new DatabaseSync(path);
  for (const kind of KINDS.sqlite ?? []) {
    lite.exec(`CREATE TABLE t_${kind.name} (n INTEGER NOT NULL, v ${kind.type})`);
    lite.exec(`INSERT INTO t_${kind.name} VALUES ${keyless(kind)}`);
    lite.exec(`CREATE TABLE k_${kind.name} (id INTEGER PRIMARY KEY, v ${kind.type})`);
    lite.exec(`INSERT INTO k_${kind.name} VALUES ${keyed(kind)}`);
  }
  lite.exec(`
    CREATE TABLE __novi_rows(c0 TEXT, c1 INTEGER, __members BOOLEAN);
    INSERT INTO __novi_rows VALUES
      ('a', 1, 0), ('a', 2, 1), ('a'||char(0)||'b', 3, 0), ('a'||char(0)||'b', 4, 1);
    CREATE TABLE __novi_rows_(c0 INTEGER, c1 REAL);
    INSERT INTO __novi_rows_ VALUES (1, 10), (2, 20), (3, 30), (4, 40);
  `);
  lite.close();
  await addSource("sqlite", { path }, null);
  // DuckDB's rows are a statement's: its source reads files, and a question here reads none.
  const file = join(dir, "one.csv");
  writeFileSync(file, "a\n1\n");
  await addSource("duckdb", { dataFiles: file }, null);
  await server.services.jobs.runDue();
}, 300_000);

afterAll(async () => {
  await server?.stop();
  await database?.drop().catch(() => {});
  if (clickhouse.url !== null) await chQuery(`DROP DATABASE IF EXISTS ${DATABASE}`).catch(() => {});
  if (mariadb.server !== null) {
    const connection = await mariaConnection();
    await connection.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await connection.end();
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const native = (engine: string, text: string): NativeQuery => ({
  type: "native",
  version: 1,
  datasourceId: sources[engine] ?? "",
  language: SQL_LANGUAGE,
  text,
  tags: [],
});

const table = (engine: string, name: string): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: sources[engine] ?? "",
  source: { type: "table", schema: schemas[engine] ?? null, table: name },
  stages: [{}],
});

type Row = Record<string, string | number | boolean | null>;

/** The answer as a run shows it, whole, and the run that keeps `CUT` rows: its sealed columns. */
async function answers(query: Query): Promise<{ whole: ResultSet; sealed: string | undefined }> {
  const limits = server.services.pipeline.limits;
  const result = async () => {
    const events = await runEvents(admin, runRoutes.adHoc, { body: { query } });
    const found = events.find((event) => event.type === "result");
    if (found?.type !== "result") throw new Error(`The run failed: ${JSON.stringify(events)}`);
    return found.result;
  };
  limits.maxRows = 1000;
  let whole: ResultSet;
  try {
    whole = await result();
  } finally {
    limits.maxRows = CUT;
  }
  return { whole, sealed: (await result()).sealedColumns };
}

/**
 * How a reading went: its rows, and `ended`, a refusal before its first
 * window, a stop, or a window after the first that failed.
 */
interface Read {
  rows: Row[];
  end: { ended: true } | { refused: string } | { stopped: string } | { failed: string };
}

async function readOn(
  query: Query,
  sealed: string | undefined,
  view: TableView,
  limit: number,
): Promise<Read> {
  let reading: string | null = null;
  let after: string | null = null;
  const rows: Row[] = [];
  for (let round = 0; round < 100; round++) {
    const events: RunEvent[] = await runEvents(admin, runRoutes.queryWindow, {
      body: {
        query,
        ...(sealed === undefined ? {} : { columns: sealed }),
        view,
        window: { part: "rows", parent: [], after, skip: 0, limit },
        reading,
      },
    });
    const error = events.find((event) => event.type === "error");
    if (error?.type === "error") {
      return {
        rows,
        end: round === 0 ? { refused: error.error.message } : { failed: error.error.message },
      };
    }
    const result = events.find((event) => event.type === "result");
    const end = events.find((event) => event.type === "window");
    if (result?.type !== "result" || end?.type !== "window") {
      throw new Error(`A window answered otherwise: ${JSON.stringify(events)}`);
    }
    rows.push(...(resultRows(result.result) as Row[]));
    if (!end.more) return { rows, end: { ended: true } };
    if (end.next === null) return { rows, end: { stopped: end.stop ?? "" } };
    reading = end.reading.token;
    after = end.next;
  }
  throw new Error("The reading did not end.");
}

const sorted = (rows: readonly Row[]) => rows.map((row) => JSON.stringify(row)).sort();

/** What a survey found: readings refused before they started, readings stopped, and faults. */
interface Found {
  refused: string[];
  stopped: string[];
  faults: string[];
}

const short = (value: unknown) => JSON.stringify(value).slice(0, 600);

/**
 * Reads `query` sorted by each of `columns` both ways, in windows of each
 * size, and holds each reading to the view read in one window, and that to
 * the whole answer. A reading refused before its first window is refused at
 * every size; one that stops does so for a decimal a double rounds, after
 * the rows the view reads first. Anything else is a fault.
 */
async function holds(found: Found, label: string, query: Query, columns: string[], kind: Kind) {
  const { whole, sealed } = await answers(query);
  const expected = resultRows(whole) as Row[];
  for (const column of columns) {
    for (const direction of ["asc", "desc"] as const) {
      const view: TableView = { version: 1, sort: [{ column, direction }] };
      const at = `${label} by ${column} ${direction}`;
      // A window holds no more rows than a run keeps: the view in one window is read with more.
      const limits = server.services.pipeline.limits;
      limits.maxRows = 1000;
      let once: Read;
      try {
        once = await readOn(query, sealed, view, expected.length + 1);
      } finally {
        limits.maxRows = CUT;
      }
      if ("refused" in once.end) {
        found.refused.push(`${at}: ${once.end.refused}`);
        for (const size of SIZES) {
          const read = await readOn(query, sealed, view, size);
          if (JSON.stringify(read) !== JSON.stringify({ rows: [], end: once.end }))
            found.faults.push(`${at} in windows of ${size}: ${short(read)}`);
        }
        continue;
      }
      // Read in one window, the view is the whole answer, its values as the run shows them.
      if (JSON.stringify(sorted(once.rows)) !== JSON.stringify(sorted(expected))) {
        found.faults.push(`${at} in one window: ${short(once.rows)}, the run: ${short(expected)}`);
        continue;
      }
      for (const size of SIZES) {
        const read = await readOn(query, sealed, view, size);
        if ("stopped" in read.end) {
          // Only a decimal a double rounds stops a reading, after the rows the view reads first.
          const fits =
            kind.rounded === true &&
            MORE_DIGITS.test(read.end.stopped) &&
            JSON.stringify(read.rows) === JSON.stringify(once.rows.slice(0, read.rows.length));
          if (fits)
            found.stopped.push(`${at} in windows of ${size}, after ${read.rows.length} rows`);
          else found.faults.push(`${at} in windows of ${size}: ${short(read)}`);
          continue;
        }
        if (!("ended" in read.end) || JSON.stringify(read.rows) !== JSON.stringify(once.rows))
          found.faults.push(
            `${at} in windows of ${size}: ${short(read)}, in one window: ${short(once.rows)}`,
          );
      }
    }
  }
}

/** Each kind as SQL and as tables of its engine, with `withKey` where its tables have one. */
async function survey(engine: string, quote: (name: string) => string, withKey: boolean) {
  const found: Found = { refused: [], stopped: [], faults: [] };
  for (const kind of KINDS[engine] ?? []) {
    const schema = schemas[engine];
    const name = (prefix: string) =>
      schema
        ? `${quote(schema)}.${quote(`${prefix}_${kind.name}`)}`
        : quote(`${prefix}_${kind.name}`);
    const sql = native(engine, `SELECT n, v FROM ${name("t")}`);
    await holds(found, `${engine} SQL ${kind.name}`, sql, ["v", "n"], kind);
    await holds(
      found,
      `${engine} table t_${kind.name}`,
      table(engine, `t_${kind.name}`),
      ["v", "n"],
      kind,
    );
    if (withKey)
      await holds(
        found,
        `${engine} table k_${kind.name}`,
        table(engine, `k_${kind.name}`),
        ["v"],
        kind,
      );
  }
  return found;
}

describe("a table read on over values its driver hands over as another", () => {
  it.skipIf(!hasPostgres)(
    "reads every row once on PostgreSQL, or is refused before it starts",
    async () => {
      const found = await survey("postgres", (name) => `"${name}"`, true);
      console.log(JSON.stringify(found, null, 1));
      expect(found.faults).toEqual([]);
    },
  );

  it.skipIf(mariadb.server === null)(
    "reads every row once on MariaDB, or is refused before it starts",
    async () => {
      const found = await survey("mariadb", (name) => `\`${name}\``, true);
      console.log(JSON.stringify(found, null, 1));
      expect(found.faults).toEqual([]);
    },
  );

  it.skipIf(clickhouse.url === null)(
    "reads every row once on ClickHouse, or is refused before it starts",
    async () => {
      const found = await survey("clickhouse", (name) => `\`${name}\``, false);
      console.log(JSON.stringify(found, null, 1));
      expect(found.faults).toEqual([]);
    },
  );

  it("reads every row once on SQLite, or is refused before it starts", async () => {
    const found = await survey("sqlite", (name) => `"${name}"`, true);
    console.log(JSON.stringify(found, null, 1));
    expect(found.faults).toEqual([]);
  });

  it("reads every row once on DuckDB, or is refused before it starts", async () => {
    const found: Found = { refused: [], stopped: [], faults: [] };
    for (const kind of KINDS.duckdb ?? []) {
      const rows = kind.values.map(
        (value, i) => `(${(i % 2) + 1}, CAST(${value} AS ${kind.type}))`,
      );
      const text = `SELECT n, v FROM (VALUES ${rows.join(", ")}) AS t(n, v)`;
      await holds(found, `duckdb SQL ${kind.name}`, native("duckdb", text), ["v", "n"], kind);
    }
    console.log(JSON.stringify(found, null, 1));
    expect(found.faults).toEqual([]);
  });
});

// The same owned databases can change shape between requests. Recreate
// the table so the added field can occupy any position on every engine.
async function replaceReadings(engine: string, columns: string[], numbers: (number | string)[]) {
  if (engine === "duckdb") {
    // The CSV is a temporary view bound when DuckDB opens a connection.
    const file = join(mkdtempSync(join(dir, "next-")), "one.csv");
    writeFileSync(file, `${columns.join(",")}\n${numbers.join(",")}\n`);
    const params = { id: sources[engine] ?? "" };
    const { revision, settingsVersion } = await admin.ok(datasourceRoutes.get, { params });
    await admin.ok(datasourceRoutes.update, {
      params,
      body: { revision, settingsVersion, settings: { dataFiles: file } },
    });
    return;
  }
  const name = ["clickhouse", "mariadb"].includes(engine) ? `${DATABASE}.readings` : "readings";
  const type = engine === "clickhouse" ? "Int32" : "INTEGER";
  const text = engine === "clickhouse" ? "String" : "VARCHAR(16)";
  const statements = [
    `DROP TABLE IF EXISTS ${name}`,
    `CREATE TABLE ${name} (${columns.map((c, i) => `${c} ${typeof numbers[i] === "string" ? text : type}`).join(", ")})${engine === "clickhouse" ? " ENGINE = Memory" : ""}`,
    `INSERT INTO ${name} VALUES (${numbers.map((n) => (n === "five" ? "'five'" : n)).join(",")})`,
  ];
  if (engine === "postgres" && database) {
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      for (const sql of statements) await client.query(sql);
    } finally {
      await client.end();
    }
  } else if (engine === "mariadb") {
    const client = await mariaConnection();
    try {
      for (const sql of statements) await client.query(sql);
    } finally {
      await client.end();
    }
  } else if (engine === "clickhouse") {
    for (const sql of statements) await chQuery(sql);
  } else {
    const db = new DatabaseSync(join(dir, "windows.sqlite"));
    try {
      for (const sql of statements) db.exec(sql);
    } finally {
      db.close();
    }
  }
}

for (const [engine, available] of [
  ["postgres", hasPostgres],
  ["mariadb", !!mariadb.server],
  ["clickhouse", !!clickhouse.url],
  ["sqlite", true],
  ["duckdb", true],
] as const) {
  it.skipIf(!available)(
    `holds public outputs across table changes on ${engine}`,
    async () => {
      await sharing(admin);
      const guest = server.client();
      const name = engine === "duckdb" ? "one" : "readings";
      if (engine === "duckdb") schemas[engine] = "main";
      const base = table(engine, name);
      const set = async (columns: string[], values: (number | string)[]) => {
        await replaceReadings(engine, columns, values);
        await syncDatasource(server.services, base.datasourceId);
        server.clock.advance(61_000);
      };
      await set(["units", "cost"], [2, 3]);
      const save = async (query: Query) =>
        (
          await admin.ok(questionRoutes.create, {
            body: { name: `${engine} readings`, collectionId: ROOT_COLLECTION_ID, query },
          })
        ).id;
      const star = await save(native(engine, `SELECT * FROM ${name}`));
      await runResult(admin, runRoutes.question, { params: { id: star }, body: {} });
      const all = await save(base);
      const ids = {
        all,
        star,
        named: await save({ ...base, stages: [{ fields: [col("units"), col("cost")] }] }),
        nested: await save({ ...base, source: { type: "question", questionId: all } }),
        sqlSource: await save({ ...base, source: { type: "question", questionId: star } }),
        join: await save({
          ...base,
          stages: [
            {
              joins: [
                {
                  alias: "other",
                  source: base.source,
                  strategy: "left",
                  on: call("=", [col("units"), col("units", { join: "other" })]),
                },
              ],
            },
          ],
        }),
        repeated: await save(native(engine, `SELECT *, 8 AS internal_note FROM ${name}`)),
      };
      const readers = new Map<string, () => Promise<ResultSet | string>>();
      for (const [kind, id] of Object.entries(ids)) {
        const link = await makeLink(admin, { kind: "question", id });
        const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
        readers.set(kind, () => answer(guest, link, publicationId, publicationId));
      }
      for (const { fields, values, expected } of [
        { fields: ["internal_note", "units", "cost"], values: [987654, 4, 5], expected: [4, 5] },
        { fields: ["units", "internal_note", "cost"], values: [4, 987654, 5], expected: [4, 5] },
        { fields: ["units", "cost", "internal_note"], values: [4, 5, 987654], expected: [4, 5] },
        { fields: ["units", "internal_note"], values: [4, 987654], expected: [4] },
        {
          fields: ["units", "cost", "internal_note"],
          values: [4, "five", 987654],
          expected: [4, "five"],
        },
      ]) {
        await set(fields, values);
        const lost = expected.length === 1;
        const retyped = expected.includes("five");
        for (const [kind, read] of readers) {
          const result = await read(),
            label = `${engine}, ${kind}, ${fields}`;
          if (kind === "repeated" && engine === "clickhouse") {
            // Here the literal keeps its name, but the same qualification
            // can move an approved name to the other side of a join.
            const raw = await runResult(admin, runRoutes.question, {
              params: { id: ids.repeated },
              body: { fresh: true },
            });
            expect(raw.columns.filter((c) => c.reportedName === "internal_note")).toHaveLength(1);
            expect(raw.columns.some((c) => c.reportedName?.endsWith(".internal_note"))).toBe(true);
            const key = raw.columns.find((c) => c.reportedName === "internal_note")?.name;
            expect(key && Number(resultRows(raw)[0]?.[key])).toBe(8);
            expect(result, label).toBe("This question cannot be shown.");
            continue;
          }
          if (kind === "repeated" || (lost && kind === "named")) {
            expect(result, label).toBe("This question cannot be shown.");
            continue;
          }
          if ((lost || retyped) && kind === "sqlSource" && typeof result === "string") {
            expect(result, label).toBe("This question cannot be shown.");
            continue;
          }
          if (typeof result === "string") throw Error(`${label}: ${result}`);
          expect(
            result.columns.map((c) => c.name),
            label,
          ).not.toContain("internal_note");
          const row = Object.values(resultRows(result)[0] ?? {});
          expect(
            row.map((v) => (v === "five" ? v : Number(v))),
            label,
          ).toEqual(kind === "join" ? [...expected, ...expected] : expected);
        }
      }
    },
    90000,
  );
}

function pivotReader(query: NativeQuery, sealed: string | undefined, view: TableView) {
  let reading: string | null = null;
  return async (window: ViewWindow) => {
    const events = await runEvents(admin, runRoutes.queryWindow, {
      body: { query, columns: sealed, view, window, reading },
    });
    const result = events.find((e) => e.type === "result");
    const end = events.find((e) => e.type === "window");
    if (!result || !end) throw new Error(JSON.stringify(events));
    reading = end.reading.token;
    return { rows: resultRows(result.result), next: end.next };
  };
}

it("keeps real SQLite tables and columns distinct from wrapper and pivot names", async () => {
  const query = native(
    "sqlite",
    `SELECT l.c0 AS __v0, l.__members AS __key, r.c1 AS __records, l.c1 AS c0
     FROM "__NOVI_ROWS" l JOIN __novi_rows_ r ON l.c1 = r.c0 ORDER BY l.c1`,
  );
  const { whole, sealed } = await answers(query);
  expect(resultRows(whole)).toEqual([
    { __v0: "a", __key: false, __records: 10, c0: 1 },
    { __v0: "a", __key: true, __records: 20, c0: 2 },
    { __v0: "a\0b", __key: false, __records: 30, c0: 3 },
    { __v0: "a\0b", __key: true, __records: 40, c0: 4 },
  ]);
  const read = pivotReader(query, sealed, {
    version: 1,
    sort: [],
    pivot: {
      by: [{ kind: "value", column: "__v0" }],
      across: { kind: "value", column: "__key" },
      sort: [],
      maxKeys: 2,
      acrossOrder: "asc",
      totals: { row: false, columns: false },
      aggregates: [{ name: "rate", of: { kind: "column", column: "__records", function: "only" } }],
    },
  });
  const axis = await read({ part: "across", keys: [], limit: 2, skip: 0, after: null });
  const keys = axis.rows.map((row) => row.__key ?? null);
  expect(keys).toEqual([false, true]);
  expect((await read({ part: "totals", keys })).rows[0]).toMatchObject({
    __rows: 2,
    __across: 2,
    __records: 4,
  });
  const page = await read({ part: "pivot", keys, limit: 2, skip: 0, after: null });
  expect(page.rows).toMatchObject([
    { __key: "a", __members: 2, __rows: 2, __records: 4, __c0_0: 10, __c1_0: 20 },
    { __key: "a\0b", __members: 2, __rows: 2, __records: 4, __c0_0: 30, __c1_0: 40 },
  ]);
});

for (const [engine, available, nul] of [
  ["sqlite", true, "'a'||char(0)||'b'"],
  ["duckdb", true, "'a'||chr(0)||'b'"],
  ["mariadb", !!mariadb.server, "CONCAT('a',CHAR(0 USING utf8mb4),'b')"],
  ["clickhouse", !!clickhouse.url, "'a\\0b'"],
] as const) {
  it.skipIf(!available).each(["a", "x"])(
    `keeps a NUL on both pivot axes beside %s on ${engine}`,
    async (other) => {
      const query = native(
        engine,
        `SELECT ${nul} AS d, ${nul} AS a, 2 AS v UNION ALL SELECT '${other}', '${other}', 1 UNION ALL SELECT '${other}', '${other}', 1 UNION ALL SELECT '${other}', '${other}', 1`,
      );
      const { whole, sealed } = await answers(query);
      const value = "a\0b";
      expect(
        resultRows(whole)
          .map((row) => row.a)
          .sort(),
      ).toEqual([value, other, other, other].sort());
      const view: TableView = {
        version: 1,
        sort: [],
        pivot: {
          by: [{ kind: "value", column: "d" }],
          across: { kind: "value", column: "a" },
          sort: [],
          maxKeys: 2,
          acrossOrder: "asc",
          totals: { row: true, columns: true },
          aggregates: [{ name: "amount", of: { kind: "column", column: "v", function: "sum" } }],
        },
      };
      const read = pivotReader(query, sealed, view);
      const axis = await read({ part: "across", keys: [], limit: 2, skip: 0, after: null });
      const keys = axis.rows.map((row) => row.__key ?? null);
      expect([...keys].sort()).toEqual([value, other].sort());
      const i = keys.indexOf(value);
      expect((await read({ part: "totals", keys })).rows[0]).toMatchObject({
        [`__c${i}_0`]: 2,
        __t0: 5,
      });
      const page = { part: "pivot" as const, keys, limit: 1, skip: 0, after: null };
      const first = await read(page);
      expect(first.next).toBeTruthy();
      const second = await read({ ...page, after: first.next });
      expect([...first.rows, ...second.rows].map((row) => row.__key)).toEqual(keys);
      expect([...first.rows, ...second.rows][i]).toMatchObject({ [`__c${i}_0`]: 2, __t0: 2 });
    },
  );
}
