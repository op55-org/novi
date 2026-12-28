import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { TestAccount } from "../../../../scripts/bigquery-test-account.ts";
import { bigquery, type SqlParam } from "../../src/index.ts";
import { YEARS_1_TO_9999 } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT64,
  float,
  int,
  type Lacking,
} from "./descriptor.ts";

/** The dataset of this run's tables: a name no other run has, on this machine or another. */
const DATASET = `novi_test_${randomUUID().replaceAll("-", "")}`;

const quote = bigquery.quoteIdentifier;
const qualified = (table: string): string => `${quote(DATASET)}.${quote(table)}`;

/**
 * The type a value of a column's type is cast to: a cast takes no length,
 * digits, or collation, which belong to the column (data types,
 * "Parameterized data types").
 */
const castType = (type: string): string =>
  type.replace(/ COLLATE .*$/, "").replace(/\([^()]*\)/g, "");

/**
 * Makes `table` with every row in one statement: the rows are one JSON
 * value, each cell read back as text and cast to its column's type.
 */
async function createWith(
  account: TestAccount,
  table: string,
  columns: readonly [string, string][],
  rows: readonly SqlParam[][],
): Promise<void> {
  const cells = rows.map((row) =>
    row.map((value, index) => {
      if (value === null) return null;
      // A test gives true and false as 1 and 0 where an engine keeps them so.
      if (columns[index]?.[1] === "BOOL") return String(value === true || Number(value) === 1);
      return String(value);
    }),
  );
  const list = columns.map(([name, type]) => `${quote(name)} ${type}`).join(", ");
  const values = columns.map(
    ([, type], index) => `CAST(JSON_VALUE(r, '$[${index}]') AS ${castType(type)})`,
  );
  await account.run(
    `CREATE OR REPLACE TABLE ${qualified(table)} (${list}) AS SELECT ${values.join(", ")} FROM UNNEST(JSON_QUERY_ARRAY(@p1)) AS r`,
    [JSON.stringify(cells)],
    ["text"],
  );
}

/** BigQuery, in a dataset of this run's own that is dropped when it closes. */
async function open(): Promise<Engine | Lacking> {
  const path = process.env.NOVI_TEST_BIGQUERY_KEY;
  if (path === undefined || path === "") {
    return {
      lacking:
        "No BigQuery account: set NOVI_TEST_BIGQUERY_KEY to the path of a service account's key that may create datasets.",
    };
  }
  // The drivers' own client, so a value is sent and read here as people's questions send and read it.
  const { openAccount } = await import("../../../../scripts/bigquery-test-account.ts");
  const account = openAccount({
    key: await readFile(path, "utf8"),
    location: process.env.NOVI_TEST_BIGQUERY_LOCATION || "US",
  });
  await account
    .inDataset(DATASET, async () => undefined)
    .catch(async (error: unknown) => {
      await account.close();
      throw error;
    });
  return {
    id: "bigquery",
    name: "bigquery",
    dialect: bigquery,
    descriptor: BIGQUERY,
    inProcess: false,
    create: (table, columns, rows) => createWith(account, table, columns, rows),
    names: async (text, params = []) => (await account.run(text, params)).names,
    raw: async (text, params, kinds) => (await account.run(text, params, kinds)).rows,
    close: () => account.close(),
  };
}

/** Why BigQuery's tables take no index and keep no order the tests can ask for. */
const NO_ORDER =
  "BigQuery takes no index and enforces no key; clustering keeps blocks near each other, in no order a statement reads them in";

/** Why it computes no spread of doubles. */
const UNSTABLE =
  "BigQuery calls its variance and standard deviation of doubles potentially unstable, and no exact type of its holds every double";

/** Why it counts no distinct values of JSON, lists, and records. */
const UNGROUPED = "BigQuery counts no distinct values of JSON, lists, or records";

/** The type of a decimal of `precision` digits with `scale` places: a `NUMERIC` has room for 29 and 9. */
const decimalType = (precision: number, scale: number): string => {
  // A type has at least one digit before the point.
  const digits = Math.max(precision, scale + 1);
  const name = digits - scale <= 29 && scale <= 9 ? "NUMERIC" : "BIGNUMERIC";
  return `${name}(${digits}, ${scale})`;
};

const WIDE = "BIGNUMERIC(76, 38)";

export const BIGQUERY: EngineDescriptor = {
  id: "bigquery",
  dialect: bigquery,
  languages: [bigquery],
  schema: DATASET,
  instances: [{ name: "bigquery", open }],
  keys: {
    blankCalendar:
      "A DATE, a DATETIME, and a TIMESTAMP end with the year 9999, which a result shows.",
    // Past that year: no TIMESTAMP is made of such a count.
    blankEpoch: [300_000_000_000, 300_000_000_000_000],
    catalog: (engine, table) =>
      engine.raw(
        `SELECT column_name, data_type FROM ${quote(DATASET)}.INFORMATION_SCHEMA.COLUMNS WHERE table_name = @p1`,
        [table],
        ["text"],
      ),
    spellings: [
      ["decimal", "integer", "NUMERIC", "NUMERIC(10, 2)", "BIGNUMERIC", "NUMERIC(20)"],
      ["string", "text", "STRING", "STRING(20)"],
      ["string", null, "GEOGRAPHY", "INTERVAL", "RANGE<DATE>"],
      ["binary", "binary", "BYTES(16)"],
      ["json", null, "STRUCT<a INT64>", "ARRAY<STRING>"],
    ],
    // A whole number and a decimal of either type compare exactly.
    numbers: "exact",
    text: (left, right) => `${left} = ${right}`,
    other: { time: "TIME", binary: "BYTES", json: "JSON" },
  },
  types: {
    integer: "INT64",
    bigint: "INT64",
    double: "FLOAT64",
    text: "STRING",
    shortText: "STRING",
    tag: "STRING",
    boolean: "BOOL",
    date: "DATE",
    wideDate: "DATE",
    instant: "TIMESTAMP",
    commonInstant: "TIMESTAMP",
    local: "DATETIME",
    wideInstant: "TIMESTAMP",
  },
  asDouble: (v) => `CAST(${v} AS FLOAT64)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS STRING)`,
  decimals: { type: decimalType, most: 38, places: 37 },
  numberTypes: [
    int("INT64", 64, true),
    decimal("NUMERIC(38, 9)", 38, 9),
    decimal("NUMERIC(10, 2)", 10, 2),
    { ...decimal(WIDE, 76, 38), wide: true },
    float("FLOAT64", FLOAT64),
  ],
  nonFinite: {
    infinity: "CAST('inf' AS FLOAT64)",
    negativeInfinity: "CAST('-inf' AS FLOAT64)",
    nan: "CAST('nan' AS FLOAT64)",
  },
  sequence: (from, to) => ({ from: `UNNEST(GENERATE_ARRAY(${from}, ${to})) AS n`, n: "n" }),
  textTypes: [
    {
      // Compares without case as stored; as text it does not.
      name: "loose",
      type: "STRING COLLATE 'und:ci'",
      values: ["b", "B", "a", null],
      foreign: ["A", "c"],
      stored: false,
    },
  ],
  flagTypes: { lacking: "BigQuery keeps true and false in BOOL, which holds nothing else" },
  fineInstant: { type: "TIMESTAMP", storage: "instant", value: (iso) => iso },
  countedTimes: YEARS_1_TO_9999,
  fineLocal: { type: "DATETIME", storage: "local", value: (iso) => iso.replace("Z", "") },
  times: {
    instant: (s) => `TIMESTAMP_SECONDS(${s})`,
    local: (s) => `DATETIME(TIMESTAMP_SECONDS(${s}), 'UTC')`,
    date: (d) => `DATE_ADD(DATE '1970-01-01', INTERVAL ${d} DAY)`,
    read: (c) => c,
    add: (c, days, hours) => `${c} + INTERVAL ${days * 24 + hours} HOUR`,
  },
  rangeIndex: { lacking: NO_ORDER },
  orderedTable: { lacking: NO_ORDER },
  plan: {
    lacking:
      "BigQuery gives the plan of a statement only once it has run it, as a job's statistics",
  },
  differences: {
    duplicateNames: "renamed",
    withholds: {
      variance: { types: ["float"], why: UNSTABLE },
      stddev: { types: ["float"], why: UNSTABLE },
      "count-distinct": { types: ["json"], why: UNGROUPED },
      "approx-distinct": { types: ["json"], why: UNGROUPED },
    },
    plainNames:
      "BigQuery's names hold letters, digits, spaces, dashes, and a few signs: no quotes, dots, or semicolons",
    refusedNumbers: {
      by: { "x * x": [WIDE] },
      why: "a product of two numbers of 38 places has 76, more than a BIGNUMERIC holds",
    },
  },
};
