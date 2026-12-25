import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { redshift, type SqlParam } from "../../src/index.ts";
import { OWN_SCHEMA, qualified, quote } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT32,
  FLOAT64,
  float,
  int,
} from "./descriptor.ts";
import {
  catalogTypes,
  createWith,
  PARSERS,
  PG_TYPES,
  POSTGRES_TIMES,
  postgresPlan,
} from "./postgres.ts";
import { onPostgres, POSTGRES_SETTINGS, STAND_INS } from "./redshift-stand-ins.ts";

/** Runs `text` with `values`, and gives the rows as arrays read by `PARSERS`. */
type Query = (text: string, values: readonly SqlParam[]) => Promise<unknown[][]>;

interface Session {
  query: Query;
  names(text: string, params?: readonly SqlParam[]): Promise<string[]>;
  close(): Promise<void>;
}

/** Why Redshift's cases run on PostgreSQL, where no cluster is named. */
const STAND_IN =
  "Redshift runs on PostgreSQL (PGlite) with stand-ins for its functions: its results check the dialect's logic, not Redshift's planner or limits. Set NOVI_TEST_REDSHIFT_URL to run on a cluster.";

/**
 * Redshift on PGlite: the stand-ins created, the dialect's settings that
 * PostgreSQL has set, and each statement rewritten where PostgreSQL cannot
 * parse Redshift's syntax.
 */
async function standIn(): Promise<Session> {
  const db = new PGlite();
  await db.exec(STAND_INS);
  for (const [name, value] of Object.entries(redshift.session?.settings ?? {})) {
    if (POSTGRES_SETTINGS.has(name)) await db.exec(`SET ${name} TO '${String(value)}'`);
  }
  return {
    async query(text, values) {
      const result = await db.query<unknown[]>(onPostgres(text), values as unknown[], {
        rowMode: "array",
        parsers: PARSERS,
      });
      return result.rows;
    },
    async names(text, params = []) {
      return (await db.query(onPostgres(text), [...params], { rowMode: "array" })).fields.map(
        (field) => field.name,
      );
    },
    close: () => db.close(),
  };
}

/** A real Redshift cluster or workgroup, with every setting of the dialect, as the driver runs it. */
async function cluster(url: string): Promise<Session> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  for (const [name, value] of Object.entries(redshift.session?.settings ?? {})) {
    await client.query(`SET ${name} TO '${String(value)}'`);
  }
  return {
    async query(text, values) {
      const result = await client.query<unknown[]>({
        text,
        values: [...values],
        rowMode: "array",
        types: PG_TYPES,
      });
      return result.rows;
    },
    async names(text, params = []) {
      return (await client.query({ text, values: [...params], rowMode: "array" })).fields.map(
        (field) => field.name,
      );
    },
    close: () => client.end(),
  };
}

/**
 * Redshift, in a schema of this process's own that is dropped when it
 * closes: a real cluster when `NOVI_TEST_REDSHIFT_URL` names one, PGlite
 * with stand-ins otherwise.
 */
async function open(): Promise<Engine> {
  const url = process.env.NOVI_TEST_REDSHIFT_URL;
  const session = url === undefined || url === "" ? await standIn() : await cluster(url);
  const schema = quote(OWN_SCHEMA);
  const clear = () => session.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`, []);
  await clear();
  await session.query(`CREATE SCHEMA ${schema}`, []);
  return {
    id: "redshift",
    name: "redshift",
    dialect: redshift,
    descriptor: REDSHIFT,
    standIn: url === undefined || url === "" ? STAND_IN : undefined,
    inProcess: url === undefined || url === "",
    create: (table, columns, rows) =>
      createWith(session.query, qualified(OWN_SCHEMA, table), columns, rows),
    names: session.names,
    raw: (text, params) => session.query(text, params),
    async close() {
      await clear();
      await session.close();
    },
  };
}

/** Why Redshift's dialect offers no variance or standard deviation. */
const REDSHIFT_SPREAD =
  "Redshift's VAR_SAMP and STDDEV_SAMP promise no numerically stable computation, and a stable one cannot be written in one aggregate";

export const REDSHIFT: EngineDescriptor = {
  id: "redshift",
  dialect: redshift,
  languages: [redshift],
  schema: OWN_SCHEMA,
  instances: [{ name: "redshift", open }],
  keys: {
    blankCalendar: ["290000-01-01", "290000-01-01 00:00:00", "290000-01-01 00:00:00+00"],
    blankEpoch: [8_700_000_000_000, 8_700_000_000_000_000],
    catalog: catalogTypes,
    spellings: [
      ["integer", "integer", "int2", "int4", "int8"],
      ["integer", null, "oid"],
      ["boolean", "flag", "bool"],
      ["float", null, "float4", "float8"],
      [
        "string",
        null,
        "character varying(1024)",
        "character varying(20)",
        "character varying",
        "varchar",
        "bpchar",
      ],
      ["decimal", null, "numeric", "decimal"],
      ["datetime", "timestamp", "timestamp without time zone"],
      ["datetime", "timestamptz", "timestamp with time zone"],
    ],
    refused: ["string"],
    numbers: "whole",
  },
  types: {
    integer: "integer",
    bigint: "bigint",
    double: "double precision",
    // Redshift's TEXT is VARCHAR(256), counted in bytes.
    text: "varchar(1024)",
    shortText: "varchar(20)",
    tag: "varchar(1024)",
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
  asText: (c) => `CAST(${c} AS VARCHAR(400))`,
  decimals: { type: (p, s) => `numeric(${p},${s})`, most: 38, places: 37 },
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
      name: "code",
      type: "character(4)",
      values: ["ab", "abc", "b", null],
      // Redshift ignores trailing spaces when it compares text, a VARCHAR's as a
      // CHAR's, so "ab " is no foreign text there: it finds "ab".
      foreign: ["abcde"],
      stored: true,
    },
  ],
  flagTypes: { lacking: "Redshift keeps true and false in BOOLEAN, which holds nothing else" },
  fineInstant: { type: "timestamptz", storage: "instant", value: (iso) => iso },
  fineLocal: { type: "timestamp", storage: "local", value: (iso) => iso },
  times: POSTGRES_TIMES,
  rangeIndex: {
    lacking:
      "Redshift keeps no index: a sort key orders a table's blocks, which the stand-in has not",
  },
  orderedTable: {
    lacking: "Redshift enforces no key and keeps no index of one: no order is kept",
  },
  statistics: (table) => `ANALYZE ${table}`,
  plan: postgresPlan,
  differences: {
    costs: {
      "count by day": {
        states: 2,
        why: "a date may lie past the last day a result shows, which reads as blank: the days are grouped as stored, then each group read once and those past it counted with the missing ones",
      },
      "first rows by a double kept in order": {
        aim: 2,
        why: "no order is kept: every row is sorted, by the double read as finite",
      },
      "first groups by a double kept in order": {
        perRow: 3,
        why: "a double's groups are its values read as finite, for each row: the stand-in's plan names the read in a sort and two outputs",
      },
      "a wall-clock time moved a day": {
        aim: 550,
        text: 50,
        untimed: "a run takes 45 s on the stand-in, whose planner copies each part",
        why: "its zones' conversions are written out, and the stand-in's planner copies each part into each of its uses",
      },
      "a wall-clock time moved 5 times": {
        refused: /too deeply for Amazon Redshift/,
        why: "its planner may copy each move into each of its uses: the dialect refuses a statement past a size",
      },
    },
    roundsShown: {
      significant: 15,
      why: "Redshift rounds a double as it shows one: its exact value cut to 15 significant figures first",
    },
    lacks: {
      variance: REDSHIFT_SPREAD,
      stddev: REDSHIFT_SPREAD,
    },
  },
};
