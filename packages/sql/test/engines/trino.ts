import { type ParamKind, type SqlParam, trino } from "../../src/index.ts";
import { LOUD_UUID, OWN_SCHEMA, qualified, quote, UUIDS } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT32,
  FLOAT64,
  float,
  int,
} from "./descriptor.ts";
import { openDuckdb } from "./duckdb.ts";
import { onDuckdb } from "./trino-stand-ins.ts";

/** Why Trino's cases run on DuckDB, where no server is named. */
const STAND_IN =
  "Trino runs on DuckDB with stand-ins for its functions: its results check the dialect's logic, not Trino's planner, types, or limits. Set NOVI_TEST_TRINO_URL to run on a server.";

/** Why a time moved in a zone costs Trino what it does. */
const TRINO_ZONES =
  "a reading's instant is found with conversions from UTC alone, with the zone's offsets a day before and a day after it, and each conversion is ICU's on the stand-in";

/** A Trino server for the tests, `http://user@host:port/catalog`; its catalog must take tables (`memory`). */
const SERVER = process.env.NOVI_TEST_TRINO_URL ?? "";

/** A page of a statement's answer. */
interface Page {
  nextUri?: string;
  columns?: { name: string; type: string }[];
  data?: unknown[][];
  error?: { message: string; errorName: string };
}

/**
 * A constant for `EXECUTE IMMEDIATE … USING`, as the driver writes one
 * (`packages/connectors/src/drivers/trino-family/constants.ts`).
 */
function constant(value: SqlParam, kind: ParamKind | undefined): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  if (kind !== "integer" && !/e/i.test(String(value))) return `${value}E0`;
  return String(value);
}

/** Runs a statement on a server and gives its columns and rows, numbers past a double's as they come. */
async function ask(
  server: URL,
  text: string,
): Promise<{ names: string[]; types: string[]; rows: unknown[][] }> {
  const headers = {
    "X-Trino-User": decodeURIComponent(server.username) || "novi",
    "X-Trino-Catalog": server.pathname.slice(1) || "memory",
    "X-Trino-Time-Zone": "UTC",
    "X-Trino-Client-Capabilities": "PARAMETRIC_DATETIME",
  };
  const answer = { names: [] as string[], types: [] as string[], rows: [] as unknown[][] };
  let next: { url: string; method: string; body?: string } = {
    url: `${server.origin}/v1/statement`,
    method: "POST",
    body: text,
  };
  for (;;) {
    const response = await fetch(next.url, {
      method: next.method,
      headers,
      ...(next.body === undefined ? {} : { body: next.body }),
    });
    if (!response.ok) throw new Error(await response.text());
    const page = (await response.json()) as Page;
    if (page.error !== undefined) {
      if (process.env.NOVI_TEST_SHOW_SQL) console.error(text);
      throw Object.assign(new Error(page.error.message), { errorName: page.error.errorName });
    }
    answer.names = page.columns?.map((column) => column.name) ?? answer.names;
    answer.types = page.columns?.map((column) => column.type) ?? answer.types;
    answer.rows.push(...(page.data ?? []));
    if (page.nextUri === undefined) return answer;
    next = { url: page.nextUri, method: "GET" };
  }
}

/** A value of the protocol as the driver hands it over. */
function received(value: unknown, type: string): unknown {
  if (typeof value !== "string") return value;
  if (type === "double" || type === "real") return Number(value);
  // An instant is sent on UTC; a reading has no zone.
  if (/^timestamp.* with time zone$/.test(type)) return value.replace(" UTC", "Z");
  return value;
}

/** A Trino server, in a schema of this process's own that is dropped when it closes. */
async function openServer(): Promise<Engine> {
  const server = new URL(SERVER);
  const schema = quote(OWN_SCHEMA);
  const made = new Set<string>();
  const run = (text: string, params: readonly SqlParam[] = [], kinds?: readonly ParamKind[]) =>
    ask(
      server,
      params.length === 0
        ? text
        : `EXECUTE IMMEDIATE ${constant(text, "text")} USING ${params
            .map((value, index) => constant(value, kinds?.[index]))
            .join(", ")}`,
    );
  await run(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  return {
    id: "trino",
    name: "trino",
    dialect: trino,
    descriptor: TRINO,
    inProcess: false,
    async create(table, columns, rows) {
      const name = qualified(OWN_SCHEMA, table);
      if (made.has(name)) await run(`DROP TABLE ${name}`);
      made.add(name);
      await run(`CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`);
      for (let start = 0; start < rows.length; start += 200) {
        const values = rows.slice(start, start + 200).map(
          (row) =>
            `(${row
              .map((value, index) => {
                const type = columns[index]?.[1] ?? "varchar";
                return `CAST(${constant(stored(value, type), undefined)} AS ${type})`;
              })
              .join(", ")})`,
        );
        await run(`INSERT INTO ${name} VALUES ${values.join(", ")}`);
      }
    },
    async names(text, params = []) {
      return (await run(text, params)).names;
    },
    async raw(text, params, kinds) {
      const { rows, types } = await run(text, params, kinds);
      return rows.map((row) => row.map((value, index) => received(value, types[index] ?? "")));
    },
    async close() {
      for (const name of made) await run(`DROP TABLE IF EXISTS ${name}`);
      await run(`DROP SCHEMA IF EXISTS ${schema}`);
    },
  };
}

/** A fixture's value as Trino casts it: times with a space, and `UTC` for `Z`. */
function stored(value: SqlParam, type: string): SqlParam {
  if (typeof value !== "string" || !/^timestamp/.test(type)) return value;
  return value.replace("T", " ").replace(/Z$/, type.endsWith("time zone") ? " UTC" : "");
}

/** What the stand-in was asked to make, which is what a server's catalog would say. */
const catalog = new Map<string, [string, string][]>();

async function open(): Promise<Engine> {
  if (SERVER !== "") return openServer();
  const engine = await openDuckdb({
    descriptor: TRINO,
    schema: OWN_SCHEMA,
    why: STAND_IN,
    start: [
      `CREATE SCHEMA ${quote(OWN_SCHEMA)}`,
      // Whole numbers divide into whole numbers, as in Trino.
      "SET integer_division = true",
    ],
    written: onDuckdb,
  });
  return {
    ...engine,
    renamesRepeated: "DuckDB, standing in, names the second x of a subquery x_1",
    create(table, columns, rows) {
      catalog.set(table, columns);
      return engine.create(table, columns, rows);
    },
  };
}

/** Why Trino has no exact quantile. */
const NO_QUANTILE =
  "Trino computes quantiles by approximation alone (approx_percentile), which gives another number than the other engines";

/** Why Trino's dialect offers no variance or standard deviation. */
const TRINO_SPREAD =
  "Trino's VAR_SAMP loses digits far from zero (1e14 + 1, + 2, and + 4 give 2.3398 where 2.3333 is right)";

export const TRINO: EngineDescriptor = {
  id: "trino",
  dialect: trino,
  languages: [trino],
  schema: OWN_SCHEMA,
  instances: [{ name: "trino", open }],
  keys: {
    catalog: async (engine, table) =>
      engine.standIn === undefined
        ? engine.raw(
            `SELECT column_name, data_type FROM information_schema.columns
             WHERE table_schema = CAST(? AS varchar) AND table_name = CAST(? AS varchar)
             ORDER BY ordinal_position`,
            [OWN_SCHEMA, table],
          )
        : (catalog.get(table) ?? []),
    spellings: [
      // As Hive's catalogs name them (Athena).
      ["integer", "integer", "int"],
      ["string", "text", "varchar", "string"],
      ["decimal", null, "decimal"],
      ["string", null, "char(4)", "ipaddress"],
      ["datetime", "timestamp", "timestamp"],
      ["datetime", "timestamptz", "timestamptz"],
      ["json", null, "json", "array(bigint)", "map(varchar, bigint)", "row(a bigint)"],
    ],
    // Within the result's calendar, and past the last instant of a `timestamp(3) with time zone`.
    blankEpoch: [3_000_000_000_000, 3_000_000_000_000_000],
    // That type ends in the year 73326: only a finer one holds an instant no result shows.
    blankCalendar: ["300000-01-01", "290000-01-01 00:00:00", null],
    // Trino's times go past the result's calendar at its start too.
    blankEnds: [
      {
        name: "ends_date",
        base: "date",
        type: "date",
        storage: "date",
        blanks: ["-300000-01-01", "300000-01-01"],
      },
      {
        name: "ends_local",
        base: "datetime",
        type: "timestamp(6)",
        storage: "local",
        blanks: ["-280000-01-01 00:00:00", "290000-01-01 00:00:00"],
      },
      {
        name: "ends_utc_reading",
        base: "datetime",
        type: "timestamp(6)",
        storage: "instant",
        blanks: ["-280000-01-01 00:00:00", "290000-01-01 00:00:00"],
      },
      {
        name: "ends_instant",
        base: "datetime",
        type: "timestamp(6) with time zone",
        storage: "instant",
        blanks: ["-280000-01-01 00:00:00 UTC", "290000-01-01 00:00:00 UTC"],
      },
    ],
    doubles: true,
    numbers: "whole",
    text: (left, right) => `${left} = ${right}`,
  },
  types: {
    integer: "integer",
    bigint: "bigint",
    double: "double",
    text: "varchar",
    shortText: "varchar(20)",
    tag: "varchar",
    boolean: "boolean",
    date: "date",
    wideDate: "date",
    instant: "timestamp(3) with time zone",
    commonInstant: "timestamp(3) with time zone",
    local: "timestamp(3)",
    wideInstant: "timestamp(3) with time zone",
  },
  asDouble: (v) => `CAST(${v} AS double)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS varchar)`,
  decimals: { type: (p, s) => `decimal(${p},${s})`, most: 38, places: 38 },
  numberTypes: [
    int("tinyint", 8, true),
    int("smallint", 16, true),
    int("integer", 32, true),
    int("bigint", 64, true),
    decimal("decimal(4,1)", 4, 1),
    decimal("decimal(38,10)", 38, 10),
    float("real", FLOAT32),
    float("double", FLOAT64),
  ],
  nonFinite: { infinity: "INFINITY()", negativeInfinity: "-INFINITY()", nan: "NAN()" },
  // SEQUENCE gives at most 10,000 numbers, so the rows are two of them joined.
  sequence: (from, to) => ({
    from: `(SELECT a.x * 10000 + b.y AS n FROM UNNEST(SEQUENCE(${Math.floor(from / 10_000)}, ${Math.floor(to / 10_000)})) AS a(x) CROSS JOIN UNNEST(SEQUENCE(0, 9999)) AS b(y) WHERE a.x * 10000 + b.y BETWEEN ${from} AND ${to}) AS seq`,
    n: "seq.n",
  }),
  textTypes: [
    {
      name: "code",
      type: "char(4)",
      values: ["ab", "abc", "b", null],
      foreign: ["abcde", "ab "],
      stored: false,
    },
    { name: "uid", type: "uuid", values: UUIDS, foreign: ["nope", LOUD_UUID], stored: true },
  ],
  flagTypes: { lacking: "Trino keeps true and false in boolean, which holds nothing else" },
  fineInstant: {
    type: "timestamp(6) with time zone",
    storage: "instant",
    value: (iso) => iso.replace("T", " ").replace("Z", " UTC"),
  },
  // Its times end 2^51 milliseconds either side of 1970.
  countedTimes: [-(2 ** 51) + 1, 2 ** 51 - 1],
  fineLocal: {
    type: "timestamp(6)",
    storage: "local",
    value: (iso) => iso.replace("T", " ").replace("Z", ""),
  },
  times: {
    instant: (s) => `FROM_UNIXTIME(${s})`,
    local: (s) => `CAST(AT_TIMEZONE(FROM_UNIXTIME(${s}), 'UTC') AS timestamp(3))`,
    date: (d) => `DATE_ADD('day', ${d}, DATE '1970-01-01')`,
    read: (c) => c,
    add: (c, days, hours) => `DATE_ADD('hour', ${hours}, DATE_ADD('day', ${days}, ${c}))`,
  },
  rangeIndex: {
    lacking: "Trino keeps no index: what a filter reads is its connector's to choose",
  },
  orderedTable: { lacking: "Trino keeps no key of its own, and says no table's order" },
  plan: { lacking: "the stand-in's plan is DuckDB's, not Trino's" },
  differences: {
    costs: {
      "a wall-clock time moved a day": { text: 65, why: TRINO_ZONES },
      "a wall-clock time moved 5 times": { text: 200, why: TRINO_ZONES },
    },
    lacks: {
      median: NO_QUANTILE,
      percentile: NO_QUANTILE,
      variance: TRINO_SPREAD,
      stddev: TRINO_SPREAD,
    },
  },
};
