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
import { isLacking, type QuestionCost, storedNonFinite } from "./engines/descriptor.ts";
import {
  type Engine,
  type EngineDescriptor,
  forEachDialect,
  forEachEngine,
  insertNumbers,
} from "./engines.ts";
import { DATASOURCE, nativeTable } from "./fixtures.ts";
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
 * plain statement's; where a question
 * filters on a time, that a range of the stored column chooses what the
 * engine reads (`narrows`); and the statement of a wall-clock time moved
 * in a zone growing by a step for each move.
 *
 * Measured and reported: the time of the compiled statement against the
 * plain statement a person would write, with the same bound parameters
 * (written with the dialect's own `param`), so the two differ only by the
 * checks; for a moved time, against the same moves with no zone. They run
 * in interleaved pairs, each first every other pair, timed by this
 * process's processor time where the engine runs in it (`Engine.inProcess`)
 * and by the clock where it is a server; the ratio is the median of the
 * pairs' ratios, and its spread their quartiles. Each question aims at a
 * ratio, `BUDGET` unless the engine's descriptor names its own. A time is
 * past its limit only over its aim times `NOISE`, and fails the suite only
 * where it is past it in each of `ROUNDS` rounds of `PAIRS` pairs: a
 * statement that costs more costs it in every round, and a machine busy
 * with something else does not hold one statement back and not the other
 * round after round. With a dozen other processes on the machine (load
 * average 20 to 100), the median ratio of a statement against itself over
 * `REPORT_PAIRS` pairs (`NOVI_COST_REPORT` measures it as `same
 * statement`) stays within 0.9 to 1.1 by processor time and 0.85 to 1.2 by
 * the clock, with single pairs from 0.6 to 2.7.
 *
 * With `NOVI_COST_REPORT` naming a file, every measurement is written to it
 * as JSON and printed as a table, and other questions (`REPORTED`) are
 * timed for the record and held only to answering or being refused before
 * they run: a join on a double, a chain of ten operations, chains of moves
 * of an instant and of a wall-clock time. With `NOVI_COST_ONLY` naming a
 * pattern, only the questions whose name it matches are timed, and with
 * `NOVI_COST_ENGINES` (`mariadb,postgres`) only those engines.
 *
 * Where an engine differs from what a question is held to (a plan that
 * reads more by design, an aim of its own, a question it refuses), its
 * descriptor says so with why (`differences.costs`, by the question's
 * name); what follows from what it keeps (an index, a table in a key's
 * order, values that are not finite) is worked out here from the
 * descriptor.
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
/** Interleaved pairs of a budgeted question in a round, after a warm run of each. */
const PAIRS = 3;
/** Rounds a time is past its limit in before it fails the suite. */
const ROUNDS = 5;
/** Pairs of a budgeted question in a run that writes a report. */
const REPORT_PAIRS = 11;
/** Pairs of a question timed only for the record. */
const REPORTED_PAIRS = 5;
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

/** How `engine` differs from what the test holds `question` to (`differences.costs`). */
const costOf = (engine: Engine, question: { name: string }): QuestionCost | undefined =>
  engine.descriptor.differences.costs?.[question.name];

/** The ratio `question` aims at on `engine`: its descriptor's, by instance where it says, or `BUDGET`. */
function aimOf(question: Question, engine: Engine): number {
  const aim = costOf(engine, question)?.aim;
  if (aim === undefined) return BUDGET;
  return typeof aim === "number" ? aim : (aim[engine.name] ?? BUDGET);
}

/** The first instant of `facts`, in epoch seconds: 2020-01-01. */
const START = 1_577_836_800;
/** Its day, in days from 1970-01-01. */
const FIRST_DAY = START / 86_400;

/**
 * Row `n` of `facts`, as values, for an engine whose SQL cannot insert
 * (`Engine.append`): what `load` writes in SQL.
 */
function factsRow(n: number): SqlParam[] {
  const at = new Date((START + n * 97) * 1000).toISOString();
  const day = new Date((FIRST_DAY + (n % 1000)) * 86_400_000).toISOString().slice(0, 10);
  return [
    n,
    (((n % 100000) * 7919) % 100000) / 100 + 0.5,
    (n % 100) + 1,
    day,
    at,
    String(n % 50),
    `${at.slice(0, 10)} ${at.slice(11, 19)}`,
  ];
}

/**
 * `facts`, a million rows: `x` ordinary doubles, `i` 1 to 100, `d` a day of
 * three years, `at` an instant 97 seconds after the one before from 2020,
 * `t` the text of one of 50 numbers, and `lt` the reading of UTC's clock at
 * `at`, stored without a zone; with an index of `d` and of `at` where the
 * engine keeps one (`rangeIndex`), made before the rows.
 */
async function createFacts(engine: Engine): Promise<void> {
  const { types, rangeIndex, asDouble, asText, times } = engine.descriptor;
  await engine.create(
    "facts",
    [
      ["id", types.integer],
      ["x", types.double],
      ["i", types.integer],
      ["d", types.date],
      ["at", types.commonInstant],
      ["t", types.shortText],
      ["lt", types.local],
    ],
    [],
  );
  if (!isLacking(rangeIndex)) {
    for (const column of ["d", "at"]) {
      await engine.raw(rangeIndex(nativeTable(engine, "facts"), `facts_${column}`, column), []);
    }
  }
  const moment = (n: string) => `(${START} + ${n} * 97)`;
  await insertNumbers(
    engine,
    "facts",
    { from: 0, to: ROWS - 1 },
    (n) => [
      n,
      `${asDouble(`(((${n} % 100000) * 7919) % 100000)`)} / 100 + 0.5`,
      `${n} % 100 + 1`,
      times.date(`(${FIRST_DAY} + ${n} % 1000)`),
      times.instant(moment(n)),
      asText(`${n} % 50`),
      times.local(moment(n)),
    ],
    factsRow,
  );
}

/** Rows of `kept`. */
const KEPT_ROWS = 200_000;

/**
 * Where the engine keeps `kept` in the order of `x` and stores values that
 * are not finite: a double's first rows are read as two branches, its
 * finite values in the stored order and the others apart.
 */
const branches = (descriptor: EngineDescriptor): boolean =>
  !isLacking(descriptor.orderedTable) && storedNonFinite(descriptor).length > 0;

/**
 * Where, besides, `x` is the table's key, not a sort key: the first groups
 * are read through the key, once for each end of their range.
 */
const keyedBranches = (descriptor: EngineDescriptor): boolean =>
  branches(descriptor) && descriptor.differences.keyless === undefined;

/** Why a range of `x` does not choose what the engine reads of `kept`, where it does not. */
function keptUnnarrowed(descriptor: EngineDescriptor): string | undefined {
  if (isLacking(descriptor.orderedTable)) return descriptor.orderedTable.lacking;
  if (storedNonFinite(descriptor).length === 0) {
    return "it stores nothing that is not finite: its key is read in order, with no range";
  }
  return undefined;
}

/**
 * `kept`: `x` a distinct double in each row, and on an engine that stores
 * them, the infinities and not a number, which are missing and sort last.
 * Where the engine can keep it, the table is kept in `x`'s order
 * (`orderedTable`).
 */
async function createKept(engine: Engine): Promise<void> {
  const { types, orderedTable, statistics } = engine.descriptor;
  const name = nativeTable(engine, "kept");
  const columns: [string, string][] = [
    ["x", types.double],
    ["i", types.integer],
  ];
  if (isLacking(orderedTable)) await engine.create("kept", columns, []);
  else await engine.raw(orderedTable(name, columns), []);
  await insertNumbers(
    engine,
    "kept",
    { from: 0, to: KEPT_ROWS - 1 },
    (n) => [`${n} * 1.5 + 0.25`, `${n} % 100`],
    (n) => [n * 1.5 + 0.25, n % 100],
  );
  for (const value of storedNonFinite(engine.descriptor)) {
    await engine.raw(`INSERT INTO ${name} VALUES (${value}, 0)`, []);
  }
  if (statistics !== undefined) await engine.raw(statistics(name), []);
}

/** The test tables as the engine's driver reports them. */
function relations(descriptor: EngineDescriptor): RelationInfo[] {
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
  const { types, schema } = descriptor;
  const ordered = !isLacking(descriptor.orderedTable);
  const keyless = descriptor.differences.keyless !== undefined;
  return [
    {
      schema,
      name: "facts",
      displayName: "Facts",
      columns: [
        column("id", "integer", types.integer),
        column("x", "float", types.double),
        column("i", "integer", types.integer),
        column("d", "date", types.date, "date"),
        column("at", "datetime", types.commonInstant, "instant"),
        column("t", "string", types.shortText),
        column("lt", "datetime", types.local, "local"),
      ],
    },
    {
      schema,
      name: "keys",
      displayName: "Keys",
      columns: [column("k", "integer", types.integer), column("w", "float", types.double)],
    },
    {
      schema,
      name: "kept",
      displayName: "Kept",
      columns: [
        { ...column("x", "float", types.double), primaryKey: ordered && !keyless },
        column("i", "integer", types.integer),
      ],
      sortKey: ordered && keyless ? ["x"] : [],
    },
  ];
}

interface Question {
  name: string;
  stage: Stage;
  /** The statement a person would write, with the same bound parameters. */
  plain: (engine: Engine) => Sql;
  /** The table it reads first, where not `facts`. */
  source?: "kept";
  /** The tables it reads: one where not given, or as what the engine keeps decides. */
  tables?: number | ((descriptor: EngineDescriptor) => number);
  /** The aggregate states the plain statement keeps, or as what the engine keeps decides. */
  states: number | ((descriptor: EngineDescriptor) => number);
  /** The zone the question is asked in, where not UTC. */
  zone?: string;
  /** Whether a run takes seconds, and its ratio is far above the noise: a report too times it in `PAIRS`. */
  slow?: true;
  /**
   * The column whose range must choose what the engine reads, where the
   * plan says (`PlanShape.narrowed`), unless `unless` gives why not for
   * what the engine keeps.
   */
  narrows?: { column: string; unless: (descriptor: EngineDescriptor) => string | undefined };
}

/** A number of the question's, or as what the engine keeps decides. */
const decided = (
  value: number | ((descriptor: EngineDescriptor) => number),
  descriptor: EngineDescriptor,
): number => (typeof value === "number" ? value : value(descriptor));

const x = col("x");
const i = col("i");
const sum = (expr: Expr) => call("sum", [expr]);
/** `facts`, or another table, as the engine names it. */
const named = (engine: Engine, name: string): Sql => raw(nativeTable(engine, name));
const [X, I, D, T] = ["x", "i", "d", "t"].map(ident) as [Sql, Sql, Sql, Sql];
const plainFrom = (engine: Engine, select: Sql, rest: Sql = raw("")) =>
  sql`SELECT ${select} FROM ${named(engine, "facts")}${rest}`;
/** A column of a plain statement as the engine quotes it, in SQL text. */
const quoted = (engine: Engine, name: string): string => engine.dialect.quoteIdentifier(name);
const one = () => param(1, "integer");
/** A join of `keys` on `on`; its schema is each engine's (`compiled`). */
const join = (on: Expr): Stage["joins"] => [
  { alias: "k", source: { type: "table", schema: null, table: "keys" }, strategy: "inner", on },
];
const joined = (engine: Engine, select: Sql, on: Sql) =>
  sql`SELECT ${select} FROM ${named(engine, "facts")} AS f JOIN ${named(engine, "keys")} AS k ON ${on}`;

/** The name of the budgeted question of a wall-clock time moved `steps` times. */
const movedName = (steps: number): string =>
  `a wall-clock time moved ${steps === 1 ? "a day" : `${steps} times`}`;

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
      plainFrom(
        engine,
        sql`SUM(${X} * ${I}) / ${raw(engine.descriptor.asDouble(`SUM(${quoted(engine, "i")})`))}`,
      ),
    states: 2,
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
      const at = raw(engine.descriptor.times.read(quoted(engine, "at")));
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
      unless: (descriptor) =>
        isLacking(descriptor.rangeIndex) ? descriptor.rangeIndex.lacking : undefined,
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
    tables: (descriptor) => (branches(descriptor) ? 2 : 1),
    narrows: { column: "x", unless: keptUnnarrowed },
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
    // Where it stores what is not finite: the key read for each end of the
    // first groups' range, then each branch; the least and the greatest of
    // the first 100 values, found once.
    tables: (descriptor) => (keyedBranches(descriptor) ? 4 : 1),
    states: (descriptor) => (keyedBranches(descriptor) ? 3 : 1),
    narrows: { column: "x", unless: keptUnnarrowed },
  },
  // What a wall-clock time moved in a named zone is held to, against the same
  // moves of the stored reading with no zone: one move, and five (a day and
  // an hour in turn). Each engine's aim is what it reached, a little over, in
  // its descriptor with why; `docs/architecture.md`, "What the rules cost",
  // has the numbers.
  ...[1, 5].map(
    (steps): Question => ({
      name: movedName(steps),
      stage: { aggregations: [{ name: "m", expr: call("max", [moved(steps, "lt")]) }] },
      plain: (engine) => plainMoved(engine, Math.ceil(steps / 2), Math.floor(steps / 2), "lt"),
      states: 1,
      zone: "America/New_York",
      slow: true,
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

/** The latest `column` moved by `days` and `hours` with no zone, as the engine's SQL writes it. */
function plainMoved(engine: Engine, days: number, hours: number, column = "at"): Sql {
  return plainFrom(
    engine,
    sql`MAX(${raw(engine.descriptor.times.add(quoted(engine, column), days, hours))})`,
  );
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

/** The question compiled for `engine`, or why it is refused. */
function compiled(engine: Engine, question: Question) {
  const schema = engine.descriptor.schema;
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
  const resolved = resolve(query, metadataFrom(relations(engine.descriptor)));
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
  if (engine.inProcess) {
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

/**
 * `question` on `engine`: its plan's shape, its text, and its time against
 * the plain statement in `count` pairs; while the ratio is past `limit`, in
 * as many again, up to `ROUNDS` times, and the least of them.
 */
async function measure(
  engine: Engine,
  question: Question,
  count: number,
  { timed = true, limit = Number.POSITIVE_INFINITY } = {},
): Promise<{ shape?: PlanShape; measured: Measured }> {
  const plain = render(question.plain(engine), engine.dialect);
  const clock = engine.inProcess ? ("cpu" as const) : ("wall" as const);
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
  let timing = await pairs(engine, plain, request, count);
  for (let round = 1; round < ROUNDS && timing.ratio > limit; round++) {
    const again = await pairs(engine, plain, request, count);
    if (again.ratio < timing.ratio) timing = again;
  }
  return {
    shape,
    measured: { ...base, chars: request.text.length, ...timing, load: loadAverage() },
  };
}

/** Why the questions timed for the record are skipped. */
const UNREPORTED = "Timed for the record only where NOVI_COST_REPORT names a file";

forEachDialect((descriptor) => {
  describe("the cost test's differences", () => {
    it("name only budgeted questions and the engine's instances, each with why", () => {
      const questions = new Set(BUDGETED.map((question) => question.name));
      const instances = new Set(descriptor.instances.map((instance) => instance.name));
      for (const [name, cost] of Object.entries(descriptor.differences.costs ?? {})) {
        const aims = typeof cost.aim === "object" ? Object.keys(cost.aim) : [];
        expect({
          name,
          asked: questions.has(name),
          why: cost.why !== "",
          instances: aims.filter((each) => !instances.has(each)),
        }).toEqual({ name, asked: true, why: true, instances: [] });
      }
    });
  });
});

/** Why a case is skipped on an engine `NOVI_COST_ENGINES` leaves out. */
const LEFT_OUT = "NOVI_COST_ENGINES leaves the engine out";

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines.filter(chosen)) {
      const { types } = engine.descriptor;
      await createFacts(engine);
      await engine.create(
        "keys",
        [
          ["k", types.integer],
          ["w", types.double],
        ],
        Array.from({ length: 100 }, (_, index): SqlParam[] => [index + 1, index + 1.5]),
      );
      await createKept(engine);
    }
  }, 600_000);
  afterAll(async () => {
    // An engine whose SQL cannot write drops its tables as it closes.
    for (const engine of engines.filter(chosen)) {
      if (engine.append !== undefined) continue;
      await engine.raw(`DROP TABLE ${nativeTable(engine, "facts")}`, []);
      await engine.raw(`DROP TABLE ${nativeTable(engine, "kept")}`, []);
    }
  });

  describe("what the rules about values ordinary tables do not hold cost", () => {
    it("keeps each budgeted question's plan the plain statement's, its text in budget, and its time far from the plain one's", async (context) => {
      for (const engine of engines) {
        if (!chosen(engine)) {
          context.skip(LEFT_OUT);
          return;
        }
        const { descriptor } = engine;
        for (const question of BUDGETED.filter(asked)) {
          const cost = costOf(engine, question);
          const timed = REPORTING || cost?.untimed === undefined;
          const limit = aimOf(question, engine) * NOISE[engine.inProcess ? "cpu" : "wall"];
          const { shape, measured: result } = await measure(
            engine,
            question,
            REPORTING && question.slow === undefined ? REPORT_PAIRS : PAIRS,
            { timed, limit },
          );
          measured.push({ ...result, aim: aimOf(question, engine) });
          const name = { engine: engine.name, question: question.name };
          const refusal = cost?.refused;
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
              cost?.unnarrowed !== undefined ||
              narrows.unless(descriptor) !== undefined ||
              shape.narrowed?.includes(narrows.column) !== false;
            const states = cost?.states ?? decided(question.states, descriptor);
            expect
              .soft({
                ...name,
                scans: shape.scans,
                states: shape.states ?? states,
                perRow:
                  cost?.perRow === undefined ? (shape.perRow ?? []) : (shape.perRow?.length ?? 0),
                narrowed,
              })
              .toEqual({
                ...name,
                scans: cost?.tables ?? decided(question.tables ?? 1, descriptor),
                states,
                perRow: cost?.perRow ?? [],
                narrowed: true,
              });
          }
          expect
            .soft({
              ...name,
              chars: result.chars,
              within: (result.chars ?? Infinity) <= (cost?.text ?? TEXT_BUDGET) * result.plainChars,
            })
            .toEqual({ ...name, chars: result.chars, within: true });
          if (!timed) continue;
          expect
            .soft({
              ...name,
              ratio: result.ratio,
              far: (result.ratio ?? Infinity) > limit,
            })
            .toEqual({ ...name, ratio: result.ratio, far: false });
        }
      }
    }, 1_800_000);

    it("grows the statement of a wall-clock time moved in a zone by a step for each move", (context) => {
      for (const engine of engines) {
        if (!chosen(engine)) {
          context.skip(LEFT_OUT);
          return;
        }
        const sizes = [1, 3, 5].map((steps) => {
          const result = compiled(engine, movesOf("lt", steps));
          return result.ok ? result.request.text.length : undefined;
        });
        const [one, three, five] = sizes;
        if (costOf(engine, { name: movedName(5) })?.refused !== undefined) {
          // Refused past a size, as its descriptor says.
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

    it("measures a statement against itself, for the noise", async (context) => {
      if (!REPORTING) {
        context.skip(UNREPORTED);
        return;
      }
      const question = BUDGETED.find((each) => each.name === "ratio of two sums") as Question;
      for (const engine of engines) {
        if (!chosen(engine)) {
          context.skip(LEFT_OUT);
          return;
        }
        const plain = render(question.plain(engine), engine.dialect);
        const timing = await pairs(engine, plain, plain, REPORT_PAIRS);
        measured.push({
          engine: engine.name,
          question: "same statement",
          clock: engine.inProcess ? "cpu" : "wall",
          plainChars: plain.text.length,
          chars: plain.text.length,
          ...timing,
          load: loadAverage(),
        });
      }
    }, 1_800_000);

    it("times a join on a double, a chain of operations, and chains of moved times, or refuses them", async (context) => {
      if (!REPORTING) {
        context.skip(UNREPORTED);
        return;
      }
      for (const engine of engines) {
        if (!chosen(engine)) {
          context.skip(LEFT_OUT);
          return;
        }
        for (const question of REPORTED.filter(asked)) {
          const { measured: result } = await measure(engine, question, REPORTED_PAIRS);
          measured.push(result);
          expect({
            ...result,
            settled: result.ratio !== undefined || result.refused !== undefined,
          }).toEqual({ ...result, settled: true });
        }
      }
    }, 3_600_000);
  });
});
