import { randomBytes } from "node:crypto";
import { type SqlParam, snowflake } from "../../src/index.ts";
import { qualified, quote, UUIDS } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT64,
  float,
  isLacking,
  type NumberType,
} from "./descriptor.ts";
import { DUCKDB } from "./duckdb.ts";
import { readCell, snowflakeAccount } from "./snowflake-account.ts";
import { onDuckdb, STAND_INS, typeOnDuckdb } from "./snowflake-stand-ins.ts";

/** What tables are made with: a statement, its values, and its rows as the driver hands them over. */
interface Session {
  query(text: string, params: readonly SqlParam[]): Promise<unknown[][]>;
  names(text: string, params?: readonly SqlParam[]): Promise<string[]>;
  /** A type as `CREATE TABLE` and a cast write it here. */
  type(name: string): string;
  close(): Promise<void>;
}

/** Why Snowflake's cases run on DuckDB, where no account is named. */
const STAND_IN =
  "Snowflake runs on DuckDB with stand-ins for its functions: its results check the dialect's logic, not Snowflake. Set NOVI_TEST_SNOWFLAKE_URL to run on an account.";

/** Snowflake on DuckDB: the stand-ins created, and each statement rewritten where DuckDB cannot parse it. */
async function standIn(): Promise<Session> {
  const [instance] = DUCKDB.instances;
  const engine = await instance?.open();
  if (engine === undefined || isLacking(engine)) throw new Error("DuckDB is embedded.");
  for (const macro of STAND_INS) await engine.raw(macro, []);
  return {
    query: (text, params) => engine.raw(onDuckdb(text), params),
    names: (text, params) => engine.names(onDuckdb(text), params),
    type: typeOnDuckdb,
    close: () => engine.close(),
  };
}

/** A real account, with every parameter of the dialect, as the driver runs it. */
function account(address: string): Session {
  const real = snowflakeAccount(address, snowflake.session.settings ?? {});
  return {
    async query(text, params) {
      const { types, rows } = await real.run(text, params);
      return rows.map((row) => row.map((cell, index) => readCell(cell, types[index]?.type ?? "")));
    },
    names: async (text, params = []) => (await real.run(text, params)).names,
    type: (name) => name,
    async close() {},
  };
}

/** A type as the catalog reports it: `INFORMATION_SCHEMA` does not say which columns have a collation. */
const reported = (type: string): string => type.replace(/ COLLATE '.*$/, "");

/** The types of each table's columns, as the driver reports them. */
const declared = new Map<string, [string, string][]>();

/**
 * A schema no one else has, on this machine or another that tests on the
 * same account. It is made, never replaced: one of its name that is already
 * there fails the run, and is not dropped.
 */
const OWN_SCHEMA = `novi_test_${process.pid}_${randomBytes(4).toString("hex")}`;

/**
 * Snowflake, in a schema of this process's own that is dropped when it
 * closes: an account when `NOVI_TEST_SNOWFLAKE_URL` names one
 * (`snowflake-account.ts`), DuckDB with stand-ins otherwise.
 */
async function open(): Promise<Engine> {
  const address = process.env.NOVI_TEST_SNOWFLAKE_URL ?? "";
  const session = address === "" ? await standIn() : account(address);
  const schema = quote(OWN_SCHEMA);
  await session.query(`CREATE SCHEMA ${schema}`, []);
  return {
    id: "snowflake",
    name: "snowflake",
    dialect: snowflake,
    descriptor: SNOWFLAKE,
    standIn: address === "" ? STAND_IN : undefined,
    renamesRepeated:
      address === "" ? "DuckDB, standing in, names the second x of a subquery x_1" : undefined,
    oneCase: address === "" ? "DuckDB, standing in, ignores the case of quoted names" : undefined,
    renamesRepeated:
      address === "" ? "DuckDB, standing in, names the second x of a subquery x_1" : undefined,
    inProcess: address === "",
    async create(table, columns, rows) {
      const name = qualified(OWN_SCHEMA, table);
      declared.set(
        table,
        columns.map(([column, type]) => [column, reported(type)]),
      );
      await session.query(
        `CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${session.type(t)}`).join(", ")})`,
        [],
      );
      const values = columns
        .map(([, type]) => `CAST(? AS ${session.type(reported(type))})`)
        .join(", ");
      for (const row of rows) {
        // A SELECT, since VALUES takes no function of a bound value.
        await session.query(`INSERT INTO ${name} SELECT ${values}`, row);
      }
    },
    names: session.names,
    raw: (text, params) => session.query(text, params),
    async close() {
      await session.query(`DROP SCHEMA ${schema} CASCADE`, []);
      await session.close();
    },
  };
}

/** Whole numbers of `digits` digits. */
const whole = (digits: number): NumberType => ({
  sql: `NUMBER(${digits},0)`,
  kind: "int",
  min: `-${"9".repeat(digits)}`,
  max: "9".repeat(digits),
  wide: digits > 18,
});

/** Why Snowflake's dialect offers no variance or standard deviation. */
const SNOWFLAKE_SPREAD =
  "Snowflake's VAR_SAMP and STDDEV_SAMP promise no numerically stable computation, and a stable one cannot be written in one aggregate";

const NO_KEYS =
  "Snowflake keeps no index of a standard table and enforces no key: it skips micro-partitions by the ranges they hold";

export const SNOWFLAKE: EngineDescriptor = {
  id: "snowflake",
  dialect: snowflake,
  languages: [snowflake],
  schema: OWN_SCHEMA,
  instances: [{ name: "snowflake", open }],
  keys: {
    blankCalendar:
      "Snowflake recommends years up to 9999 and does not say how far past them a column reaches: a bound at the end of a result's calendar is one it may refuse, so none is written",
    blankEpoch: [8_700_000_000_000, 8_700_000_000_000_000],
    catalog: async (_engine, table) => declared.get(table) ?? [],
    spellings: [
      ["integer", "integer", "NUMBER(10,0)", "NUMBER(38, 0)"],
      ["decimal", null, "DECFLOAT(38)"],
      ["string", "text", "VARCHAR(16777216)", "VARCHAR(20)"],
      ["string", null, "INTERVAL DAY TO SECOND"],
      ["datetime", "TIMESTAMP_NTZ(9)", "TIMESTAMP_NTZ(3)", "TIMESTAMP_NTZ"],
      ["datetime", "TIMESTAMP_LTZ(9)", "TIMESTAMP_TZ(9)", "TIMESTAMP_LTZ(3)"],
      ["json", null, "VARIANT", "OBJECT", "ARRAY"],
      ["binary", null, "BINARY(8388608)"],
      ["time", null, "TIME(9)"],
    ],
    numbers: "whole",
    text: (a, b) => `COLLATE(${a}, '') = COLLATE(${b}, '')`,
    folded: "VARCHAR COLLATE 'en-ci'",
  },
  types: {
    integer: "NUMBER(38,0)",
    bigint: "NUMBER(38,0)",
    double: "FLOAT",
    text: "VARCHAR",
    shortText: "VARCHAR",
    tag: "VARCHAR",
    boolean: "BOOLEAN",
    date: "DATE",
    wideDate: "DATE",
    instant: "TIMESTAMP_LTZ(9)",
    commonInstant: "TIMESTAMP_LTZ(9)",
    local: "TIMESTAMP_NTZ(9)",
    wideInstant: "TIMESTAMP_LTZ(9)",
  },
  asDouble: (v) => `CAST(${v} AS FLOAT)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS VARCHAR)`,
  decimals: { type: (p, s) => `NUMBER(${p},${s})`, most: 38, places: 37 },
  numberTypes: [
    whole(4),
    whole(38),
    decimal("NUMBER(4,1)", 4, 1),
    decimal("NUMBER(38,10)", 38, 10),
    float("FLOAT", FLOAT64),
  ],
  nonFinite: {
    infinity: "CAST('inf' AS FLOAT)",
    negativeInfinity: "CAST('-inf' AS FLOAT)",
    nan: "CAST('NaN' AS FLOAT)",
  },
  sequence: (from, to) => ({
    from: `(SELECT ${from} - 1 + ROW_NUMBER() OVER (ORDER BY SEQ8()) AS n FROM TABLE(GENERATOR(ROWCOUNT => ${to - from + 1}))) AS seq`,
    n: "n",
  }),
  textTypes: [{ name: "uid", type: "UUID", values: UUIDS, foreign: ["nope"], stored: false }],
  flagTypes: { lacking: "Snowflake keeps true and false in BOOLEAN, which holds nothing else" },
  fineInstant: { type: "TIMESTAMP_LTZ(9)", storage: "instant", value: (iso) => iso },
  fineLocal: { type: "TIMESTAMP_NTZ(9)", storage: "local", value: (iso) => iso },
  times: {
    instant: (s) => `TO_TIMESTAMP_LTZ(CAST(${s} AS NUMBER(38, 0)), 0)`,
    local: (s) => `TO_TIMESTAMP_NTZ(CAST(${s} AS NUMBER(38, 0)), 0)`,
    date: (d) => `DATEADD('day', ${d}, TO_DATE('1970-01-01', 'YYYY-MM-DD'))`,
    read: (c) => c,
    add: (c, days, hours) => `DATEADD('hour', ${hours}, DATEADD('day', ${days}, ${c}))`,
  },
  rangeIndex: { lacking: NO_KEYS },
  orderedTable: { lacking: NO_KEYS },
  plan: { lacking: "Snowflake's plan is read on an account; the stand-in's is DuckDB's own" },
  differences: {
    costs: {
      "first rows by a double kept in order": {
        aim: 1.6,
        why: "no order is kept: every row is sorted, by the double read as finite",
      },
      "a wall-clock time moved a day": {
        aim: 40,
        text: 50,
        why: "a reading's instant is found with conversions from UTC alone, 18 of them where DuckDB's own dialect writes 4, and each is ICU's on the stand-in",
      },
      "a wall-clock time moved 5 times": {
        refused: /too deeply for Snowflake/,
        why: "its planner may copy each move into each of its uses: the dialect refuses a statement past a size",
      },
    },
    roundsShown: {
      significant: 15,
      why: "Snowflake says a double may not round as expected, so the dialect rounds its 15 significant digits",
    },
    quantileStep: {
      rule: "weighted",
      why: "DuckDB, which stands in, steps between two values as a · (1 - f) + b · f; Snowflake does not document its step",
    },
    widerWhole: "Snowflake computes whole numbers in 38 digits",
    lacks: { variance: SNOWFLAKE_SPREAD, stddev: SNOWFLAKE_SPREAD },
  },
};
