import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import type { ColumnInfo, Expr, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ident,
  type ParamKind,
  param,
  raw,
  render,
  type Sql,
  type SqlParam,
  sql,
  tryCompile,
} from "../src/index.ts";
import { type Engine, openEngines } from "./engines.ts";
import { DATASOURCE, type EngineId, nativeTable, SCHEMAS } from "./fixtures.ts";
import { type PlanShape, planShape } from "./plans.ts";

/**
 * What the rules about values ordinary tables do not hold (an infinity, not
 * a number, a double past the range, a date that names no day) cost the
 * questions ordinary tables are asked, and what a time moved in a named
 * zone costs, on a million rows of ordinary values on every engine here.
 *
 * Asserted, since it is the same on every run: the shape of each budgeted
 * question's plan, read from the engine's own plan (`plans.ts`): each table
 * read once, the aggregate states a person's statement keeps, and no check
 * for such values computed for each row (they run after aggregation, once
 * for each group); the statement's text within `TEXT_BUDGET` times the
 * plain statement's (a question may name its own); where a question
 * filters on a time, that a range of the stored column chooses what the
 * engine reads (`narrows`); and the statement of a wall-clock time moved
 * in a zone growing by a step for each move.
 *
 * Measured and reported: the time of the compiled statement against the
 * plain statement a person would write, with the same bound parameters
 * (written with the dialect's own `param`), so the two differ only by the
 * checks; for a moved time, against the same moves with no zone. They run
 * in `PAIRS` interleaved pairs, each first every other pair, timed by this
 * process's processor time where the engine runs in it (SQLite, DuckDB,
 * PGlite, the Redshift stand-in) and by the clock where it is a server
 * (PostgreSQL, ClickHouse, MariaDB, InfluxDB); the ratio is the median of
 * the pairs' ratios, and its spread their quartiles. Each question aims
 * at a ratio, `BUDGET` unless it names its
 * own (`MOVES`). A time fails the suite only past its aim times `NOISE`,
 * far outside the noise measured here: with a dozen other processes on the
 * machine (load average 20 to 100), the median ratio of a statement
 * against itself (`NOVI_COST_REPORT` measures it as `same statement`)
 * stays within 0.9 to 1.1 by processor time and 0.85 to 1.2 by the clock,
 * with single pairs from 0.6 to 2.7.
 *
 * With `NOVI_COST_REPORT` naming a file, every measurement is written to it
 * as JSON and printed as a table, and other questions (`REPORTED`) are
 * timed for the record and held only to answering or being refused before
 * they run: a join on a double, a chain of ten operations, chains of moves
 * of an instant and of a wall-clock time. With `NOVI_COST_ONLY` naming a
 * pattern, only the questions whose name it matches are timed, and with
 * `NOVI_COST_ENGINES` (`mariadb,postgres`) only those engines.
 */

const ROWS = 1_000_000;
/** The time a compiled statement aims at, as a multiple of the plain one's. */
const BUDGET = 1.15;
/**
 * How far past its aim a time may be before it fails the suite, as a
 * multiple of the aim: by processor time, and by the clock. For the ratio
 * of 1.15, 1.5 and 2.
 */
const NOISE = { cpu: 1.3, wall: 1.75 };
/** The most a compiled statement's text may be, as a multiple of the plain one's. */
const TEXT_BUDGET = 30;
/** Interleaved pairs of a budgeted question, after a warm run of each. */
const PAIRS = 11;
/** Pairs of a reported question. */
const REPORTED_PAIRS = 5;
/** Pairs of a budgeted moved time, whose ratios are far above the noise and whose runs take seconds. */
const MOVE_PAIRS = 3;
/** The ratio `question` aims at on `engine`. */
const aimOf = (question: Question, engine: Engine): number =>
  question.aim?.[engine.name] ?? question.aim?.[engine.id] ?? BUDGET;
const REPORT = process.env.NOVI_COST_REPORT;
const REPORTING = REPORT !== undefined && REPORT !== "";
const ONLY = process.env.NOVI_COST_ONLY;
const ENGINES = process.env.NOVI_COST_ENGINES?.split(",").filter((id) => id !== "");
/** Whether `engine` is timed in this run (`NOVI_COST_ENGINES`, by id or name). */
const chosen = (engine: { id: string; name: string }): boolean =>
  ENGINES === undefined ||
  ENGINES.length === 0 ||
  ENGINES.includes(engine.id) ||
  ENGINES.includes(engine.name);
/** Whether `question` is timed in this run (`NOVI_COST_ONLY`). */
const asked = (question: { name: string }): boolean =>
  ONLY === undefined || ONLY === "" || new RegExp(ONLY).test(question.name);
/** The engines that run in this process, whose work is this process's processor time. */
const IN_PROCESS: ReadonlySet<string> = new Set(["sqlite", "duckdb", "postgres", "redshift"]);
/**
 * Whether `engine` runs in this process: by its name, since PostgreSQL on
 * a server shares PGlite's id, and Redshift only as the stand-in.
 */
const inProcess = (engine: Engine): boolean =>
  IN_PROCESS.has(engine.name) && (engine.id !== "redshift" || engine.standIn);

interface Types {
  int: string;
  double: string;
  date: string;
  instant: string;
  text: string;
  /** A date and time without a zone; ClickHouse has none, and its `DateTime` is an instant. */
  local: string;
}

const TYPES: Record<EngineId, Types> = {
  sqlite: {
    int: "INTEGER",
    double: "REAL",
    date: "TEXT",
    instant: "TEXT",
    text: "TEXT",
    local: "TEXT",
  },
  duckdb: {
    int: "INTEGER",
    double: "DOUBLE",
    date: "DATE",
    instant: "TIMESTAMPTZ",
    text: "VARCHAR",
    local: "TIMESTAMP",
  },
  postgres: {
    int: "integer",
    double: "double precision",
    date: "date",
    instant: "timestamptz",
    text: "text",
    local: "timestamp",
  },
  redshift: {
    int: "integer",
    double: "double precision",
    date: "date",
    instant: "timestamptz",
    text: "varchar(20)",
    local: "timestamp",
  },
  clickhouse: {
    int: "Int32",
    double: "Float64",
    date: "Date",
    instant: "DateTime",
    text: "String",
    local: "DateTime",
  },
  mariadb: {
    int: "int",
    double: "double",
    date: "date",
    instant: "timestamp(3)",
    text: "varchar(20)",
    local: "datetime(3)",
  },
  mysql: {
    int: "int",
    double: "double",
    date: "date",
    instant: "timestamp(3)",
    text: "varchar(20)",
    local: "datetime(3)",
  },
  // InfluxDB's tables hold times only in `time`: days, instants, and readings are text.
  influxdb: {
    int: "Int64",
    double: "Float64",
    date: "Utf8",
    instant: "Utf8",
    text: "Utf8",
    local: "Utf8",
  },
};

const mysqlFamily = (engine: EngineId) => engine === "mariadb" || engine === "mysql";

/**
 * How each engine's driver reports `lt`: SQLite's text as ISO text, read
 * as a reading where it has no offset; ClickHouse's as the instant it is.
 */
const LOCAL_STORAGE: Partial<Record<EngineId, ColumnInfo["temporalStorage"]>> = {
  sqlite: "iso-text",
  clickhouse: "instant",
};

/** A table name as each engine quotes it. */
function table(engine: EngineId, name: string): string {
  // As the open engine names it (InfluxDB's tables carry a prefix of the test process's own).
  const open = opened.get(engine);
  if (open !== undefined) return nativeTable(open, name);
  const quote = (part: string) => (mysqlFamily(engine) ? `\`${part}\`` : `"${part}"`);
  const schema = SCHEMAS[engine];
  return schema === null ? quote(name) : `${quote(schema)}.${quote(name)}`;
}

/** The engines opened, by id. */
const opened = new Map<EngineId, Engine>();

/** The first instant of `facts`, in epoch seconds. */
const START = 1_577_836_800;

/** The rows of `load`, as values, for an engine whose SQL cannot insert (`Engine.append`). */
function loadRows(): SqlParam[][] {
  const day = (n: number) =>
    new Date(Date.UTC(2020, 0, 1) + (n % 1000) * 86_400_000).toISOString().slice(0, 10);
  return Array.from({ length: ROWS }, (_, n): SqlParam[] => {
    const at = new Date((START + n * 97) * 1000).toISOString();
    return [
      n,
      (((n % 100000) * 7919) % 100000) / 100 + 0.5,
      (n % 100) + 1,
      day(n),
      at,
      `k${n % 50}`,
      `${at.slice(0, 10)} ${at.slice(11, 19)}`,
    ];
  });
}

/**
 * The million rows of `facts`: `x` ordinary doubles, `i` 1 to 100, `d` a
 * day of three years, `at` an instant 97 seconds after the one before from
 * 2020, `t` one of 50 texts, and `lt` the reading of UTC's clock at `at`,
 * stored without a zone.
 */
function load(engine: EngineId): string {
  const target = table(engine, "facts");
  const start = START;
  const columns = (n: string, cast: (sql: string) => string) =>
    `${n}, ${cast(`(((${n} % 100000) * 7919) % 100000)`)} / 100 + 0.5, ${n} % 100 + 1`;
  switch (engine) {
    case "sqlite":
      return `WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < ${ROWS - 1}) INSERT INTO ${target} SELECT ${columns("n", (sql) => `CAST(${sql} AS REAL)`)}, DATE('2020-01-01', '+' || (n % 1000) || ' days'), STRFTIME('%Y-%m-%dT%H:%M:%fZ', ${start} + n * 97, 'unixepoch'), 'k' || (n % 50), STRFTIME('%Y-%m-%d %H:%M:%S', ${start} + n * 97, 'unixepoch') FROM seq`;
    case "duckdb":
      return `INSERT INTO ${target} SELECT ${columns("range", (sql) => `CAST(${sql} AS DOUBLE)`)}, DATE '2020-01-01' + CAST(range % 1000 AS INTEGER), TIMESTAMPTZ '2020-01-01 00:00:00+00' + to_seconds(range * 97), 'k' || (range % 50), TIMESTAMP '2020-01-01 00:00:00' + to_seconds(range * 97) FROM range(${ROWS})`;
    case "clickhouse":
      return `INSERT INTO ${target} SELECT ${columns("number", (sql) => `toFloat64(${sql})`)}, toDate('2020-01-01') + (number % 1000), toDateTime(${start} + number * 97), concat('k', toString(number % 50)), toDateTime(${start} + number * 97) FROM numbers(${ROWS})`;
    case "mariadb":
    case "mysql":
      return `INSERT INTO ${target} SELECT ${columns("seq", (sql) => `CAST(${sql} AS DOUBLE)`)}, DATE '2020-01-01' + INTERVAL (seq % 1000) DAY, FROM_UNIXTIME(${start} + seq * 97), CONCAT('k', seq % 50), FROM_UNIXTIME(${start} + seq * 97) FROM \`${SCHEMAS[engine]}\`.seq_0_to_${ROWS - 1}`;
    default:
      return `INSERT INTO ${target} SELECT ${columns("n", (sql) => `CAST(${sql} AS double precision)`)}, DATE '2020-01-01' + (n % 1000), TIMESTAMPTZ '2020-01-01 00:00:00+00' + n * 97 * INTERVAL '1 second', 'k' || (n % 50), TIMESTAMP '2020-01-01 00:00:00' + n * 97 * INTERVAL '1 second' FROM generate_series(0, ${ROWS - 1}) AS seq(n)`;
  }
}

function relations(engine: EngineId): RelationInfo[] {
  const column = (
    name: string,
    baseType: ColumnInfo["baseType"],
    databaseType: string,
    temporalStorage: ColumnInfo["temporalStorage"] = null,
  ): ColumnInfo => ({
    name,
    displayName: name,
    baseType,
    databaseType,
    semanticType: null,
    temporalStorage,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  });
  const types = TYPES[engine];
  return [
    {
      schema: SCHEMAS[engine],
      name: "facts",
      displayName: "Facts",
      columns: [
        column("id", "integer", types.int),
        column("x", "float", types.double),
        column("i", "integer", types.int),
        column("d", "date", types.date, "date"),
        column("at", "datetime", types.instant, "instant"),
        column("t", "string", types.text),
        column("lt", "datetime", types.local, LOCAL_STORAGE[engine] ?? "local"),
      ],
    },
    {
      schema: SCHEMAS[engine],
      name: "keys",
      displayName: "Keys",
      columns: [column("k", "integer", types.int), column("w", "float", types.double)],
    },
    {
      schema: SCHEMAS[engine],
      name: "kept",
      displayName: "Kept",
      columns: [
        { ...column("x", "float", types.double), primaryKey: KEPT_BY_KEY.has(engine) },
        column("i", "integer", types.int),
      ],
      sortKey: engine === "clickhouse" ? ["x"] : [],
    },
  ];
}

/** Rows of `kept`. */
const KEPT_ROWS = 200_000;
/**
 * The engines that keep `kept` in the order of `x` as its primary key;
 * ClickHouse's is its sort key. Redshift's key is not enforced and keeps
 * no index (its stand-in would make one).
 */
const KEPT_BY_KEY: ReadonlySet<EngineId> = new Set(["sqlite", "postgres", "mariadb", "mysql"]);

/**
 * `kept`: `x` a distinct double in each row, and on an engine that stores
 * them, the infinities and not a number, which are missing and sort last.
 * Where the engine can keep it, the table is kept in `x`'s order: its key,
 * or ClickHouse's sort key.
 */
async function createKept(engine: Engine): Promise<void> {
  const types = TYPES[engine.id];
  const name = table(engine.id, "kept");
  const unbounded =
    engine.id === "sqlite"
      ? ["9e999", "-9e999"]
      : engine.id === "clickhouse"
        ? ["inf", "-inf", "nan"]
        : mysqlFamily(engine.id) || engine.id === "influxdb"
          ? []
          : ["Infinity", "-Infinity", "NaN"].map((text) => `CAST('${text}' AS ${types.double})`);
  if (engine.id === "influxdb" || engine.id === "duckdb") {
    await engine.create(
      "kept",
      [
        ["x", types.double],
        ["i", types.int],
      ],
      [],
    );
  } else if (engine.id === "clickhouse") {
    await engine.raw(`CREATE TABLE ${name} (x Float64, i Int32) ENGINE = MergeTree ORDER BY x`, []);
  } else {
    const q = (part: string) => (mysqlFamily(engine.id) ? `\`${part}\`` : `"${part}"`);
    const key = KEPT_BY_KEY.has(engine.id) ? " PRIMARY KEY" : "";
    await engine.raw(
      `CREATE TABLE ${name} (${q("x")} ${types.double}${key}, ${q("i")} ${types.int})`,
      [],
    );
  }
  const rows = Array.from({ length: KEPT_ROWS }, (_, n): SqlParam[] => [n * 1.5 + 0.25, n % 100]);
  if (engine.append !== undefined) {
    await engine.append("kept", rows);
    return;
  }
  const values = (n: string) => `${n} * 1.5 + 0.25, ${n} % 100`;
  const insert =
    engine.id === "sqlite"
      ? `WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < ${KEPT_ROWS - 1}) INSERT INTO ${name} SELECT ${values("n")} FROM seq`
      : engine.id === "duckdb"
        ? `INSERT INTO ${name} SELECT ${values("range")} FROM range(${KEPT_ROWS})`
        : engine.id === "clickhouse"
          ? `INSERT INTO ${name} SELECT ${values("number")} FROM numbers(${KEPT_ROWS})`
          : mysqlFamily(engine.id)
            ? `INSERT INTO ${name} SELECT ${values("seq")} FROM \`${SCHEMAS[engine.id]}\`.seq_0_to_${KEPT_ROWS - 1}`
            : `INSERT INTO ${name} SELECT ${values("n")} FROM generate_series(0, ${KEPT_ROWS - 1}) AS seq(n)`;
  await engine.raw(insert, []);
  for (const value of unbounded) await engine.raw(`INSERT INTO ${name} VALUES (${value}, 0)`, []);
  if (engine.id === "postgres" || engine.id === "redshift") await engine.raw(`ANALYZE ${name}`, []);
}

interface Question {
  name: string;
  stage: Stage;
  /** The statement a person would write, with the same bound parameters. */
  plain: (engine: EngineId) => Sql;
  /** The table it reads first, where not `facts`. */
  source?: "kept";
  /** The tables it reads; one where not given. */
  tables?: number;
  /** Where an engine reads more, by design: how many, and why. */
  tablesOn?: Partial<Record<EngineId, number>>;
  /** The aggregate states the plain statement keeps. */
  states: number;
  /** Where an engine keeps more, by design: how many, and why. */
  statesOn?: Partial<Record<EngineId, number>>;
  /**
   * Where an engine's plan checks a value for each row by design: how many
   * checks it shows, and why.
   */
  perRowOn?: Partial<Record<EngineId, { checks: number; why: string }>>;
  /** The zone the question is asked in, where not UTC. */
  zone?: string;
  /**
   * The ratio of its time to the plain statement's aimed at, where not
   * `BUDGET`: by engine name (`postgres (server)`) or id.
   */
  aim?: Partial<Record<string, number>>;
  /** The most its text may be, as a multiple of the plain statement's, where not `TEXT_BUDGET`. */
  text?: Partial<Record<EngineId, number>>;
  /** The engines that refuse it before it runs, and the reason a test finds in the refusal. */
  refusedOn?: Partial<Record<EngineId, RegExp>>;
  /** Interleaved pairs it is timed in, where not `PAIRS`. */
  pairs?: number;
  /** Engines it is timed on only where `NOVI_COST_REPORT` asks, and why. */
  untimed?: Partial<Record<EngineId, string>>;
  /**
   * The column whose range must choose what the engine reads, where the
   * plan says (`PlanShape.narrowed`): `facts` has an index on `at`, a
   * minmax index on ClickHouse; and the engines whose storage of it has
   * no such range, and why.
   */
  narrows?: { column: string; except?: Partial<Record<EngineId, string>> };
}

const x = col("x");
const i = col("i");
const sum = (expr: Expr) => call("sum", [expr]);
/** `facts`, or another table, as the engine names it. */
const named = (engine: EngineId, name: string): Sql => raw(table(engine, name));
const [X, I, D, T, AT] = ["x", "i", "d", "t", "at"].map(ident) as [Sql, Sql, Sql, Sql, Sql];
const plainFrom = (engine: EngineId, select: Sql, rest: Sql = raw("")) =>
  sql`SELECT ${select} FROM ${named(engine, "facts")}${rest}`;
const asDouble = (engine: EngineId, value: Sql) =>
  sql`CAST(${value} AS ${raw(engine === "clickhouse" ? "Float64" : mysqlFamily(engine) || engine === "influxdb" ? "DOUBLE" : TYPES[engine].double)})`;
const one = () => param(1, "integer");
/** A join of `keys` on `on`; its schema is each engine's (`compiled`). */
const join = (on: Expr): Stage["joins"] => [
  { alias: "k", source: { type: "table", schema: null, table: "keys" }, strategy: "inner", on },
];
const joined = (engine: EngineId, select: Sql, on: Sql) =>
  sql`SELECT ${select} FROM ${named(engine, "facts")} AS f JOIN ${named(engine, "keys")} AS k ON ${on}`;

/**
 * What a wall-clock time moved in a named zone is held to, against the
 * same moves of the stored reading with no zone: one move, and five (a day
 * and an hour in turn). Each aim is what the engine reached, a little
 * over; 3 is reached on ClickHouse, nearly on InfluxDB. Where a zone's
 * conversions are the engine's own (DuckDB's ICU, PostgreSQL's), each
 * costs several plain moves, and R2 takes two to show the stored reading
 * as its instant does and two to show the moved one; SQLite calls two
 * functions Novi gives it;
 * MariaDB and MySQL convert from UTC alone, checking the offsets either
 * side of each reading, and compute each copy of a repeated part; so does
 * InfluxDB, whose text grows too with the check that a time is before
 * 2100, where its zone data ends, written on each copy of a reading.
 * `docs/architecture.md`, "What the rules cost", has the numbers.
 */
const MOVES: Record<number, Pick<Question, "aim" | "text" | "refusedOn" | "pairs" | "untimed">> = {
  1: {
    aim: {
      sqlite: 4.5,
      duckdb: 20,
      postgres: 12,
      "postgres (server)": 8,
      redshift: 550,
      clickhouse: 3,
      mariadb: 45,
      mysql: 45,
      influxdb: 4,
    },
    text: { mariadb: 130, mysql: 150, redshift: 50, influxdb: 65 },
    pairs: MOVE_PAIRS,
    untimed: { redshift: "a run takes 45 s on the stand-in, whose planner copies each part" },
  },
  5: {
    aim: {
      sqlite: 11,
      duckdb: 70,
      postgres: 70,
      "postgres (server)": 110,
      // By the clock, on a statement of a few milliseconds: 6 to 12 on a loaded machine.
      clickhouse: 9,
      mariadb: 110,
      mysql: 110,
      influxdb: 9,
    },
    text: { postgres: 35, mariadb: 300, mysql: 350, influxdb: 180 },
    refusedOn: { redshift: /too deeply for Amazon Redshift/ },
    pairs: MOVE_PAIRS,
  },
};

/** The budgeted questions: the four of the budget, a sum for each group, and ordinary questions on dates, text, and joins. */
const BUDGETED: Question[] = [
  {
    name: "ratio of two sums",
    stage: {
      aggregations: [{ name: "v", expr: call("/", [sum(x), sum(call("+", [x, lit(1)]))]) }],
    },
    plain: (engine) => plainFrom(engine, sql`SUM(${X}) / SUM(${X} + ${one()})`),
    states: 2,
  },
  {
    name: "margin",
    stage: {
      aggregations: [
        {
          name: "v",
          expr: call("/", [call("-", [sum(x), sum(call("/", [x, lit(1.1)]))]), sum(x)]),
        },
      ],
    },
    plain: (engine) =>
      plainFrom(engine, sql`(SUM(${X}) - SUM(${X} / ${param(1.1, "number")})) / SUM(${X})`),
    states: 2,
  },
  {
    name: "growth",
    stage: {
      aggregations: [
        { name: "v", expr: call("-", [call("/", [sum(x), sum(call("+", [x, lit(1)]))]), lit(1)]) },
      ],
    },
    plain: (engine) => plainFrom(engine, sql`SUM(${X}) / SUM(${X} + ${one()}) - ${one()}`),
    states: 2,
  },
  {
    name: "weighted average",
    stage: { aggregations: [{ name: "v", expr: call("/", [sum(call("*", [x, i])), sum(i)]) }] },
    plain: (engine) =>
      plainFrom(engine, sql`SUM(${X} * ${I}) / ${asDouble(engine, sql`SUM(${I})`)}`),
    states: 2,
    // ClickHouse sums 32-bit whole numbers in 64 bits, and counts the rows to know the sum fits.
    statesOn: { clickhouse: 3 },
  },
  {
    name: "grouped sum",
    stage: { breakouts: [{ name: "g", expr: i }], aggregations: [{ name: "s", expr: sum(x) }] },
    plain: (engine) => plainFrom(engine, sql`${I}, SUM(${X})`, sql` GROUP BY ${I} ORDER BY ${I}`),
    states: 1,
  },
  {
    name: "count by day",
    stage: {
      breakouts: [{ name: "day", expr: call("time-bucket", [col("d")], { unit: "day" }) }],
      aggregations: [{ name: "n", expr: call("count", []) }],
    },
    plain: (engine) => plainFrom(engine, sql`${D}, COUNT(*)`, sql` GROUP BY ${D} ORDER BY ${D}`),
    states: 1,
  },
  {
    name: "sum by text",
    stage: {
      breakouts: [{ name: "g", expr: col("t") }],
      aggregations: [{ name: "s", expr: sum(x) }],
    },
    plain: (engine) => plainFrom(engine, sql`${T}, SUM(${X})`, sql` GROUP BY ${T} ORDER BY ${T}`),
    states: 1,
  },
  {
    name: "three days",
    stage: {
      // As a date range filter is written ("is within").
      filters: [
        call("time-range", [col("d"), lit("2021-03-01", "date"), lit("2021-03-04", "date")]),
      ],
      aggregations: [{ name: "n", expr: call("count", []) }],
    },
    plain: (engine) =>
      plainFrom(
        engine,
        raw("COUNT(*)"),
        sql` WHERE ${D} >= ${param("2021-03-01", "date")} AND ${D} < ${param("2021-03-04", "date")}`,
      ),
    states: 1,
  },
  {
    // In Chatham the clock goes back from 03:45 to 02:45 at 14:00 UTC on
    // 2021-04-03, so the hour from 02:00 holds 12:15 to 13:15 UTC and 14:00
    // to 14:15: its labels hold it exactly, and a range of `at` beside them
    // is what an index, a row group's least and greatest values, or a
    // granule's are read by.
    name: "an hour a clock change repeats",
    stage: {
      filters: [
        call("=", [
          call("time-bucket", [col("at")], { unit: "hour" }),
          lit("2021-04-03T12:15:00Z", "datetime"),
        ]),
      ],
      aggregations: [{ name: "n", expr: call("count", []) }],
    },
    // The two ranges of the hour, as a person who knew them would write them.
    plain: (engine) => {
      const at = engine === "influxdb" ? sql`CAST(${AT} AS TIMESTAMP)` : AT;
      const instant = (text: string) => param(Date.parse(text), "instant");
      const within = (from: string, to: string) =>
        sql`(${at} >= ${instant(from)} AND ${at} < ${instant(to)})`;
      return plainFrom(
        engine,
        raw("COUNT(*)"),
        sql` WHERE ${within("2021-04-03T12:15:00Z", "2021-04-03T13:15:00Z")} OR ${within("2021-04-03T14:00:00Z", "2021-04-03T14:15:00Z")}`,
      );
    },
    states: 1,
    zone: "Pacific/Chatham",
    narrows: {
      column: "at",
      except: {
        sqlite: "its instants are ISO text, read as R1 says, never as a range of the text",
      },
    },
    untimed: {
      sqlite: "its instants are ISO text, each read as R1 says: a filter on them reads every row",
      ...Object.fromEntries(
        (["postgres", "redshift", "mariadb", "mysql"] as const).map((id) => [
          id,
          "an index reads its rows in a tenth of a millisecond: the time is the statement's planning, not its reading",
        ]),
      ),
    },
  },
  {
    name: "join on an integer",
    stage: {
      joins: join(call("=", [i, col("k", { join: "k" })])),
      aggregations: [{ name: "s", expr: sum(col("w", { join: "k" })) }],
    },
    plain: (engine) => joined(engine, sql`SUM(k.${ident("w")})`, sql`f.${I} = k.${ident("k")}`),
    tables: 2,
    states: 1,
  },
  {
    // A double the table is kept in order of, which holds infinities and not
    // a number: its finite values read in the stored order and the others
    // apart (`storedOrder`), against a sort by the column as stored.
    name: "first rows by a double kept in order",
    source: "kept",
    stage: { fields: [x, i], orderBy: [{ by: x, direction: "asc" }], limit: 100 },
    plain: (engine) =>
      sql`SELECT ${X}, ${I} FROM ${named(engine, "kept")} ORDER BY ${X} LIMIT ${raw("100")}`,
    states: 0,
    // Where it stores what is not finite, the table is read twice, as two
    // branches; SQLite reads the missing values as three ranges of its key.
    tablesOn: { sqlite: 4, postgres: 2, clickhouse: 2 },
    // The first 100 rows of each branch sorted again, against the first 100
    // of the key: a few hundredths of a millisecond on SQLite and PGlite.
    // DuckDB and Redshift keep no order: each sorts every row, by the
    // double read as finite. ClickHouse reads two branches by the clock.
    aim: {
      sqlite: 3.2,
      postgres: 2,
      "postgres (server)": 1.7,
      duckdb: 1.6,
      redshift: 2,
      clickhouse: 2.5,
    },
    narrows: {
      column: "x",
      except: {
        clickhouse: "its sort key is read in order and stops at the limit, which is no range",
        mariadb: "it stores nothing that is not finite: its key is read in order, with no range",
        mysql: "it stores nothing that is not finite: its key is read in order, with no range",
        duckdb: "no order is kept: every row is sorted, by the plain statement too",
        redshift: "no order is kept: every row is sorted, by the plain statement too",
      },
    },
  },
  {
    // The first groups by the same double: the rows of those groups read
    // through the key and the missing rows apart (`storedGroups`), where
    // the double is the table's key.
    name: "first groups by a double kept in order",
    source: "kept",
    stage: {
      breakouts: [{ name: "x", expr: x }],
      aggregations: [{ name: "n", expr: call("count", []) }],
      orderBy: [{ by: { type: "output", name: "x" }, direction: "asc" }],
      limit: 100,
    },
    plain: (engine) =>
      sql`SELECT ${X}, COUNT(*) FROM ${named(engine, "kept")} GROUP BY ${X} ORDER BY ${X} LIMIT ${raw("100")}`,
    states: 1,
    // Where it stores what is not finite: the key read for each end of the
    // first groups' range, then each branch (SQLite reads the missing
    // values as three ranges of its key); the least and the greatest of
    // the first 100 values, found once.
    tablesOn: { sqlite: 6, postgres: 4 },
    statesOn: { sqlite: 3, postgres: 3 },
    perRowOn: {
      postgres: {
        checks: 1,
        why: "a double's groups are its values read as finite, for each row of the first groups and each missing one",
      },
      clickhouse: {
        checks: 1,
        why: "a double's groups are its values read as finite, for each row: its sort key's groups are not narrowed",
      },
      redshift: {
        checks: 3,
        why: "a double's groups are its values read as finite, for each row: the stand-in's plan names the read in a sort and two outputs",
      },
    },
    // The first groups' rows and the missing ones grouped and sorted again,
    // against the first 100 entries of the key: a few hundredths of a
    // millisecond on SQLite and PGlite.
    aim: { sqlite: 3.6, postgres: 2.3, "postgres (server)": 2.1 },
    narrows: {
      column: "x",
      except: {
        clickhouse:
          "its sort key's values repeat: the first groups' bound would read the whole table",
        mariadb: "it stores nothing that is not finite: its key is read in order, with no range",
        mysql: "it stores nothing that is not finite: its key is read in order, with no range",
        duckdb: "no order is kept: every row is grouped, by the plain statement too",
        redshift: "no order is kept: every row is grouped, by the plain statement too",
      },
    },
  },
  ...[1, 5].map(
    (steps): Question => ({
      name: `a wall-clock time moved ${steps === 1 ? "a day" : `${steps} times`}`,
      stage: { aggregations: [{ name: "m", expr: call("max", [moved(steps, "lt")]) }] },
      plain: (engine) => plainMoved(engine, Math.ceil(steps / 2), Math.floor(steps / 2), "lt"),
      states: 1,
      zone: "America/New_York",
      ...MOVES[steps],
    }),
  ),
];

/** `column` moved `steps` times, by a day and an hour in turn. */
function moved(steps: number, column = "at"): Expr {
  let expr: Expr = col(column);
  for (let step = 0; step < steps; step++) {
    expr = call("time-add", [expr, lit(1)], { unit: step % 2 === 0 ? "day" : "hour" });
  }
  return expr;
}

/** The latest `column` moved by `days` and `hours` with no zone, as each engine writes it. */
function plainMoved(engine: EngineId, days: number, hours: number, column = "at"): Sql {
  const at = ident(column);
  switch (engine) {
    case "sqlite":
      return plainFrom(
        engine,
        sql`MAX(STRFTIME('%Y-%m-%dT%H:%M:%fZ', ${at}, ${raw(`'+${days} days', '+${hours} hours'`)}))`,
      );
    case "duckdb":
      return plainFrom(
        engine,
        sql`MAX(${at} + ${raw(`INTERVAL '${days} days' + INTERVAL '${hours} hours'`)})`,
      );
    case "clickhouse":
      return plainFrom(engine, sql`max(addHours(addDays(${at}, ${raw(`${days}), ${hours}`)}))`);
    case "mariadb":
    case "mysql":
      return plainFrom(
        engine,
        sql`MAX(${at} + ${raw(`INTERVAL ${days} DAY + INTERVAL ${hours} HOUR`)})`,
      );
    case "influxdb":
      // Its times are text.
      return plainFrom(
        engine,
        sql`MAX(CAST(${at} AS TIMESTAMP) + ${raw(`INTERVAL '${days} days ${hours} hours'`)})`,
      );
    default:
      return plainFrom(engine, sql`MAX(${at} + ${raw(`INTERVAL '${days} days ${hours} hours'`)})`);
  }
}

/** Ten operations on each row, a product and a sum in turn. */
function chained(): { expr: Expr; plain: Sql } {
  let expr: Expr = x;
  let plain: Sql = X;
  for (let step = 0; step < 10; step++) {
    expr = step % 2 === 0 ? call("*", [expr, lit(1.01)]) : call("+", [expr, lit(1)]);
    plain =
      step % 2 === 0 ? sql`(${plain} * ${param(1.01, "number")})` : sql`(${plain} + ${one()})`;
  }
  return { expr, plain };
}

/** Questions timed for the record. */
const REPORTED: Question[] = [
  {
    name: "join on a double",
    stage: {
      joins: join(call("=", [x, col("w", { join: "k" })])),
      aggregations: [{ name: "n", expr: call("count", []) }],
    },
    plain: (engine) => joined(engine, raw("COUNT(*)"), sql`f.${X} = k.${ident("w")}`),
    tables: 2,
    states: 1,
  },
  {
    name: "ten operations",
    stage: { aggregations: [{ name: "s", expr: sum(chained().expr) }] },
    plain: (engine) => plainFrom(engine, sql`SUM(${chained().plain})`),
    states: 1,
  },
  ...[1, 2, 3, 5, 10].map((steps) => movesOf("at", steps)),
  ...[2, 3, 10].map((steps) => movesOf("lt", steps)),
];

/** `steps` moves of `column` in New York, a day and an hour in turn. */
function movesOf(column: "at" | "lt", steps: number): Question {
  return {
    name: `${steps} moves of ${column === "at" ? "an instant" : "a wall-clock time"}`,
    stage: { aggregations: [{ name: "m", expr: call("max", [moved(steps, column)]) }] },
    plain: (engine) => plainMoved(engine, Math.ceil(steps / 2), Math.floor(steps / 2), column),
    states: 1,
    zone: "America/New_York",
  };
}

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) opened.set(engine.id, engine);
  for (const engine of engines.filter(chosen)) {
    const types = TYPES[engine.id];
    await engine.create(
      "facts",
      [
        ["id", types.int],
        ["x", types.double],
        ["i", types.int],
        ["d", types.date],
        ["at", types.instant],
        ["t", types.text],
        ["lt", types.local],
      ],
      [],
    );
    // ClickHouse's tables here are in the order rows came, and skip granules
    // by an index of each one's least and greatest value, built as rows come.
    if (engine.id === "clickhouse") {
      await engine.raw(
        `ALTER TABLE ${table(engine.id, "facts")} ADD INDEX facts_at "at" TYPE minmax GRANULARITY 1`,
        [],
      );
    }
    if (engine.append !== undefined) await engine.append("facts", loadRows());
    else await engine.raw(load(engine.id), []);
    // InfluxDB's tables are sorted by time, and take no index.
    if (engine.id !== "clickhouse" && engine.id !== "influxdb") {
      await engine.raw(`CREATE INDEX facts_d ON ${table(engine.id, "facts")} (d)`, []);
      const at = mysqlFamily(engine.id) ? "`at`" : '"at"';
      await engine.raw(`CREATE INDEX facts_at ON ${table(engine.id, "facts")} (${at})`, []);
    }
    await engine.create(
      "keys",
      [
        ["k", types.int],
        ["w", types.double],
      ],
      Array.from({ length: 100 }, (_, index): SqlParam[] => [index + 1, index + 1.5]),
    );
    await createKept(engine);
  }
}, 600_000);
afterAll(async () => {
  for (const engine of engines) {
    // An engine whose SQL cannot write drops its tables as it closes.
    if (chosen(engine) && engine.append === undefined) {
      await engine.raw(`DROP TABLE ${table(engine.id, "facts")}`, []);
      await engine.raw(`DROP TABLE ${table(engine.id, "kept")}`, []);
    }
    await engine.close();
  }
});

/** The question compiled for `engine`, or why it is refused. */
function compiled(engine: Engine, question: Question) {
  const schema = SCHEMAS[engine.id];
  const joins = question.stage.joins?.map((each) => ({
    ...each,
    source: { type: "table" as const, schema, table: "keys" },
  }));
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema, table: question.source ?? "facts" },
    stages: [joins === undefined ? question.stage : { ...question.stage, joins }],
  };
  const resolved = resolve(query, metadataFrom(relations(engine.id)));
  expect(resolved.diagnostics).toEqual([]);
  return tryCompile(resolved, engine.dialect, {
    reportTimeZone: question.zone ?? "UTC",
    // The zone `lt`'s readings are read in.
    sourceTimeZone: question.zone ?? "UTC",
    weekStart: 1,
  });
}

interface Request {
  text: string;
  params: readonly SqlParam[];
  kinds: readonly ParamKind[];
}

/** The `p`-th quantile of `values` (0 to 1), by the nearest rank. */
const quantile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] as number;
};

/**
 * Milliseconds `request` takes on `engine`: of this process's processor
 * time where the engine runs in it; else by the clock, the fastest of up to
 * three runs within 100 ms, since a run of a few milliseconds on a server
 * is mostly waiting to be scheduled.
 */
async function once(engine: Engine, request: Request): Promise<number> {
  const run = () => engine.raw(request.text, request.params, request.kinds);
  if (inProcess(engine)) {
    const before = process.cpuUsage();
    await run();
    const used = process.cpuUsage(before);
    return (used.user + used.system) / 1000;
  }
  let fastest = Number.POSITIVE_INFINITY;
  let spent = 0;
  for (let runs = 0; runs < 3 && (runs === 0 || spent < 100); runs++) {
    const started = performance.now();
    await run();
    const took = performance.now() - started;
    fastest = Math.min(fastest, took);
    spent += took;
  }
  return fastest;
}

interface Timing {
  plainMs: number;
  compiledMs: number;
  /** The median of the pairs' ratios, and their first and third quartiles. */
  ratio: number;
  low: number;
  high: number;
}

/** `plain` and `compiled` timed in `count` interleaved pairs after a warm run of each. */
async function pairs(
  engine: Engine,
  plain: Request,
  compiledRequest: Request,
  count: number,
): Promise<Timing> {
  await once(engine, plain);
  await once(engine, compiledRequest);
  const plainTimes: number[] = [];
  const compiledTimes: number[] = [];
  const ratios: number[] = [];
  for (let pair = 0; pair < count; pair++) {
    // Each first every other pair, so a change in the machine's load falls on both alike.
    let plainMs: number;
    let compiledMs: number;
    if (pair % 2 === 0) {
      plainMs = await once(engine, plain);
      compiledMs = await once(engine, compiledRequest);
    } else {
      compiledMs = await once(engine, compiledRequest);
      plainMs = await once(engine, plain);
    }
    plainTimes.push(plainMs);
    compiledTimes.push(compiledMs);
    ratios.push(compiledMs / Math.max(plainMs, 0.001));
  }
  const round = (value: number, places: number) => Number(value.toFixed(places));
  return {
    plainMs: round(quantile(plainTimes, 0.5), 2),
    compiledMs: round(quantile(compiledTimes, 0.5), 2),
    ratio: round(quantile(ratios, 0.5), 3),
    low: round(quantile(ratios, 0.25), 3),
    high: round(quantile(ratios, 0.75), 3),
  };
}

interface Measured extends Partial<Timing> {
  /** The engine's name (`Engine.name`): PostgreSQL on PGlite and on a server share an id. */
  engine: string;
  question: string;
  clock: "cpu" | "wall";
  plainChars: number;
  /** Absent where the question is refused before it runs. */
  chars?: number;
  /** Why the question is refused before it runs. */
  refused?: string;
  /** The ratio a budgeted question aims at. */
  aim?: number;
  load?: number;
}

/** What the run measured, written and printed at the end where `NOVI_COST_REPORT` names a file. */
const measured: Measured[] = [];
afterAll(() => {
  if (!REPORTING) return;
  writeFileSync(REPORT, JSON.stringify(measured, null, 1));
  const rows = measured.map((each) => {
    const time =
      each.ratio === undefined
        ? `${each.refused === undefined ? "not timed" : "refused"} | | | | | `
        : `${each.ratio} | ${each.low}–${each.high} | ${each.aim ?? ""} | ${each.ratio <= (each.aim ?? Infinity) ? "yes" : "no"} | ${each.plainMs} | ${each.compiledMs}`;
    const chars = `${each.chars ?? ""} / ${each.plainChars}`;
    return `| ${each.question} | ${each.engine} | ${each.clock} | ${time} | ${chars} | ${each.load ?? ""} |`;
  });
  console.log(
    [
      "| Question | Engine | Clock | Ratio | Quartiles | Aim | Within | Plain ms | Compiled ms | Characters | Load |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...rows,
    ].join("\n"),
  );
});

/** The machine's load average over the last minute. */
const loadAverage = (): number => Number(loadavg()[0]?.toFixed(1));

/** `question` on `engine`: its plan's shape, its text, and its time against the plain statement. */
async function measure(
  engine: Engine,
  question: Question,
  count: number,
  timed = true,
): Promise<{ shape?: PlanShape; measured: Measured }> {
  const plain = render(question.plain(engine.id), engine.dialect);
  const clock = inProcess(engine) ? ("cpu" as const) : ("wall" as const);
  const base = {
    engine: engine.name,
    question: question.name,
    clock,
    plainChars: plain.text.length,
  };
  const result = compiled(engine, question);
  if (!result.ok) {
    return { measured: { ...base, refused: result.diagnostics.map((d) => d.message).join(" ") } };
  }
  const request = result.request;
  const shape = await planShape(engine, request);
  if (!timed) return { shape, measured: { ...base, chars: request.text.length } };
  const timing = await pairs(engine, plain, request, count);
  return {
    shape,
    measured: { ...base, chars: request.text.length, ...timing, load: loadAverage() },
  };
}

describe("what the rules about values ordinary tables do not hold cost", () => {
  it("keeps each budgeted question's plan the plain statement's, its text in budget, and its time far from the plain one's", async () => {
    for (const engine of engines.filter(chosen)) {
      for (const question of BUDGETED.filter(asked)) {
        const timed = REPORTING || question.untimed?.[engine.id] === undefined;
        const { shape, measured: result } = await measure(
          engine,
          question,
          question.pairs ?? PAIRS,
          timed,
        );
        measured.push({ ...result, aim: aimOf(question, engine) });
        const name = { engine: engine.name, question: question.name };
        const refusal = question.refusedOn?.[engine.id];
        expect
          .soft({
            ...name,
            refused: refusal === undefined ? result.refused : refusal.test(result.refused ?? ""),
          })
          .toEqual({ ...name, refused: refusal === undefined ? undefined : true });
        if (result.refused !== undefined) continue;
        if (shape !== undefined) {
          const narrows = question.narrows;
          const narrowed =
            narrows === undefined ||
            narrows.except?.[engine.id] !== undefined ||
            shape.narrowed?.includes(narrows.column) !== false;
          expect
            .soft({
              ...name,
              scans: shape.scans,
              states: shape.states ?? question.states,
              perRow:
                question.perRowOn?.[engine.id] === undefined
                  ? (shape.perRow ?? [])
                  : (shape.perRow?.length ?? 0),
              narrowed,
            })
            .toEqual({
              ...name,
              scans: question.tablesOn?.[engine.id] ?? question.tables ?? 1,
              states: question.statesOn?.[engine.id] ?? question.states,
              perRow: question.perRowOn?.[engine.id]?.checks ?? [],
              narrowed: true,
            });
        }
        expect
          .soft({
            ...name,
            chars: result.chars,
            within:
              (result.chars ?? Infinity) <=
              (question.text?.[engine.id] ?? TEXT_BUDGET) * result.plainChars,
          })
          .toEqual({ ...name, chars: result.chars, within: true });
        if (!timed) continue;
        expect
          .soft({
            ...name,
            ratio: result.ratio,
            far: (result.ratio ?? Infinity) > aimOf(question, engine) * NOISE[result.clock],
          })
          .toEqual({ ...name, ratio: result.ratio, far: false });
      }
    }
  }, 1_800_000);

  it("grows the statement of a wall-clock time moved in a zone by a step for each move", () => {
    for (const engine of engines.filter(chosen)) {
      const sizes = [1, 3, 5].map((steps) => {
        const result = compiled(engine, movesOf("lt", steps));
        return result.ok ? result.request.text.length : undefined;
      });
      const [one, three, five] = sizes;
      if (engine.id === "redshift") {
        // Its planner may copy each move into each of its uses: refused past a size.
        expect({ engine: engine.name, five }).toEqual({ engine: engine.name, five: undefined });
        continue;
      }
      // A day and an hour more each time: the second pair adds no more than the first.
      const first = (three ?? Infinity) - (one ?? Infinity);
      const second = (five ?? Infinity) - (three ?? Infinity);
      expect
        .soft({ engine: engine.name, sizes, linear: second <= first * 1.1 })
        .toEqual({ engine: engine.name, sizes, linear: true });
    }
  });

  it.runIf(REPORTING)(
    "measures a statement against itself, for the noise",
    async () => {
      const question = BUDGETED.find((each) => each.name === "ratio of two sums") as Question;
      for (const engine of engines.filter(chosen)) {
        const plain = render(question.plain(engine.id), engine.dialect);
        const timing = await pairs(engine, plain, plain, PAIRS);
        measured.push({
          engine: engine.name,
          question: "same statement",
          clock: inProcess(engine) ? "cpu" : "wall",
          plainChars: plain.text.length,
          chars: plain.text.length,
          ...timing,
          load: loadAverage(),
        });
      }
    },
    1_800_000,
  );

  it.runIf(REPORTING)(
    "times a join on a double, a chain of operations, and chains of moved times, or refuses them",
    async () => {
      for (const engine of engines.filter(chosen)) {
        for (const question of REPORTED.filter(asked)) {
          const { measured: result } = await measure(engine, question, REPORTED_PAIRS);
          measured.push(result);
          expect({
            ...result,
            settled: result.ratio !== undefined || result.refused !== undefined,
          }).toEqual({ ...result, settled: true });
        }
      }
    },
    3_600_000,
  );
});
