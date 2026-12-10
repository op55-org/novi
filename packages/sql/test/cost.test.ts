import { writeFileSync } from "node:fs";
import type { ColumnInfo, Expr, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type SqlParam, tryCompile } from "../src/index.ts";
import { type Engine, openEngines } from "./engines.ts";
import { DATASOURCE, type EngineId, nativeTable, SCHEMAS } from "./fixtures.ts";

/**
 * What the rules about values ordinary tables do not hold (an infinity, not
 * a number, a double past the range, a date that names no day) cost the
 * questions ordinary tables are asked: on a million rows of ordinary values,
 * on every engine here, the statement Novi compiles takes no more than
 * `BUDGET` times the plain statement a person would write, and its text is
 * no more than `TEXT_BUDGET` times the plain text. Each is timed in turns
 * with the plain one, by the median of several runs after a warm run, and
 * timed again (up to `ATTEMPTS` in all) before the test fails, so a moment
 * of load on the machine does not fail it.
 *
 * With `NOVI_COST_REPORT` naming a file, every measurement is written to
 * it as JSON, and other questions (`REPORTED`) are timed for the record, in
 * fewer rounds, and held only to answering or being refused before they
 * run: a join on a double key, a chain of ten operations, and chains of
 * moved times in a zone, against the same moves in UTC. A chain of ten
 * moved times takes tens of seconds over a million rows on some engines.
 * With `NOVI_COST_ONLY` naming a pattern, only the questions whose name it
 * matches are timed, and with `NOVI_COST_ENGINES` (`mariadb,postgres`) only
 * those engines.
 */

const ROWS = 1_000_000;
/** The most a compiled statement may take, as a multiple of the plain one's time. */
const BUDGET = 1.15;
/** The most a compiled statement's text may be, as a multiple of the plain one's. */
const TEXT_BUDGET = 30;
const ROUNDS = 9;
const ATTEMPTS = 3;
/** Rounds of a reported question. */
const REPORTED_ROUNDS = 3;
const REPORT = process.env.NOVI_COST_REPORT;
const ONLY = process.env.NOVI_COST_ONLY;
const ENGINES = process.env.NOVI_COST_ENGINES?.split(",").filter((id) => id !== "");
/** Whether `engine` is timed in this run (`NOVI_COST_ENGINES`). */
const chosen = (engine: { id: string }): boolean =>
  ENGINES === undefined || ENGINES.length === 0 || ENGINES.includes(engine.id);
/** Whether `question` is timed in this run (`NOVI_COST_ONLY`). */
const asked = (question: { name: string }): boolean =>
  ONLY === undefined || ONLY === "" || new RegExp(ONLY).test(question.name);

interface Types {
  int: string;
  double: string;
  date: string;
  instant: string;
  text: string;
}

const TYPES: Record<EngineId, Types> = {
  sqlite: { int: "INTEGER", double: "REAL", date: "TEXT", instant: "TEXT", text: "TEXT" },
  duckdb: {
    int: "INTEGER",
    double: "DOUBLE",
    date: "DATE",
    instant: "TIMESTAMPTZ",
    text: "VARCHAR",
  },
  postgres: {
    int: "integer",
    double: "double precision",
    date: "date",
    instant: "timestamptz",
    text: "text",
  },
  redshift: {
    int: "integer",
    double: "double precision",
    date: "date",
    instant: "timestamptz",
    text: "varchar(20)",
  },
  clickhouse: {
    int: "Int32",
    double: "Float64",
    date: "Date",
    instant: "DateTime",
    text: "String",
  },
  mariadb: {
    int: "int",
    double: "double",
    date: "date",
    instant: "timestamp(3)",
    text: "varchar(20)",
  },
  mysql: {
    int: "int",
    double: "double",
    date: "date",
    instant: "timestamp(3)",
    text: "varchar(20)",
  },
  // InfluxDB's tables hold times only in `time`: days and instants are text.
  influxdb: { int: "Int64", double: "Float64", date: "Utf8", instant: "Utf8", text: "Utf8" },
};

const mysqlFamily = (engine: EngineId) => engine === "mariadb" || engine === "mysql";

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
  return Array.from({ length: ROWS }, (_, n): SqlParam[] => [
    n,
    (((n % 100000) * 7919) % 100000) / 100 + 0.5,
    (n % 100) + 1,
    day(n),
    new Date((START + n * 97) * 1000).toISOString(),
    `k${n % 50}`,
  ]);
}

/**
 * The million rows of `facts`: `x` ordinary doubles, `i` 1 to 100, `d` a
 * day of three years, `at` an instant 97 seconds after the one before from
 * 2020, `t` one of 50 texts.
 */
function load(engine: EngineId): string {
  const target = table(engine, "facts");
  const start = START;
  const columns = (n: string, cast: (sql: string) => string) =>
    `${n}, ${cast(`(((${n} % 100000) * 7919) % 100000)`)} / 100 + 0.5, ${n} % 100 + 1`;
  switch (engine) {
    case "sqlite":
      return `WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < ${ROWS - 1}) INSERT INTO ${target} SELECT ${columns("n", (sql) => `CAST(${sql} AS REAL)`)}, DATE('2020-01-01', '+' || (n % 1000) || ' days'), STRFTIME('%Y-%m-%dT%H:%M:%fZ', ${start} + n * 97, 'unixepoch'), 'k' || (n % 50) FROM seq`;
    case "duckdb":
      return `INSERT INTO ${target} SELECT ${columns("range", (sql) => `CAST(${sql} AS DOUBLE)`)}, DATE '2020-01-01' + CAST(range % 1000 AS INTEGER), TIMESTAMPTZ '2020-01-01 00:00:00+00' + to_seconds(range * 97), 'k' || (range % 50) FROM range(${ROWS})`;
    case "clickhouse":
      return `INSERT INTO ${target} SELECT ${columns("number", (sql) => `toFloat64(${sql})`)}, toDate('2020-01-01') + (number % 1000), toDateTime(${start} + number * 97), concat('k', toString(number % 50)) FROM numbers(${ROWS})`;
    case "mariadb":
    case "mysql":
      return `INSERT INTO ${target} SELECT ${columns("seq", (sql) => `CAST(${sql} AS DOUBLE)`)}, DATE '2020-01-01' + INTERVAL (seq % 1000) DAY, FROM_UNIXTIME(${start} + seq * 97), CONCAT('k', seq % 50) FROM \`${SCHEMAS[engine]}\`.seq_0_to_${ROWS - 1}`;
    default:
      return `INSERT INTO ${target} SELECT ${columns("n", (sql) => `CAST(${sql} AS double precision)`)}, DATE '2020-01-01' + (n % 1000), TIMESTAMPTZ '2020-01-01 00:00:00+00' + n * 97 * INTERVAL '1 second', 'k' || (n % 50) FROM generate_series(0, ${ROWS - 1}) AS seq(n)`;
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
      ],
    },
    {
      schema: SCHEMAS[engine],
      name: "keys",
      displayName: "Keys",
      columns: [column("k", "integer", types.int), column("w", "float", types.double)],
    },
  ];
}

interface Question {
  name: string;
  stage: Stage;
  /** The statement a person would write, as each engine reads it. */
  plain: (engine: EngineId) => string;
  /** The zone the question is asked in, where not UTC. */
  zone?: string;
}

const x = col("x");
const i = col("i");
const sum = (expr: Expr) => call("sum", [expr]);
const plainFrom = (engine: EngineId, select: string, rest = "") =>
  `SELECT ${select} FROM ${table(engine, "facts")}${rest}`;
const double = (engine: EngineId, value: string) =>
  `CAST(${value} AS ${engine === "clickhouse" ? "Float64" : mysqlFamily(engine) || engine === "influxdb" ? "DOUBLE" : TYPES[engine].double})`;
const date = (engine: EngineId, day: string) =>
  engine === "sqlite" ? `'${day}'` : engine === "clickhouse" ? `toDate('${day}')` : `DATE '${day}'`;
/** A join of `keys` on `on`; its schema is each engine's (`compiled`). */
const join = (on: Expr): Stage["joins"] => [
  { alias: "k", source: { type: "table", schema: null, table: "keys" }, strategy: "inner", on },
];
const joined = (engine: EngineId, select: string, on: string) =>
  `SELECT ${select} FROM ${table(engine, "facts")} AS f JOIN ${table(engine, "keys")} AS k ON ${on}`;

/** The budgeted questions: the four of the budget, a sum for each group, and ordinary questions on dates, text, and joins. */
const BUDGETED: Question[] = [
  {
    name: "ratio of two sums",
    stage: {
      aggregations: [{ name: "v", expr: call("/", [sum(x), sum(call("+", [x, lit(1)]))]) }],
    },
    plain: (engine) => plainFrom(engine, "SUM(x) / SUM(x + 1)"),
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
    plain: (engine) => plainFrom(engine, "(SUM(x) - SUM(x / 1.1)) / SUM(x)"),
  },
  {
    name: "growth",
    stage: {
      aggregations: [
        { name: "v", expr: call("-", [call("/", [sum(x), sum(call("+", [x, lit(1)]))]), lit(1)]) },
      ],
    },
    plain: (engine) => plainFrom(engine, "SUM(x) / SUM(x + 1) - 1"),
  },
  {
    name: "weighted average",
    stage: { aggregations: [{ name: "v", expr: call("/", [sum(call("*", [x, i])), sum(i)]) }] },
    plain: (engine) => plainFrom(engine, `SUM(x * i) / ${double(engine, "SUM(i)")}`),
  },
  {
    name: "grouped sum",
    stage: { breakouts: [{ name: "g", expr: i }], aggregations: [{ name: "s", expr: sum(x) }] },
    plain: (engine) => plainFrom(engine, "i, SUM(x)", " GROUP BY i ORDER BY i"),
  },
  {
    name: "count by day",
    stage: {
      breakouts: [{ name: "day", expr: call("time-bucket", [col("d")], { unit: "day" }) }],
      aggregations: [{ name: "n", expr: call("count", []) }],
    },
    plain: (engine) => plainFrom(engine, "d, COUNT(*)", " GROUP BY d ORDER BY d"),
  },
  {
    name: "sum by text",
    stage: {
      breakouts: [{ name: "g", expr: col("t") }],
      aggregations: [{ name: "s", expr: sum(x) }],
    },
    plain: (engine) => plainFrom(engine, "t, SUM(x)", " GROUP BY t ORDER BY t"),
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
        "COUNT(*)",
        ` WHERE d >= ${date(engine, "2021-03-01")} AND d <= ${date(engine, "2021-03-03")}`,
      ),
  },
  {
    name: "join on an integer",
    stage: {
      joins: join(call("=", [i, col("k", { join: "k" })])),
      aggregations: [{ name: "s", expr: sum(col("w", { join: "k" })) }],
    },
    plain: (engine) => joined(engine, "SUM(k.w)", "f.i = k.k"),
  },
];

/** `at` moved `steps` times, by a day and an hour in turn. */
function moved(steps: number): Expr {
  let expr: Expr = col("at");
  for (let step = 0; step < steps; step++) {
    expr = call("time-add", [expr, lit(1)], { unit: step % 2 === 0 ? "day" : "hour" });
  }
  return expr;
}

/** The latest `at` moved by `days` and `hours` in UTC, as each engine writes it. */
function plainMoved(engine: EngineId, days: number, hours: number): string {
  switch (engine) {
    case "sqlite":
      return plainFrom(
        engine,
        `MAX(STRFTIME('%Y-%m-%dT%H:%M:%fZ', "at", '+${days} days', '+${hours} hours'))`,
      );
    case "duckdb":
      // \`AT\` is a keyword in DuckDB.
      return plainFrom(engine, `MAX("at" + INTERVAL '${days} days' + INTERVAL '${hours} hours')`);
    case "clickhouse":
      return plainFrom(engine, `max(addHours(addDays(\`at\`, ${days}), ${hours}))`);
    case "mariadb":
    case "mysql":
      return plainFrom(engine, `MAX(\`at\` + INTERVAL ${days} DAY + INTERVAL ${hours} HOUR)`);
    case "influxdb":
      // Its instants are text.
      return plainFrom(
        engine,
        `MAX(CAST("at" AS TIMESTAMP) + INTERVAL '${days} days ${hours} hours')`,
      );
    default:
      return plainFrom(engine, `MAX("at" + INTERVAL '${days} days ${hours} hours')`);
  }
}

/** Ten operations on each row, a product and a sum in turn. */
function chained(): { expr: Expr; plain: string } {
  let expr: Expr = x;
  let plain = "x";
  for (let step = 0; step < 10; step++) {
    expr = step % 2 === 0 ? call("*", [expr, lit(1.01)]) : call("+", [expr, lit(1)]);
    plain = step % 2 === 0 ? `(${plain} * 1.01)` : `(${plain} + 1)`;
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
    plain: (engine) => joined(engine, "COUNT(*)", "f.x = k.w"),
  },
  {
    name: "ten operations",
    stage: { aggregations: [{ name: "s", expr: sum(chained().expr) }] },
    plain: (engine) => plainFrom(engine, `SUM(${chained().plain})`),
  },
  ...[1, 2, 3, 5, 10].map(
    (steps): Question => ({
      name: `${steps} moved times`,
      stage: { aggregations: [{ name: "m", expr: call("max", [moved(steps)]) }] },
      plain: (engine) => plainMoved(engine, Math.ceil(steps / 2), Math.floor(steps / 2)),
      zone: "America/New_York",
    }),
  ),
];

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
      ],
      [],
    );
    if (engine.append !== undefined) await engine.append("facts", loadRows());
    else await engine.raw(load(engine.id), []);
    // ClickHouse's tables are ordered by their first column, and take no index;
    // InfluxDB's are sorted by time.
    if (engine.id !== "clickhouse" && engine.id !== "influxdb") {
      await engine.raw(`CREATE INDEX facts_d ON ${table(engine.id, "facts")} (d)`, []);
    }
    await engine.create(
      "keys",
      [
        ["k", types.int],
        ["w", types.double],
      ],
      Array.from({ length: 100 }, (_, index): SqlParam[] => [index + 1, index + 1.5]),
    );
  }
}, 600_000);
afterAll(async () => {
  for (const engine of engines) {
    // An engine whose SQL cannot write drops its tables as it closes.
    if (chosen(engine) && engine.append === undefined) {
      await engine.raw(`DROP TABLE ${table(engine.id, "facts")}`, []);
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
    source: { type: "table", schema, table: "facts" },
    stages: [joins === undefined ? question.stage : { ...question.stage, joins }],
  };
  const resolved = resolve(query, metadataFrom(relations(engine.id)));
  expect(resolved.diagnostics).toEqual([]);
  return tryCompile(resolved, engine.dialect, {
    reportTimeZone: question.zone ?? "UTC",
    sourceTimeZone: "UTC",
    weekStart: 1,
  });
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
};

async function timed(run: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await run();
  return performance.now() - start;
}

/** The median times of `plain` and `compiled`, run in turns after a warm run of each. */
async function race(
  plain: () => Promise<unknown>,
  compiledRun: () => Promise<unknown>,
  rounds: number,
): Promise<{ plain: number; compiled: number }> {
  await plain();
  await compiledRun();
  const plainTimes: number[] = [];
  const compiledTimes: number[] = [];
  for (let round = 0; round < rounds; round++) {
    plainTimes.push(await timed(plain));
    compiledTimes.push(await timed(compiledRun));
  }
  return { plain: median(plainTimes), compiled: median(compiledTimes) };
}

interface Measured {
  engine: EngineId;
  question: string;
  plainChars: number;
  /** Absent where the question is refused before it runs. */
  chars?: number;
  plainMs?: number;
  compiledMs?: number;
  ratio?: number;
  /** Why the question is refused before it runs. */
  refused?: string;
}

/** Times `question` on `engine` against its plain statement, in up to `attempts` races of `rounds`. */
async function measure(
  engine: Engine,
  question: Question,
  attempts: number,
  rounds: number,
): Promise<Measured> {
  const plain = question.plain(engine.id);
  const base = { engine: engine.id, question: question.name, plainChars: plain.length };
  const result = compiled(engine, question);
  if (!result.ok) {
    return { ...base, refused: result.diagnostics.map((d) => d.message).join(" ") };
  }
  const request = result.request;
  let best: { plain: number; compiled: number } | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const times = await race(
      () => engine.raw(plain, []),
      () => engine.raw(request.text, request.params, request.kinds),
      rounds,
    );
    if (best === undefined || times.compiled / times.plain < best.compiled / best.plain) {
      best = times;
    }
    if (best.compiled / best.plain <= BUDGET) break;
  }
  const times = best ?? { plain: Number.NaN, compiled: Number.NaN };
  return {
    ...base,
    chars: request.text.length,
    plainMs: Number(times.plain.toFixed(2)),
    compiledMs: Number(times.compiled.toFixed(2)),
    ratio: Number((times.compiled / times.plain).toFixed(3)),
  };
}

/** What the run measured, written at the end where `NOVI_COST_REPORT` names a file. */
const measured: Measured[] = [];
afterAll(() => {
  if (REPORT !== undefined && REPORT !== "")
    writeFileSync(REPORT, JSON.stringify(measured, null, 1));
});

describe("what the rules about values ordinary tables do not hold cost", () => {
  it(`keeps each budgeted question within ${BUDGET} times the plain statement's time`, async () => {
    for (const engine of engines.filter(chosen)) {
      for (const question of BUDGETED.filter(asked)) {
        const result = await measure(engine, question, ATTEMPTS, ROUNDS);
        measured.push(result);
        expect
          .soft({
            ...result,
            within: result.ratio !== undefined && result.ratio <= BUDGET,
            text: result.chars !== undefined && result.chars <= TEXT_BUDGET * result.plainChars,
          })
          .toEqual({ ...result, within: true, text: true });
      }
    }
  }, 1_200_000);

  it.runIf(REPORT !== undefined && REPORT !== "")(
    "times a join on a double, a chain of operations, and chains of moved times, or refuses them",
    async () => {
      for (const engine of engines.filter(chosen)) {
        for (const question of REPORTED.filter(asked)) {
          const result = await measure(engine, question, 1, REPORTED_ROUNDS);
          measured.push(result);
          expect({
            ...result,
            settled: result.ratio !== undefined || result.refused !== undefined,
          }).toEqual({
            ...result,
            settled: true,
          });
        }
      }
    },
    3_600_000,
  );
});
