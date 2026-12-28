import { inject } from "vitest";
import { clickhouse, type ParamKind, type SqlParam } from "../../src/index.ts";
import { AGGREGATES, callsIn, explain, type PlanShape } from "../plans.ts";
import {
  IPV4,
  LOUD_UUID,
  MOODS,
  OWN_SCHEMA,
  qualified,
  quote,
  UUIDS,
  YEARS_1_TO_9999,
} from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT32,
  FLOAT64,
  float,
  int,
  type Lacking,
} from "./descriptor.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** The ClickHouse server of the run (`scripts/clickhouse-test-server.mjs`), or why there is none. */
    clickhouse: { url: string | null; reason: string | null };
  }
}

/** A value as ClickHouse reads a query parameter: its text, with backslash escapes. */
function parameter(value: SqlParam): string {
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
const OUTPUT = {
  output_format_json_quote_64bit_integers: 1,
  output_format_json_quote_decimals: 1,
  output_format_json_quote_denormals: 1,
  date_time_output_format: "iso",
  date_time_input_format: "best_effort",
};

/**
 * ClickHouse, on the server started for the run
 * (`scripts/clickhouse-test-server.mjs`), in a database of this process's
 * own. Statements run over HTTP with the dialect's settings and their
 * values as typed parameters, as the driver runs them.
 */
async function open(): Promise<Engine | Lacking> {
  const server = inject("clickhouse");
  if (server.url === null) return { lacking: server.reason ?? "No ClickHouse server." };
  const url = server.url;
  const settings = { ...clickhouse.session?.settings, ...OUTPUT };
  const post = async (
    text: string,
    params: readonly SqlParam[],
    format: boolean | string = true,
    kinds: readonly ParamKind[] = [],
  ) => {
    const body = new FormData();
    body.set("query", text);
    // A list is sent as the dialect wrote it, as the driver sends one.
    params.forEach((value, index) => {
      const list = kinds[index] === "list" && typeof value === "string";
      body.set(`param_p${index + 1}`, list ? value : parameter(value));
    });
    const query = new URLSearchParams(
      Object.entries({
        ...settings,
        ...(format
          ? { default_format: typeof format === "string" ? format : "JSONCompactEachRow" }
          : {}),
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
  await post(`DROP DATABASE IF EXISTS ${quote(OWN_SCHEMA)}`, [], false);
  await post(`CREATE DATABASE ${quote(OWN_SCHEMA)}`, [], false);
  return {
    id: "clickhouse",
    name: "clickhouse",
    dialect: clickhouse,
    descriptor: CLICKHOUSE,
    inProcess: false,
    async create(table, columns, rows) {
      const name = qualified(OWN_SCHEMA, table);
      const nullable = (type: string) =>
        type.startsWith("Nullable(") ? type : `Nullable(${type})`;
      // Every column may be missing but an `id`, which orders nothing here.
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
      // A fraction that is not zero is kept, for a `DateTime64`.
      const instant = /^(\d{4}-\d\d-\d\d)T([0-9:]{8})(?:\.0+|(\.\d+))?Z$/;
      // One statement, so the table is one part, as a loaded table is.
      if (rows.length === 0) return;
      // Past the thousand values ClickHouse takes as parameters, the rows go in the body.
      if (rows.length * typed.length > 900) {
        const body = rows.map((row) => JSON.stringify(row)).join("\n");
        const query = new URLSearchParams({
          ...Object.fromEntries(
            Object.entries(settings).map(([key, value]) => [key, String(value)]),
          ),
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
    },
    async names(text, params = []) {
      const output = await post(text, params, "JSONCompactEachRowWithNames");
      return JSON.parse(output.split("\n")[0] ?? "[]") as string[];
    },
    async raw(text, params, kinds) {
      const output = await post(text, params, true, kinds);
      return output
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as unknown[]);
    },
    async close() {
      await post(`DROP DATABASE IF EXISTS ${quote(OWN_SCHEMA)}`, [], false);
    },
  };
}

/** Why a time moved in a zone costs ClickHouse what it does. */
const CLICKHOUSE_ZONES =
  "its zones' conversions are its own functions, nearly as cheap as a plain move; by the clock, on a statement of a few milliseconds, 6 to 12 times on a loaded machine";

export const CLICKHOUSE: EngineDescriptor = {
  id: "clickhouse",
  dialect: clickhouse,
  languages: [clickhouse],
  schema: OWN_SCHEMA,
  instances: [{ name: "clickhouse", open }],
  keys: {
    blankCalendar: "Date and DateTime64(3) have a narrower range than the result calendar.",
    blankEpoch: [8_700_000_000_000, 8_700_000_000_000_000],
    catalog: (engine, table) =>
      engine.raw(`DESCRIBE TABLE ${quote(OWN_SCHEMA)}.${quote(table)}`, []),
    spellings: [
      ["string", "text", "LowCardinality(String)", "LowCardinality(Nullable(String))"],
      ["string", null, "JSON"],
      ["integer", null, "IPv4"],
    ],
    doubles: true,
    numbers: "signed",
    separate: ["UInt256", "Int256"],
    text: (a, b) => `${a} = ${b}`,
  },
  types: {
    integer: "Int32",
    bigint: "Int64",
    double: "Float64",
    text: "String",
    shortText: "String",
    tag: "String",
    boolean: "Bool",
    date: "Date",
    wideDate: "Date32",
    instant: "DateTime64(3, 'UTC')",
    // A zone-less column, which the server's own zone (not UTC) would read.
    commonInstant: "DateTime",
    // A wall-clock time is a reading on UTC (see the ClickHouse dialect).
    local: "DateTime64(3, 'UTC')",
    wideInstant: "DateTime64(3, 'UTC')",
  },
  asDouble: (v) => `toFloat64(${v})`,
  nullable: (type) => `Nullable(${type})`,
  asText: (c) => `toString(${c})`,
  decimals: { type: (p, s) => `Decimal(${p}, ${s})`, most: 76, places: 38 },
  numberTypes: [
    int("Int8", 8, true),
    int("Int16", 16, true),
    int("Int32", 32, true),
    int("Int64", 64, true),
    int("Int128", 128, true),
    int("Int256", 256, true),
    int("UInt8", 8, false),
    int("UInt16", 16, false),
    int("UInt32", 32, false),
    int("UInt64", 64, false),
    int("UInt128", 128, false),
    int("UInt256", 256, false),
    decimal("Decimal(4, 1)", 4, 1),
    decimal("Decimal(38, 10)", 38, 10),
    { ...decimal("Decimal(76, 10)", 76, 10), wide: true },
    float("Float32", FLOAT32),
    float("Float64", FLOAT64),
  ],
  nonFinite: { infinity: "inf", negativeInfinity: "-inf", nan: "nan" },
  sequence: (from, to) => ({ from: `numbers(${from}, ${to - from + 1})`, n: "number" }),
  textTypes: [
    {
      name: "mood",
      type: "Enum8('z' = 1, 'a' = 2, 'm' = 3)",
      values: MOODS,
      foreign: ["q"],
      stored: true,
    },
    { name: "uid", type: "UUID", values: UUIDS, foreign: ["nope", LOUD_UUID], stored: true },
    { name: "ip4", type: "IPv4", values: IPV4, foreign: ["nope", "010.0.0.2"], stored: true },
    {
      name: "ip6",
      type: "IPv6",
      values: ["2001:db8::1", "::1", "fe80::1", null],
      foreign: ["nope"],
      stored: false,
    },
    {
      name: "code",
      type: "FixedString(4)",
      values: ["ab", "abc", "b", null],
      foreign: ["abcde"],
      stored: true,
    },
  ].map((type) => ({
    ...type,
    // Its driver names a native question's column of a table that may hold missing values so.
    native: { type: `Nullable(${type.type})`, stored: type.stored },
  })),
  flagTypes: { lacking: "ClickHouse keeps true and false in Bool, which holds nothing else" },
  fineInstant: { type: "DateTime64(6, 'UTC')", storage: "instant", value: (iso) => iso },
  // A server of 26.8 or later; one before holds 1900 to 2299, and none runs here.
  countedTimes: YEARS_1_TO_9999,
  fineLocal: { type: "DateTime64(6, 'UTC')", storage: "local", value: (iso) => iso },
  times: {
    instant: (s) => `toDateTime(${s})`,
    local: (s) => `toDateTime64(${s}, 3, 'UTC')`,
    date: (d) => `addDays(toDate('1970-01-01'), ${d})`,
    read: (c) => c,
    add: (c, days, hours) => `addHours(addDays(${c}, ${days}), ${hours})`,
  },
  // Built as rows come: each granule skipped by its least and greatest value.
  rangeIndex: (table, name, column) =>
    `ALTER TABLE ${table} ADD INDEX ${quote(name)} ${quote(column)} TYPE minmax GRANULARITY 1`,
  orderedTable: (table, columns) =>
    `CREATE TABLE ${table} (${columns.map(([name, type]) => `${quote(name)} ${type}`).join(", ")}) ENGINE = MergeTree ORDER BY ${quote(columns[0]?.[0] ?? "")}`,
  plan: async (engine, request) =>
    clickhouseShape(
      await explain(engine, request, "EXPLAIN actions = 1"),
      await explain(engine, request, "EXPLAIN indexes = 1"),
    ),
  differences: {
    duplicateNames: "same",
    costs: {
      "weighted average": {
        states: 3,
        why: "ClickHouse sums 32-bit whole numbers in 64 bits, and counts the rows to know the sum fits",
      },
      "first rows by a double kept in order": {
        aim: 2.5,
        unnarrowed: "its sort key is read in order and stops at the limit, which is no range",
        why: "ClickHouse reads two branches, timed by the clock",
      },
      "first groups by a double kept in order": {
        perRow: 1,
        unnarrowed:
          "its sort key's values repeat: the first groups' bound would read the whole table",
        why: "a double's groups are its values read as finite, for each row: its sort key's groups are not narrowed",
      },
      "a wall-clock time moved a day": { aim: 3, why: CLICKHOUSE_ZONES },
      "a wall-clock time moved 5 times": { aim: 9, why: CLICKHOUSE_ZONES },
    },
    ownClock: {
      zones: ["America/St_Johns", "America/Goose_Bay", "America/Toronto"],
      why: "ClickHouse keeps one change of the clock a day and moves no day's readings back across midnight: these zones' changes a minute past midnight are its own",
    },
    quantileStep: {
      rule: "always",
      why: "ClickHouse steps from the value at a position even where it lands on it (a + 0 × (b - a))",
    },
    widerWhole: "ClickHouse sums 64-bit whole numbers in Int128",
    needsWidth:
      "ClickHouse's arithmetic on whole numbers wraps in a type too narrow: it must know how wide they are",
    keyless: "ClickHouse enforces no key: its driver reports a table's sort key alone",
  },
};

/** ClickHouse's own names of the aggregates Novi writes. */
const CLICKHOUSE_AGGREGATES = [
  "sumOrNull",
  "countOrNull",
  "avgOrNull",
  "minOrNull",
  "maxOrNull",
  "varSampStable",
  "stddevSampStable",
];

/**
 * ClickHouse's plan: steps printed from the last, each step's input after
 * it; and its indexes, each with the condition it reads (`(at in [1, 2])`)
 * and the granules it keeps of those it had (`Granules: 1/122`).
 */
function clickhouseShape(rows: unknown[][], indexes: unknown[][]): PlanShape {
  const lines = rows.map((row) => String(row[0]));
  const guard = /ifNotFinite|isFinite|isInfinite|isNaN/;
  // `LazilyReadFromMergeTree` reads the other columns of the rows a limit kept: no table read again.
  const scans = lines.filter((line) => /\bReadFrom(MergeTree|Storage|Memory)/.test(line)).length;
  const narrowed: string[] = [];
  let read: string[] = [];
  for (const line of indexes.map((row) => String(row[0]))) {
    const condition = /Condition: (.*)$/.exec(line);
    if (condition !== null) {
      read = [...(condition[1] as string).matchAll(/\((\w+) in [[(]/g)].map((m) => m[1] as string);
    }
    const granules = /Granules: (\d+)\/(\d+)/.exec(line);
    if (granules !== null && Number(granules[1]) < Number(granules[2])) narrowed.push(...read);
  }
  const at = lines.findIndex((line) => /\bAggregating\b/.test(line));
  if (at < 0) return { scans, states: 0, perRow: [], narrowed };
  const below = lines.slice(at + 1);
  const listed = below.find((line) => /Aggregates:/.test(line)) ?? "";
  const states = callsIn(listed, [...AGGREGATES, ...CLICKHOUSE_AGGREGATES]).length;
  const perRow = below.filter((line) => guard.test(line)).map((line) => line.trim());
  return { scans, states, perRow, narrowed };
}
