import { inject } from "vitest";
import { influxdb, influxql, type SqlParam } from "../../src/index.ts";
import { YEARS_1_TO_9999 } from "./common.ts";
import {
  type Engine,
  type EngineDescriptor,
  FLOAT64,
  float,
  int,
  type Lacking,
} from "./descriptor.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** The InfluxDB server of the run (`scripts/influxdb-test-server.mjs`) and its admin token, or why there is none. */
    influxdb: { url: string | null; token: string | null; reason: string | null };
    /**
     * A second InfluxDB server, which reads at most two of a table's files in
     * one query (`scripts/influxdb-files-test-server.mjs`), or why there is none.
     */
    influxdbFiles: { url: string | null; token: string | null; reason: string | null };
  }
}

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
): Promise<Engine | Lacking> {
  const started = server ?? inject("influxdb");
  if (started.url === null || started.token === null) {
    return { lacking: ("reason" in started ? started.reason : null) ?? "No InfluxDB server." };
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
  return {
    id: "influxdb",
    name: "influxdb",
    descriptor: INFLUXDB,
    inProcess: false,
    dialect: {
      ...influxdb,
      quoteIdentifier: (name) =>
        influxdb.quoteIdentifier(tables.has(name) ? `${prefix}${name}` : name),
    },
    create,
    append,
    native: (language, text, params) =>
      post(`/api/v3/query_${language}`, {
        db: database,
        q: text,
        params: Object.fromEntries(params.map((value, index) => [String(index + 1), value])),
        format: "jsonl",
      }),
    async names(text, params = []) {
      return (await query(`DESCRIBE ${text}`, params)).map((row) => String(row.column_name));
    },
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

/** Why InfluxDB's tables hold no decimals. */
const NO_DECIMALS = "InfluxDB's tables hold whole numbers and doubles, no decimals";

/** Why InfluxDB's dialect offers no variance or standard deviation. */
const INFLUX_SPREAD =
  "DataFusion's VAR_SAMP loses digits far from zero (1e14 + 1, + 2, and + 4 give 2.3398 where 2.3333 is right)";

/** Why a time moved in a zone costs InfluxDB what it does. */
const INFLUX_ZONES =
  "it converts from UTC alone, checking the offsets either side of each reading, computes each copy of a repeated part, and checks on each copy of a reading that it is before 2100, where its zone data ends";

export const INFLUXDB: EngineDescriptor = {
  id: "influxdb",
  dialect: influxdb,
  languages: [influxdb, influxql],
  // A database of this test process's own; InfluxDB's tables are offered without a schema.
  schema: null,
  instances: [{ name: "influxdb", open: () => openInfluxdb() }],
  // Its tables hold one timestamp, `time`: other times are text, as SQLite keeps them.
  keys: {
    blankCalendar:
      "Every native nanosecond timestamp fits. Invalid text cast to a date fails the statement.",
    blankEpoch: [300_000_000_000, 300_000_000_000_000],
    catalog: (engine, table) =>
      engine.raw(
        "SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2",
        ["iox", engine.dialect.quoteIdentifier(table).slice(1, -1)],
      ),
    spellings: [
      ["datetime", "Timestamp(ns, UTC)", "Timestamp(ns, UTC)"],
      ["datetime", null, "Timestamp(us)"],
      ["string", null, "LargeUtf8"],
    ],
    changedGroups: ["Timestamp(ns)"],
    requiredTime: "time",
    numbers: "signed",
    text: (a, b) => `${a} = ${b}`,
  },
  types: {
    integer: "Int64",
    bigint: "Int64",
    double: "Float64",
    text: "Utf8",
    shortText: "Utf8",
    tag: INFLUX_TAG,
    boolean: "Boolean",
    date: "Utf8",
    wideDate: "Utf8",
    instant: "Utf8",
    commonInstant: "Utf8",
    local: "Utf8",
    wideInstant: "Utf8",
  },
  asDouble: (v) => `CAST(${v} AS DOUBLE)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS VARCHAR)`,
  decimals: { lacking: NO_DECIMALS },
  numberTypes: [int("Int64", 64, true), int("UInt64", 64, false), float("Float64", FLOAT64)],
  nonFinite: {
    lacking:
      "InfluxDB's tables are written in line protocol, which writes no double that is not finite",
  },
  sequence: { lacking: "InfluxDB's SQL only reads: its tables are given rows (`append`)" },
  textTypes: {
    lacking:
      "InfluxDB's columns offered as text are strings and tags, a dictionary of strings: both text",
  },
  flagTypes: {
    lacking: "InfluxDB keeps true and false in a boolean field, which holds nothing else",
  },
  // Its tables hold times only in `time`: days, instants, and readings are text.
  // Only a table's `time` holds instants; its nanoseconds, as `create` takes them.
  fineInstant: {
    type: "Timestamp(ns)",
    storage: "instant",
    value: (iso) =>
      (BigInt(Date.parse(iso)) * 1_000_000n + BigInt(iso.slice(23, 26)) * 1000n).toString(),
  },
  countedTimes: YEARS_1_TO_9999,
  fineLocal: {
    lacking: "InfluxDB's one column of times, `time`, holds instants; wall-clock readings are text",
  },
  times: {
    instant: (s) => `to_char(to_timestamp_seconds(${s}), '%Y-%m-%dT%H:%M:%S%.3fZ')`,
    local: (s) => `to_char(to_timestamp_seconds(${s}), '%Y-%m-%d %H:%M:%S')`,
    date: (d) => `to_char(to_timestamp_seconds(${d} * 86400), '%Y-%m-%d')`,
    read: (c) => `CAST(${c} AS TIMESTAMP)`,
    add: (c, days, hours) => `CAST(${c} AS TIMESTAMP) + INTERVAL '${days} days ${hours} hours'`,
  },
  rangeIndex: { lacking: "InfluxDB keeps a table sorted by its time, and takes no index" },
  orderedTable: { lacking: "InfluxDB keeps a table in the order of its time alone" },
  plan: {
    lacking:
      'The test engine types a statement\'s columns by DESCRIBE, which DataFusion refuses around an EXPLAIN ("Explain must be root of the plan"); and InfluxDB reads a table as a union of batches in memory and files, as much of each as it has written',
  },
  differences: {
    duplicateNames: "refused",
    costs: {
      "a wall-clock time moved a day": { aim: 4, text: 65, why: INFLUX_ZONES },
      "a wall-clock time moved 5 times": { aim: 9, text: 180, why: INFLUX_ZONES },
    },
    zoneRange: {
      range: [Number.NEGATIVE_INFINITY, Date.parse("2099-12-31T23:59:59.999Z")],
      why: "InfluxDB's zone data holds rules through 2099",
    },
    quantileStep: {
      rule: "mean",
      why: "DataFusion's median of two values is (a + b) / 2, and its percentile between two different values from a quarter of the largest double on leaves the range",
    },
    widerWhole: "InfluxDB's dialect sums 64-bit whole numbers as DECIMAL(38, 0)",
    lacks: {
      variance: INFLUX_SPREAD,
      stddev: INFLUX_SPREAD,
    },
  },
};
