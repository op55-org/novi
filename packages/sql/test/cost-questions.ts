import type { Expr, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { expect } from "vitest";
import { limited } from "../src/compile/window.ts";
import {
  ident,
  type ParamKind,
  param,
  raw,
  type Sql,
  type SqlParam,
  sql,
  tryCompile,
} from "../src/index.ts";
import { isLacking, type QuestionCost, storedNonFinite } from "./engines/descriptor.ts";
import { type Engine, type EngineDescriptor, insertNumbers } from "./engines.ts";
import { DATASOURCE, describedColumn, nativeTable } from "./fixtures.ts";

/**
 * Questions ordinary tables are asked, each beside the statement a person
 * would write for it, over tables of ordinary values: what the rules about
 * values such tables do not hold (an infinity, not a number, a double past
 * the range, a date that names no day), and a time moved in a named zone,
 * add to a statement. `cost.test.ts` holds what they add to its plan and
 * its text; `measure/cost.measure.ts` times it.
 *
 * Where an engine differs from what a question is held to (a plan that
 * reads more by design, a question it refuses), its descriptor says so with
 * why (`differences.costs`, by the question's name); what follows from what
 * it keeps (an index, a table in a key's order, values that are not finite)
 * is worked out here from the descriptor.
 */

/** How `engine` differs from what `question` is held to (`differences.costs`). */
export const costOf = (engine: Engine, question: { name: string }): QuestionCost | undefined =>
  engine.descriptor.differences.costs?.[question.name];

/** How many rows the tables are given. */
export interface Sizes {
  facts: number;
  kept: number;
}

/** The first instant of `facts`, in epoch seconds: 2020-01-01. */
const START = 1_577_836_800;
/** Its day, in days from 1970-01-01. */
const FIRST_DAY = START / 86_400;
/** The seconds `facts` runs over, some three years, whatever its rows. */
const SPAN = 97_000_000;

/**
 * Row `n` of `facts`, as values, for an engine whose SQL cannot insert
 * (`Engine.append`): what `load` writes in SQL.
 */
function factsRow(n: number, step: number): SqlParam[] {
  const at = new Date((START + n * step) * 1000).toISOString();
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
 * `facts`: `x` ordinary doubles, `i` 1 to 100, `d` a day of three years,
 * `at` an instant some seconds after the one before, over the same years,
 * `t` the text of one of 50 numbers, and `lt` the reading of UTC's clock at
 * `at`, stored without a zone; with an index of `d` and of `at` where the
 * engine keeps one (`rangeIndex`), made before the rows.
 */
async function createFacts(engine: Engine, rows: number): Promise<void> {
  const step = Math.floor(SPAN / rows);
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
  const moment = (n: string) => `(${START} + ${n} * ${step})`;
  await insertNumbers(
    engine,
    "facts",
    { from: 0, to: rows - 1 },
    (n) => [
      n,
      `${asDouble(`(((${n} % 100000) * 7919) % 100000)`)} / 100 + 0.5`,
      `${n} % 100 + 1`,
      times.date(`(${FIRST_DAY} + ${n} % 1000)`),
      times.instant(moment(n)),
      asText(`${n} % 50`),
      times.local(moment(n)),
    ],
    (n) => factsRow(n, step),
  );
}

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
async function createKept(engine: Engine, rows: number): Promise<void> {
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
    { from: 0, to: rows - 1 },
    (n) => [`${n} * 1.5 + 0.25`, `${n} % 100`],
    (n) => [n * 1.5 + 0.25, n % 100],
  );
  for (const value of storedNonFinite(engine.descriptor)) {
    await engine.raw(`INSERT INTO ${name} VALUES (${value}, 0)`, []);
  }
  if (statistics !== undefined) await engine.raw(statistics(name), []);
}

/** Makes the tables in an engine just opened. */
export async function createTables(engine: Engine, sizes: Sizes): Promise<void> {
  const { types } = engine.descriptor;
  await createFacts(engine, sizes.facts);
  await engine.create(
    "keys",
    [
      ["k", types.integer],
      ["w", types.double],
    ],
    Array.from({ length: 100 }, (_, index): SqlParam[] => [index + 1, index + 1.5]),
  );
  await createKept(engine, sizes.kept);
}

/** The test tables as the engine's driver reports them. */
function relations(descriptor: EngineDescriptor): RelationInfo[] {
  const { types, schema } = descriptor;
  const ordered = !isLacking(descriptor.orderedTable);
  const keyless = descriptor.differences.keyless !== undefined;
  return [
    {
      schema,
      name: "facts",
      displayName: "Facts",
      columns: [
        describedColumn("id", "integer", types.integer),
        describedColumn("x", "float", types.double),
        describedColumn("i", "integer", types.integer),
        describedColumn("d", "date", types.date, "date"),
        describedColumn("at", "datetime", types.commonInstant, "instant"),
        describedColumn("t", "string", types.shortText),
        describedColumn("lt", "datetime", types.local, "local"),
      ],
    },
    {
      schema,
      name: "keys",
      displayName: "Keys",
      columns: [
        describedColumn("k", "integer", types.integer),
        describedColumn("w", "float", types.double),
      ],
    },
    {
      schema,
      name: "kept",
      displayName: "Kept",
      columns: [
        describedColumn("x", "float", types.double, null, ordered && !keyless),
        describedColumn("i", "integer", types.integer),
      ],
      sortKey: ordered && keyless ? ["x"] : [],
    },
  ];
}

export interface Question {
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
  /** Whether a run takes seconds: it is timed in fewer pairs. */
  slow?: true;
  /**
   * The column whose range must choose what the engine reads, where the
   * plan says (`PlanShape.narrowed`), unless `unless` gives why not for
   * what the engine keeps.
   */
  narrows?: { column: string; unless: (descriptor: EngineDescriptor) => string | undefined };
}

/** A number of the question's, or as what the engine keeps decides. */
export const decided = (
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
export const movedName = (steps: number): string =>
  `a wall-clock time moved ${steps === 1 ? "a day" : `${steps} times`}`;

/** The questions held to a budget: four formulas of aggregates, a sum for each group, and ordinary questions on dates, text, and joins. */
export const BUDGETED: Question[] = [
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
      limited(
        engine.dialect,
        {
          columns: sql`${X}, ${I}`,
          clauses: [sql`FROM ${named(engine, "kept")}`],
          order: [X],
        },
        100,
      ),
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
      limited(
        engine.dialect,
        {
          columns: sql`${X}, COUNT(*)`,
          clauses: [sql`FROM ${named(engine, "kept")}`, sql`GROUP BY ${X}`],
          order: [X],
        },
        100,
      ),
    // Where it stores what is not finite: the key read for each end of the
    // first groups' range, then each branch; the least and the greatest of
    // the first 100 values, found once.
    tables: (descriptor) => (keyedBranches(descriptor) ? 4 : 1),
    states: (descriptor) => (keyedBranches(descriptor) ? 3 : 1),
    narrows: { column: "x", unless: keptUnnarrowed },
  },
  // What a wall-clock time moved in a named zone is held to, against the same
  // moves of the stored reading with no zone: one move, and five (a day and
  // an hour in turn). `docs/architecture.md`, "What the rules cost", has the
  // times.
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

/** Questions timed beside the budgeted ones, and held to nothing but answering. */
export const REPORTED: Question[] = [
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
export function movesOf(column: "at" | "lt", steps: number): Question {
  return {
    name: `${steps} moves of ${column === "at" ? "an instant" : "a wall-clock time"}`,
    stage: { aggregations: [{ name: "m", expr: call("max", [moved(steps, column)]) }] },
    plain: (engine) => plainMoved(engine, Math.ceil(steps / 2), Math.floor(steps / 2), column),
    states: 1,
    zone: "America/New_York",
  };
}

/** The question compiled for `engine`, or why it is refused. */
export function compiled(engine: Engine, question: Question) {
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

export interface Request {
  text: string;
  params: readonly SqlParam[];
  kinds: readonly ParamKind[];
}
