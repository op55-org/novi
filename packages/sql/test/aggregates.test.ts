import type { ColumnInfo, Expr, Json, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { builtinFunctions, type FunctionDef, resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NUMBER_OVERFLOW } from "../src/dialects/common.ts";
import { compile, type SqlParam, supportedFunctions } from "../src/index.ts";
import { type Engine, openEngines, run, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, SCHEMAS } from "./fixtures.ts";

/**
 * Every aggregate of the registry, over doubles a table stores that are not
 * finite, or whose running total leaves a double's range, on every engine:
 * for such a group each is missing, or the answer over the group's finite
 * values; never another number, never infinite or not a number, and never
 * an error but the one for a number too large, where the engine fails a
 * running total past the range. A group of ordinary values is always its
 * answer. A count may count a stored value that is not finite (the
 * engine's own count).
 *
 * The values that are not finite are placed first, last, and in a part of
 * the table of their own (a statement of their own; on ClickHouse, a part),
 * among 300,000 ordinary rows, so each engine reads the table with several
 * threads and merges their states.
 */

const MAX = Number.MAX_VALUE;
const INF = Number.POSITIVE_INFINITY;

interface Case {
  name: string;
  values: (number | null)[];
}

/** Groups that hold values that are not finite, placed three ways each. */
const NOT_FINITE: Case[] = [
  { name: "an infinity", values: [INF, 1.5, 2.5, 4, null] },
  { name: "minus infinity", values: [-INF, 5, 6] },
  { name: "not a number", values: [Number.NaN, 0.5, 1, 3] },
  { name: "both infinities", values: [INF, -INF, 2, 3] },
  { name: "not a number and an infinity", values: [Number.NaN, INF, 7, 8, 9] },
  { name: "nothing finite", values: [Number.NaN, INF] },
];

/** Groups of finite values, some whose running totals or squares leave the range. */
const FINITE: Case[] = [
  { name: "a running total past the range", values: [1e308, 1e308, 1e308, 1e308] },
  { name: "near the top", values: [MAX, MAX / 2] },
  { name: "far apart", values: [1e200, -1e200, 1] },
  { name: "plus and minus the largest", values: [MAX, -MAX] },
  { name: "ordinary", values: [1.5, 2.5, 4, -3] },
  { name: "near zero", values: [5e-324, -5e-324, 1e-310] },
];

type Placement = "first" | "last" | "apart" | "spread";

interface Group {
  g: number;
  name: string;
  placement: Placement;
  values: (number | null)[];
  /** The values of each of the three statements the rows are inserted in. */
  parts: [(number | null)[], (number | null)[], (number | null)[]];
}

const finiteOf = (values: readonly (number | null)[]) =>
  values.filter((value): value is number => value !== null && Number.isFinite(value));

function groups(): Group[] {
  const found: Group[] = [];
  for (const each of NOT_FINITE) {
    const special = each.values.filter((value) => value !== null && !Number.isFinite(value));
    const finite = finiteOf(each.values).sort((a, b) => a - b);
    const extremes = finite.length > 0 ? [finite[0] as number, finite.at(-1) as number] : [];
    const rest = finite.slice(1, -1);
    const nulls = each.values.filter((value) => value === null);
    for (const placement of ["first", "last", "apart"] as const) {
      // The extremes beside the values that are not finite, so a state that
      // begins at one of those and keeps it hides them from a merge.
      const parts: Group["parts"] =
        placement === "first"
          ? [[...special, ...extremes], [], [...rest, ...nulls]]
          : placement === "last"
            ? [[...rest, ...nulls], [], [...extremes, ...special]]
            : [[...extremes], [...special], [...rest, ...nulls]];
      found.push({
        g: found.length + 1,
        name: each.name,
        placement,
        values: each.values,
        parts,
      });
    }
  }
  for (const each of FINITE) {
    const parts: Group["parts"] = [[], [], []];
    each.values.forEach((value, index) => {
      parts[index % 3]?.push(value);
    });
    found.push({
      g: found.length + 1,
      name: each.name,
      placement: "spread",
      values: each.values,
      parts,
    });
  }
  return found;
}

const GROUPS = groups();
/** Ordinary rows in each of the three parts, of group 0. */
const FILLER = 100_000;

const DOUBLE: Record<EngineId, string> = {
  sqlite: "REAL",
  duckdb: "DOUBLE",
  postgres: "double precision",
  redshift: "double precision",
  clickhouse: "Float64",
  mariadb: "double",
  mysql: "double",
  influxdb: "Float64",
};
const INT: Record<EngineId, string> = {
  sqlite: "INTEGER",
  duckdb: "INTEGER",
  postgres: "integer",
  redshift: "integer",
  clickhouse: "Int32",
  mariadb: "int",
  mysql: "int",
  influxdb: "Int64",
};

/** MySQL and MariaDB hold neither an infinity nor not a number in a `DOUBLE`. */
const FINITE_ONLY: ReadonlySet<EngineId> = new Set(["mariadb", "mysql"]);
/** Engines whose tables are given only finite doubles: those, and InfluxDB, whose line protocol writes none. */
const FINITE_WRITES: ReadonlySet<EngineId> = new Set([...FINITE_ONLY, "influxdb"]);

function tableName(engine: EngineId): string {
  const quote = (part: string) => (FINITE_ONLY.has(engine) ? `\`${part}\`` : `"${part}"`);
  const schema = SCHEMAS[engine];
  return schema === null ? quote("spread") : `${quote(schema)}.${quote("spread")}`;
}

/** A double as a constant of `engine`'s SQL, exactly. */
function constant(engine: EngineId, value: number | null): string {
  if (value === null) return "NULL";
  if (Number.isNaN(value)) {
    if (engine === "sqlite") return "NULL";
    if (engine === "clickhouse") return "nan";
    return `CAST('NaN' AS ${DOUBLE[engine]})`;
  }
  if (!Number.isFinite(value)) {
    const sign = value < 0 ? "-" : "";
    if (engine === "sqlite") return `${sign}9e999`;
    if (engine === "clickhouse") return `${sign}inf`;
    return `CAST('${sign}Infinity' AS ${DOUBLE[engine]})`;
  }
  const text = String(value);
  if (engine === "clickhouse") return `toFloat64('${text}')`;
  return `CAST('${text}' AS ${FINITE_ONLY.has(engine) ? "DOUBLE" : DOUBLE[engine]})`;
}

/** The ordinary rows of group 0 numbered from `from`, as an `INSERT` of `engine`. */
function filler(engine: EngineId, from: number): string {
  const target = tableName(engine);
  const x = (n: string) => `(${n} % 1000) / 10.0 + 0.5`;
  switch (engine) {
    case "sqlite":
      return `WITH RECURSIVE seq(n) AS (SELECT ${from} UNION ALL SELECT n + 1 FROM seq WHERE n < ${from + FILLER - 1}) INSERT INTO ${target} SELECT n, 0, ${x("n")} FROM seq`;
    case "duckdb":
      return `INSERT INTO ${target} SELECT range, 0, ${x("range")} FROM range(${from}, ${from + FILLER})`;
    case "clickhouse":
      return `INSERT INTO ${target} SELECT number, 0, toFloat64(${x("number")}) FROM numbers(${from}, ${FILLER})`;
    case "mariadb":
    case "mysql":
      return `INSERT INTO ${target} SELECT seq, 0, ${x("seq")} FROM \`${SCHEMAS[engine]}\`.seq_${from}_to_${from + FILLER - 1}`;
    default:
      return `INSERT INTO ${target} SELECT n, 0, ${x("n")} FROM generate_series(${from}, ${from + FILLER - 1}) AS seq(n)`;
  }
}

function relation(engine: EngineId): RelationInfo {
  const column = (
    name: string,
    baseType: ColumnInfo["baseType"],
    databaseType: string,
  ): ColumnInfo => ({
    name,
    displayName: name,
    baseType,
    databaseType,
    semanticType: null,
    temporalStorage: null,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  });
  return {
    schema: SCHEMAS[engine],
    name: "spread",
    displayName: "Spread",
    columns: [
      column("id", "integer", INT[engine]),
      column("g", "integer", INT[engine]),
      column("x", "float", DOUBLE[engine]),
    ],
  };
}

/** The groups each engine holds: on those that hold only finite doubles, the finite ones. */
const heldBy = (engine: EngineId) =>
  GROUPS.filter((group) => !FINITE_WRITES.has(engine) || group.placement === "spread");

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    await engine.create(
      "spread",
      [
        ["id", INT[engine.id]],
        ["g", INT[engine.id]],
        ["x", DOUBLE[engine.id]],
      ],
      [],
    );
    let id = 0;
    const { append } = engine;
    const insert = async (part: 0 | 1 | 2) => {
      const held = heldBy(engine.id);
      if (append !== undefined) {
        const rows = held.flatMap((group) =>
          group.parts[part].map((value): SqlParam[] => [++id, group.g, value]),
        );
        if (rows.length > 0) await append.call(engine, "spread", rows);
        return;
      }
      const rows = held.flatMap((group) =>
        group.parts[part].map((value) => `(${++id}, ${group.g}, ${constant(engine.id, value)})`),
      );
      if (rows.length > 0) {
        await engine.raw(
          `INSERT INTO ${tableName(engine.id)} (id, g, x) VALUES ${rows.join(", ")}`,
          [],
        );
      }
    };
    const fill = async (from: number) => {
      if (append === undefined) {
        await engine.raw(filler(engine.id, from), []);
        return;
      }
      // The rows of `filler`, given as values.
      const rows = Array.from({ length: FILLER }, (_, index): SqlParam[] => {
        const n = from + index;
        return [n, 0, (n % 1000) / 10 + 0.5];
      });
      await append.call(engine, "spread", rows);
    };
    // Three parts: the first values, ordinary rows; the values apart, ordinary
    // rows; ordinary rows, the last values.
    await insert(0);
    await fill(1_000_000);
    await insert(1);
    await fill(2_000_000);
    await fill(3_000_000);
    await insert(2);
  }
}, 600_000);
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

/** An aggregate of the registry asked over `x`, as a question names it. */
interface Asked {
  label: string;
  fn: FunctionDef;
  expr: Expr;
  options: Record<string, Json>;
}

const x = col("x");
const positive = call(">", [x, lit(0)]);

/** Each aggregate of the registry, with arguments and options of each kind it takes. */
function asked(): Asked[] {
  const found: Asked[] = [];
  for (const fn of builtinFunctions().list()) {
    if (fn.kind !== "aggregate") continue;
    const args = fn.params.map((param) => (param.type === "boolean" ? positive : x));
    const optionSets: Record<string, Json>[] =
      fn.name === "percentile" ? [{ p: 0.25 }, { p: 0.9 }, { p: 0 }, { p: 1 }] : [{}];
    for (const options of optionSets) {
      const label =
        Object.keys(options).length === 0 ? fn.name : `${fn.name} ${JSON.stringify(options)}`;
      found.push({ label, fn, options, expr: call(fn.name, args, options) });
      if (fn.params.some((param) => param.optional === true)) {
        found.push({ label: `${fn.name} of rows`, fn, options, expr: call(fn.name, [], options) });
      }
    }
  }
  return found;
}

/** The answer over the finite values, and how far a correct answer may be from it. */
interface Want {
  /** Undefined where the answer is past a double's range, so it must be missing. */
  value?: number;
  /** The most a correct answer may differ by. */
  within: number;
  /** For a count: the most it may be, counting the values that are not finite. */
  atMost?: number;
}

const U = 2 ** -52;

/**
 * The continuous quantile `p` of sorted `values` as the engines define it:
 * the value at position `p · (n - 1)` where that is a whole number, and
 * otherwise a step from the value before it, `a`, to the value after, `b`,
 * by the fraction `f` between. Engines step in their own order (most as
 * `a + f · (b - a)`, DuckDB as `a · (1 - f) + b · f`), so an answer between
 * two values may be a few units of rounding from this one, and where the
 * first form leaves a double's range the others' answer is missing; one at
 * a value is that value.
 */
function quantile(sorted: number[], p: number): Want {
  if (sorted.length === 0) return { within: 0, value: Number.NaN };
  const h = (sorted.length - 1) * p;
  const low = Math.floor(h);
  const a = sorted[low] as number;
  if (h === low) return { value: a, within: 0 };
  const b = sorted[low + 1] as number;
  const f = h - low;
  const within = 8 * U * Math.max(Math.abs(a), Math.abs(b)) + 2 * Number.MIN_VALUE;
  const step = a + f * (b - a);
  return { value: Number.isFinite(step) ? step : a * (1 - f) + b * f, within };
}

/**
 * The sum of `values` near exactly, with the error of each addition kept
 * (Neumaier's sum), and how far a correct sum may be from it: `n` units of
 * rounding of the sum of the magnitudes. Values whose magnitudes add past
 * the range are summed in halves, which stay in range; no value is halved
 * otherwise, so the smallest are not lost.
 */
function exactSum(values: number[]): { value?: number; within: number } {
  const magnitudes = values.reduce((sum, value) => sum + Math.abs(value) / 2, 0);
  const scale = magnitudes >= MAX / 4 ? 0.5 : 1;
  let total = 0;
  let error = 0;
  for (const value of values) {
    const part = value * scale;
    const next = total + part;
    error += Math.abs(total) >= Math.abs(part) ? total - next + part : part - next + total;
    total = next;
  }
  const value = (total + error) / scale;
  const within = values.length * U * magnitudes * 2;
  return Number.isFinite(value) ? { value, within } : { within };
}

/** The sample variance of `values`, scaled by `scale` squared so it stays in range: [variance / scale², scale]. */
function scaledVariance(values: number[]): [number, number] {
  const scale = Math.max(...values.map(Math.abs)) || 1;
  const scaled = values.map((value) => value / scale);
  const mean = scaled.reduce((sum, value) => sum + value, 0) / scaled.length;
  const squares = scaled.reduce((sum, value) => sum + (value - mean) ** 2, 0);
  return [squares / (scaled.length - 1), scale];
}

/** What each aggregate answers over a group, by its name. A registry aggregate without one fails the test. */
const ANSWERS: Record<string, (group: Group, asked: Asked) => Want> = {
  count: (group, { expr }) => {
    const rows = group.values.length;
    if (expr.type === "call" && expr.args.length === 0) return { value: rows, within: 0 };
    const stored = group.values.filter((value) => value !== null).length;
    return { value: finiteOf(group.values).length, within: 0, atMost: stored };
  },
  "count-distinct": (group) => {
    const stored = group.values.filter((value) => value !== null).length;
    return { value: new Set(finiteOf(group.values)).size, within: 0, atMost: stored };
  },
  "approx-distinct": (group) => {
    const stored = group.values.filter((value) => value !== null).length;
    return { value: 0, within: 0, atMost: stored + 1 };
  },
  sum: (group) => exactSum(finiteOf(group.values)),
  avg: (group) => {
    const finite = finiteOf(group.values);
    if (finite.length === 0) return { value: Number.NaN, within: 0 };
    const sum = exactSum(finite);
    const mean =
      sum.value === undefined ? exactSum(finite.map((value) => value / finite.length)) : sum;
    const value = sum.value === undefined ? mean.value : sum.value / finite.length;
    const within = sum.within / finite.length + U * Math.abs(value ?? 0);
    return value === undefined ? { within } : { value, within };
  },
  min: (group) => ({ value: Math.min(...finiteOf(group.values)), within: 0 }),
  max: (group) => ({ value: Math.max(...finiteOf(group.values)), within: 0 }),
  median: (group) =>
    quantile(
      finiteOf(group.values).sort((a, b) => a - b),
      0.5,
    ),
  percentile: (group, { options }) =>
    quantile(
      finiteOf(group.values).sort((a, b) => a - b),
      Number(options.p),
    ),
  variance: (group) => {
    const finite = finiteOf(group.values);
    if (finite.length < 2) return { value: Number.NaN, within: 0 };
    const [variance, scale] = scaledVariance(finite);
    const value = variance * scale * scale;
    // Within a billionth of the variance, or of the square of the largest
    // value; and a variance too small to hold is zero.
    const within = (1e-9 * variance + 2 ** -40) * scale * scale + 2 ** -1022;
    return Number.isFinite(value) ? { value, within } : { within: 0 };
  },
  stddev: (group) => {
    const finite = finiteOf(group.values);
    if (finite.length < 2) return { value: Number.NaN, within: 0 };
    const [variance, scale] = scaledVariance(finite);
    const value = Math.sqrt(variance) * scale;
    // Computed as the root of the variance: where that is too small to hold,
    // the root of zero.
    const within = (1e-9 * Math.sqrt(variance) + 2 ** -20) * scale + 2 ** -511;
    return Number.isFinite(value) && Number.isFinite(variance * scale * scale)
      ? { value, within }
      : { within: 0 };
  },
  "count-if": (group) => ({
    value: finiteOf(group.values).filter((value) => value > 0).length,
    within: 0,
  }),
  "sum-if": (group) => exactSum(finiteOf(group.values).filter((value) => value > 0)),
  share: (group) => ({
    value: finiteOf(group.values).filter((value) => value > 0).length / group.values.length,
    within: 4 * U,
  }),
};

/** Whether a group holds a value that is not finite, or finite values a sum or a square can carry past the range. */
function atTheEdge(group: Group): boolean {
  const finite = finiteOf(group.values);
  const stored = group.values.filter((value) => value !== null);
  const magnitudes = finite.reduce((sum, value) => sum + Math.abs(value) / 2, 0);
  return (
    finite.length < stored.length ||
    magnitudes > MAX / 2 ||
    finite.some((value) => Math.abs(value) > 2 ** 440)
  );
}

/** Whether `got` is allowed for `group` by `want`. */
function allowed(group: Group, want: Want, got: number | null): boolean {
  const empty = want.value !== undefined && Number.isNaN(want.value);
  if (got === null) return empty || want.value === undefined || atTheEdge(group);
  if (!Number.isFinite(got) || empty || want.value === undefined) return false;
  if (want.atMost !== undefined) return got >= want.value && got <= want.atMost;
  return Math.abs(got - want.value) <= want.within;
}

/**
 * How an aggregate's answer is read: as the step's own answer, or passed to
 * a step after it, through the select the step is (where an engine may
 * change a value that is not finite as it holds it).
 */
type Form = "shown" | "passed on";

/** Each group's answer to `expr` on `engine`, or the message it fails with. */
async function answers(
  engine: Engine,
  expr: Expr,
  form: Form,
  only?: number,
): Promise<Map<number, Value> | string> {
  const stage: Stage = {
    filters: only === undefined ? [] : [call("=", [col("g"), lit(only)])],
    breakouts: [{ name: "g", expr: col("g") }],
    aggregations: [{ name: "a", expr }],
  };
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: SCHEMAS[engine.id], table: "spread" },
    stages: form === "shown" ? [stage] : [stage, { fields: [col("g"), col("a")] }],
  };
  const resolved = resolve(query, metadataFrom([relation(engine.id)]));
  expect(resolved.diagnostics).toEqual([]);
  const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
  const compiled = compile(resolved, engine.dialect, settings);
  try {
    const rows = await run(engine, compiled.request, compiled.decoding, settings);
    return new Map(rows.map((row) => [Number(row[0]), row[1] ?? null]));
  } catch (error) {
    return engine.dialect.mapError(error).message;
  }
}

describe("aggregates over doubles that are not finite or whose totals leave the range", () => {
  it("has an answer here for every aggregate of the registry", () => {
    const missing = asked().filter((each) => ANSWERS[each.fn.name] === undefined);
    expect(missing.map((each) => each.fn.name)).toEqual([]);
  });

  it("are missing or the answer over the finite values, on every engine, however the values are placed", async () => {
    const functions = builtinFunctions();
    for (const engine of engines) {
      const supports = supportedFunctions(engine.dialect, functions);
      const differ: unknown[] = [];
      for (const [each, form] of asked().flatMap((one) =>
        (["shown", "passed on"] as const).map((form) => [one, form] as const),
      )) {
        if (!supports.has(each.fn.name)) continue;
        const answer = ANSWERS[each.fn.name];
        if (answer === undefined) continue;
        const found = await answers(engine, each.expr, form);
        for (const group of heldBy(engine.id)) {
          // One group's failure fails the question: then each group is asked alone.
          let got: Value | string;
          if (typeof found === "string") {
            const one = await answers(engine, each.expr, form, group.g);
            got = typeof one === "string" ? one : (one.get(group.g) ?? null);
          } else got = found.get(group.g) ?? null;
          const want = answer(group, each);
          const context = {
            aggregate: each.label,
            form,
            group: group.name,
            placement: group.placement,
          };
          if (typeof got === "string") {
            // A running total past the range fails the question where the engine's arithmetic fails.
            const fails =
              engine.dialect.overflow === "error" &&
              got === NUMBER_OVERFLOW &&
              ["sum", "avg", "sum-if"].includes(each.fn.name) &&
              atTheEdge(group);
            if (!fails) differ.push({ ...context, failed: got });
            continue;
          }
          const value = got === null ? null : Number(got);
          if (!allowed(group, want, value)) differ.push({ ...context, got: value, want });
        }
      }
      expect({ engine: engine.id, differ }).toEqual({ engine: engine.id, differ: [] });
    }
  }, 600_000);
});

/**
 * Groups whose median or percentile is a stored value exactly, or a step
 * between two: one value, the smallest doubles, the largest, and two far
 * apart. Values are never changed on the way in, so the smallest double's
 * median is itself.
 */
const QUANTILE_GROUPS: number[][] = [
  [5e-324],
  [1.5e-323],
  [-5e-324],
  [MAX],
  [-MAX],
  [5e-324, 1.5e-323],
  [-5e-324, 5e-324, 1e-310],
  [MAX, MAX / 2],
  [-MAX, MAX],
  [-MAX, -MAX, MAX],
  [1, 2, 3, 4],
];

const QUANTILES: { label: string; expr: Expr; p: number }[] = [
  { label: "median", expr: call("median", [x]), p: 0.5 },
  ...[0, 0.25, 0.5, 0.9, 1].map((p) => ({
    label: `percentile ${p}`,
    expr: call("percentile", [x], { p }),
    p,
  })),
];

/**
 * The quantile `p` of `values` on `engine` (`quantile`; `median` where it is
 * asked as one): missing where the step `a + f · (b - a)` leaves the range,
 * but on DuckDB, which steps as `a · (1 - f) + b · f`. ClickHouse steps from
 * the value at a position even where it lands on it (`a + 0 × (b - a)`), so
 * there it is missing where the next value is past the range from it.
 * InfluxDB's median is `(a + b) / 2`, missing where the sum leaves the
 * range; its percentile is missing for a step between two different values
 * from a quarter of the largest double on (all this test asks there).
 */
function quantileOn(engine: EngineId, values: number[], p: number, median = false): Want {
  const sorted = [...values].sort((a, b) => a - b);
  const want = quantile(sorted, p);
  const h = (sorted.length - 1) * p;
  const low = Math.floor(h);
  const a = sorted[low] as number;
  const b = sorted[low + 1];
  if (b === undefined) return want;
  if (engine === "influxdb" && h !== low) {
    if (median) {
      const mean = (a + b) / 2;
      return Number.isFinite(mean) ? { value: mean, within: 0 } : { within: 0 };
    }
    const near = Math.max(Math.abs(a), Math.abs(b)) >= MAX / 4;
    return a !== b && near ? { within: 0 } : want;
  }
  const leaves = !Number.isFinite(b - a);
  if (h === low) return engine === "clickhouse" && p !== 0 && leaves ? { within: 0 } : want;
  return leaves && engine !== "duckdb" ? { within: 0 } : want;
}

describe("a median or a percentile", () => {
  beforeAll(async () => {
    for (const engine of engines) {
      await engine.create(
        "quantiles",
        [
          ["g", INT[engine.id]],
          ["x", DOUBLE[engine.id]],
        ],
        [],
      );
      // An engine whose SQL cannot insert is given the rows as values.
      if (engine.append !== undefined) {
        await engine.append(
          "quantiles",
          QUANTILE_GROUPS.flatMap((values, g) => values.map((value): SqlParam[] => [g, value])),
        );
        continue;
      }
      const rows = QUANTILE_GROUPS.flatMap((values, g) =>
        values.map((value) => `(${g}, ${constant(engine.id, value)})`),
      );
      const quote = (part: string) => (FINITE_ONLY.has(engine.id) ? `\`${part}\`` : `"${part}"`);
      const schema = SCHEMAS[engine.id];
      const table = schema === null ? quote("quantiles") : `${quote(schema)}.${quote("quantiles")}`;
      await engine.raw(`INSERT INTO ${table} (g, x) VALUES ${rows.join(", ")}`, []);
    }
  });

  /** The rows of a question over group `g` of `quantiles`, its first step's aggregate `a` read by `then`. */
  async function asks(engine: Engine, g: number, expr: Expr, then: Stage): Promise<Value[][]> {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: SCHEMAS[engine.id], table: "quantiles" },
      stages: [
        { filters: [call("=", [col("g"), lit(g)])], aggregations: [{ name: "a", expr }] },
        then,
      ],
    };
    const table = relation(engine.id);
    const resolved = resolve(
      query,
      metadataFrom([
        {
          ...table,
          name: "quantiles",
          columns: table.columns.filter((column) => column.name !== "id"),
        },
      ]),
    );
    expect(resolved.diagnostics).toEqual([]);
    const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
    const compiled = compile(resolved, engine.dialect, settings);
    return run(engine, compiled.request, compiled.decoding, settings);
  }

  it("is a stored value or the engine's step between two, unchanged on the way in, as the engine's text and inside the statement", async () => {
    const functions = builtinFunctions();
    for (const engine of engines) {
      const supports = supportedFunctions(engine.dialect, functions);
      if (!supports.has("median")) continue;
      const differ: unknown[] = [];
      for (const asked of QUANTILES) {
        for (const [g, values] of QUANTILE_GROUPS.entries()) {
          const want = quantileOn(engine.id, values, asked.p, asked.label === "median");
          // The engine's own text of the answer, as a step after reads it.
          const [shown] = await asks(engine, g, asked.expr, {
            custom: [{ name: "t", expr: call("to-text", [col("a")]) }],
            fields: [{ type: "custom", name: "t" }],
          });
          const text = shown?.[0] ?? null;
          // A count the statement takes of the answer, so a value that is not
          // finite inside it cannot pass as the driver's missing.
          const near =
            want.value === undefined
              ? call("not-null", [col("a")])
              : call("and", [
                  call(">=", [col("a"), lit(Math.max(-MAX, want.value - want.within))]),
                  call("<=", [col("a"), lit(Math.min(MAX, want.value + want.within))]),
                ]);
          const [counted] = await asks(engine, g, asked.expr, {
            aggregations: [{ name: "n", expr: call("count-if", [near]) }],
          });
          const count = Number(counted?.[0]);
          const read = text === null ? undefined : Number(text);
          const shownRight =
            want.value === undefined
              ? read === undefined
              : read !== undefined && Math.abs(read - want.value) <= want.within;
          if (!shownRight || count !== (want.value === undefined ? 0 : 1)) {
            differ.push({ asked: asked.label, values, want, text, count });
          }
        }
      }
      expect({ engine: engine.id, differ }).toEqual({ engine: engine.id, differ: [] });
    }
  }, 600_000);
});
