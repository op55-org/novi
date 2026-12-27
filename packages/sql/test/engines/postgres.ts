import { randomBytes } from "node:crypto";
import { PGlite, types } from "@electric-sql/pglite";
import pg from "pg";
import { inject } from "vitest";
import { postgres, type SqlParam } from "../../src/index.ts";
import {
  AGGREGATES,
  callsIn,
  compared,
  explain,
  type PlanRequest,
  type PlanShape,
  texts,
} from "../plans.ts";
import { IPV4, infinities, LOUD_UUID, MOODS, qualified, quote, UUIDS } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT32,
  FLOAT64,
  float,
  int,
  type Lacking,
  type TimeSql,
} from "./descriptor.ts";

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
  }
}

const asText = (value: string) => value;
/** PostgreSQL's types as the PostgreSQL and Redshift drivers read them. */
export const PARSERS: Record<number, (value: string) => unknown> = {
  [types.TIMESTAMPTZ]: (value: string) =>
    Date.parse(value.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")),
  [types.TIMESTAMP]: asText,
  [types.DATE]: asText,
  [types.NUMERIC]: asText,
  [types.INT8]: asText,
  // A real as the double that is exactly its value, as the drivers read it.
  [types.FLOAT4]: (value: string) => Math.fround(Number(value)),
};

/** `PARSERS` as `pg` takes them, the client's own for every other type. */
export const PG_TYPES: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number) =>
    PARSERS[oid] ?? pg.types.getTypeParser(oid)) as pg.CustomTypesConfig["getTypeParser"],
};

/** A `CREATE TABLE` and one `INSERT` of every row, values cast to their columns' types. */
export async function createWith(
  query: (text: string, values: readonly SqlParam[]) => Promise<unknown>,
  name: string,
  columns: [string, string][],
  rows: readonly SqlParam[][],
): Promise<void> {
  await query(
    `CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`,
    [],
  );
  if (rows.length === 0) return;
  // One statement for all rows: on a server, each is a round trip.
  const tuples = rows.map(
    (_, row) =>
      `(${columns.map(([, t], index) => `CAST($${row * columns.length + index + 1}${t === "bytea" ? "::text" : ""} AS ${t})`).join(", ")})`,
  );
  await query(`INSERT INTO ${name} VALUES ${tuples.join(", ")}`, rows.flat());
}

/** PostgreSQL through PGlite, embedded, in UTC. */
async function openPglite(): Promise<Engine> {
  const db = new PGlite();
  await db.exec("SET TIME ZONE 'UTC'");
  const query = async (text: string, values: readonly SqlParam[]) =>
    (await db.query<unknown[]>(text, values as unknown[], { rowMode: "array", parsers: PARSERS }))
      .rows;
  return {
    id: "postgres",
    name: "postgres",
    dialect: postgres,
    descriptor: POSTGRES,
    inProcess: true,
    async names(text, params = []) {
      return (await db.query(text, [...params], { rowMode: "array" })).fields.map(
        (field) => field.name,
      );
    },
    create: (table, columns, rows) => createWith(query, qualified("public", table), columns, rows),
    raw: (text, params) => query(text, params),
    async close() {
      await db.close();
    },
  };
}

/**
 * What the PostgreSQL driver sets in every session it runs a statement in
 * (`packages/connectors`, `drivers/postgres/driver.ts`).
 */
const SESSION = [
  "SET TimeZone = 'UTC'",
  "SET DateStyle = 'ISO, YMD'",
  "SET IntervalStyle = 'postgres'",
  "SET extra_float_digits = 3",
  "SET bytea_output = 'hex'",
];

/**
 * PostgreSQL on a real server: the one started for the run
 * (`scripts/postgres-test-server.mjs`), or the one `NOVI_TEST_POSTGRES_URL`
 * names. Each test process has a database of its own there, dropped when it
 * closes, so files running side by side never meet, and statements run as
 * the driver runs them: in its session settings, read by its parsers. It is
 * the PostgreSQL engine, held to the same expectations as PGlite: where the
 * two answer differently, the test fails.
 *
 * Its database orders text by code point, and from PostgreSQL 17 maps case by
 * Unicode's simple mappings (its built-in `C.UTF-8`), as PGlite does. Novi does
 * not override either on PostgreSQL: on a database of another locale, text
 * orders by that locale's collation and case follows its character tables
 * (`docs/architecture.md`), so the expectations shared with the other
 * engines would not hold there. Before 17 case follows the server's default.
 */
async function openServer(): Promise<Engine | Lacking> {
  const started = inject("postgres");
  if (started.url === null) return { lacking: started.reason ?? "No PostgreSQL server." };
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
        : `CREATE DATABASE ${quote(database)} TEMPLATE template0 LC_COLLATE 'C'`,
    );
  } catch (error) {
    await admin.end();
    throw error;
  }
  const url = new URL(started.url);
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  for (const statement of SESSION) await client.query(statement);
  const query = async (text: string, values: readonly unknown[]) =>
    (
      await client.query<unknown[]>({
        text,
        values: [...values],
        rowMode: "array",
        types: PG_TYPES,
      })
    ).rows;
  return {
    id: "postgres",
    name: "postgres (server)",
    dialect: postgres,
    descriptor: POSTGRES,
    inProcess: false,
    async names(text, params = []) {
      return (await client.query({ text, values: [...params], rowMode: "array" })).fields.map(
        (field) => field.name,
      );
    },
    create: (table, columns, rows) => createWith(query, qualified("public", table), columns, rows),
    raw: (text, params) => query(text, params),
    async close() {
      await client.end();
      await admin.query(`DROP DATABASE IF EXISTS ${quote(database)} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** PostgreSQL's SQL for times, which Redshift's shares. */
export const POSTGRES_TIMES: TimeSql = {
  instant: (s) => `TIMESTAMPTZ '1970-01-01 00:00:00+00' + ${s} * INTERVAL '1 second'`,
  local: (s) => `TIMESTAMP '1970-01-01 00:00:00' + ${s} * INTERVAL '1 second'`,
  date: (d) => `DATE '1970-01-01' + CAST(${d} AS integer)`,
  read: (c) => c,
  add: (c, days, hours) => `${c} + INTERVAL '${days} days ${hours} hours'`,
};

/** PostgreSQL's plan, which PGlite's and Redshift's stand-in's are. */
export const postgresPlan = async (engine: Engine, request: PlanRequest): Promise<PlanShape> =>
  postgresShape(await explain(engine, request, "EXPLAIN (VERBOSE, FORMAT JSON)"));

/** Why a time moved in a zone costs PostgreSQL what it does. */
const POSTGRES_ZONES =
  "its zones' conversions are its own, each costing several plain moves, and R2 takes two to show the stored reading as its instant does and two to show the moved one";

/** Types of stored columns as the server catalogs them. */
export const catalogTypes: EngineDescriptor["keys"]["catalog"] = (engine, table) =>
  engine.raw(
    "SELECT a.attname, format_type(a.atttypid, a.atttypmod) FROM pg_attribute a JOIN pg_class c ON a.attrelid=c.oid JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname=$1 AND c.relname=$2 AND a.attnum>0",
    [engine.descriptor.schema, table],
  );

export const POSTGRES: EngineDescriptor = {
  id: "postgres",
  dialect: postgres,
  languages: [postgres],
  schema: "public",
  instances: [
    {
      name: "postgres (server)",
      absent() {
        const { url, reason } = inject("postgres");
        return url === null ? (reason ?? "No PostgreSQL server.") : undefined;
      },
      open: openServer,
    },
    { name: "postgres", open: openPglite },
  ],
  keys: {
    blankCalendar: ["300000-01-01", "290000-01-01 00:00:00", "290000-01-01 00:00:00+00"],
    blankEpoch: [8_700_000_000_000, 8_700_000_000_000_000],
    blankEnds: infinities([
      ["date", "date"],
      ["timestamp", "local"],
      ["timestamptz", "instant"],
    ]),
    changedGroups: ["text"],
    catalog: catalogTypes,
    spellings: [
      ["integer", "integer", "int2", "int4", "int8"],
      ["integer", null, "oid"],
      ["float", "double", "float8"],
      ["float", null, "float4"],
      ["decimal", "integer", "numeric", "decimal", "numeric(20,2)", "numeric(8,-2)"],
      ["string", "text", "character varying", "varchar", "character varying(20)", "varchar(20)"],
      ["string", null, "bpchar", "char", "name", "cidr", "macaddr", "citext"],
      ["time", "time", "time without time zone"],
      ["time", null, "timetz", "time with time zone"],
      ["datetime", "timestamp", "timestamp without time zone"],
      ["datetime", "timestamptz", "timestamp with time zone"],
      ["boolean", "flag", "bool"],
      ["json", null, "jsonb"],
      ["unknown", null, "money", "bit", "varbit"],
    ],
    probes: [
      ["date", "date", (n) => `DATE '2000-01-01' + CAST(${n} AS INTEGER)`],
      ["time", "time", (n) => `TIME '00:00:00' + ${n} * INTERVAL '1 second'`],
      ["datetime", "timestamp", (n) => `TIMESTAMP '2000-01-01' + ${n} * INTERVAL '1 second'`],
      [
        "datetime",
        "timestamptz",
        (n) => `TIMESTAMPTZ '2000-01-01 00:00:00+00' + ${n} * INTERVAL '1 second'`,
      ],
      ["string", "uuid", (n) => `CAST(MD5(CAST(${n} AS VARCHAR)) AS UUID)`],
      ["binary", "bytea", (n) => `int4send(${n})`],
    ],
    index: {
      explain: "EXPLAIN",
      analyze: "ANALYZE",
      read: /Index (Only )?Scan using ix_key/,
      merge: true,
    },
    doubles: true,
    numbers: "exact",
    text: (a, b) => `${a} COLLATE "pg_catalog"."default" = ${b}`,
    decimalToInteger: (a, b) =>
      `CASE WHEN ${a} BETWEEN -9223372036854775808 AND 9223372036854775807 AND TRUNC(${a}) = ${a} THEN CAST(${a} AS BIGINT) END = ${b}`,
    other: { time: "time", binary: "bytea", unknown: "interval", json: "json" },
  },
  types: {
    integer: "integer",
    bigint: "bigint",
    double: "double precision",
    text: "text",
    shortText: "text",
    tag: "text",
    boolean: "boolean",
    date: "date",
    wideDate: "date",
    instant: "timestamptz",
    commonInstant: "timestamptz",
    local: "timestamp",
    wideInstant: "timestamptz",
  },
  asDouble: (v) => `CAST(${v} AS double precision)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS text)`,
  decimals: { type: (p, s) => `numeric(${p},${s})`, most: 65, places: 38 },
  numberTypes: [
    int("smallint", 16, true),
    int("integer", 32, true),
    int("bigint", 64, true),
    decimal("numeric(4,1)", 4, 1),
    decimal("numeric(38,10)", 38, 10),
    float("real", FLOAT32),
    float("double precision", FLOAT64),
  ],
  nonFinite: {
    infinity: "CAST('Infinity' AS double precision)",
    negativeInfinity: "CAST('-Infinity' AS double precision)",
    nan: "CAST('NaN' AS double precision)",
  },
  sequence: (from, to) => ({ from: `generate_series(${from}, ${to}) AS seq(n)`, n: "n" }),
  textTypes: [
    {
      name: "mood",
      type: "mood",
      before: "CREATE TYPE mood AS ENUM ('z', 'a', 'm')",
      values: MOODS,
      foreign: ["q"],
      stored: false,
    },
    { name: "uid", type: "uuid", values: UUIDS, foreign: ["nope", LOUD_UUID], stored: true },
    { name: "ip", type: "inet", values: IPV4, foreign: ["nope", "10.0.0.2/32"], stored: false },
    {
      name: "code",
      type: "character(4)",
      values: ["ab", "abc", "b", null],
      foreign: ["ab ", "abcde"],
      stored: true,
    },
    {
      name: "doc",
      type: "xml",
      values: ["<b/>", "<a/>", "<c/>", null],
      foreign: ["<d/>"],
      stored: false,
    },
  ],
  flagTypes: { lacking: "PostgreSQL keeps true and false in boolean, which holds nothing else" },
  fineInstant: { type: "timestamptz", storage: "instant", value: (iso) => iso },
  fineLocal: { type: "timestamp", storage: "local", value: (iso) => iso },
  times: POSTGRES_TIMES,
  rangeIndex: (table, name, column) => `CREATE INDEX ${quote(name)} ON ${table} (${quote(column)})`,
  orderedTable: (table, columns) =>
    `CREATE TABLE ${table} (${columns.map(([name, type], index) => `${quote(name)} ${type}${index === 0 ? " PRIMARY KEY" : ""}`).join(", ")})`,
  statistics: (table) => `ANALYZE ${table}`,
  plan: postgresPlan,
  differences: {
    varianceSquares:
      "PostgreSQL adds up the values' squares, which fails past a double's range: the dialect leaves out such a group",
    costs: {
      "first rows by a double kept in order": {
        aim: { postgres: 2, "postgres (server)": 1.7 },
        why: "the first 100 rows of each branch sorted again take a few hundredths of a millisecond on PGlite, against the first 100 of the key",
      },
      "count by day": {
        states: 2,
        why: "a date may be infinite, or lie past the last day a result shows, and reads as blank: the days are grouped as stored, then each group read once and those counted with the missing ones",
      },
      "first groups by a double kept in order": {
        perRow: 1,
        aim: { postgres: 2.3, "postgres (server)": 2.1 },
        why: "a double's groups are its values read as finite, for each row of the first groups and each missing one; those rows grouped and sorted again take a few hundredths of a millisecond on PGlite, against the first 100 entries of the key",
      },
      "a wall-clock time moved a day": {
        aim: { postgres: 12, "postgres (server)": 8 },
        why: POSTGRES_ZONES,
      },
      "a wall-clock time moved 5 times": {
        aim: { postgres: 70, "postgres (server)": 110 },
        text: 35,
        why: POSTGRES_ZONES,
      },
    },
    lacks: {
      "approx-distinct":
        "PostgreSQL has no approximate count of distinct values without an extension",
    },
  },
};

/** PostgreSQL's plan (and PGlite's): nodes with their outputs, the aggregate's input below it. */
function postgresShape(rows: unknown[][]): PlanShape {
  interface Node {
    "Node Type": string;
    "Relation Name"?: string;
    Output?: string[];
    Plans?: Node[];
    [key: string]: unknown;
  }
  // A double compared with an infinity, or a number less itself compared with nothing (`finite`).
  const guard = /'-?Infinity'::double precision|\((\S.*?) - \1\) = /;
  const shape = { scans: 0, states: 0, perRow: [] as string[], narrowed: [] as string[] };
  const walk = (node: Node, below: boolean) => {
    if (node["Relation Name"] !== undefined) shape.scans++;
    shape.narrowed.push(...texts(node["Index Cond"]).flatMap(compared));
    const aggregate = node["Node Type"] === "Aggregate";
    const children = node.Plans;
    // An index's conditions choose the rows it reads: no check made of each row.
    const own = Object.entries(node)
      .filter(([key]) => key !== "Plans" && key !== "Index Cond" && key !== "Recheck Cond")
      .map(([, value]) => value);
    if (below) shape.perRow.push(...texts(own).filter((text) => guard.test(text)));
    if (aggregate) {
      const calls = new Set(texts(node.Output).flatMap((text) => callsIn(text, AGGREGATES)));
      // A parallel plan keeps each state in each worker (`Partial`) and
      // combines them once (`Finalize`): the states are the final step's.
      if (node["Partial Mode"] !== "Partial") shape.states += calls.size;
      shape.perRow.push(...[...calls].filter((call) => guard.test(call)));
    }
    for (const child of children ?? []) walk(child, below || aggregate);
  };
  const plan = rows[0]?.[0];
  const documents = (typeof plan === "string" ? JSON.parse(plan) : plan) as { Plan: Node }[];
  for (const document of documents) walk(document.Plan, false);
  return shape;
}
