import type { ColumnInfo, Expr, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { NUMBER_OVERFLOW, NUMBER_UNDERFLOW } from "../src/dialects/common.ts";
import { compile, type SqlParam, tryCompile } from "../src/index.ts";
import { copiesParts, type Engine, forEachEngine, run, type Value } from "./engines.ts";
import { DATASOURCE, describedColumn, schemaOf } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * Double arithmetic at the edges of a double's range, on every engine,
 * against IEEE 754 itself (JavaScript's arithmetic, not the code under
 * test). For each row the arithmetic is the engine's own: where it holds
 * infinity, a result past the largest double is missing, one too small to
 * hold is zero, and every other result is the double IEEE 754 rounds to;
 * where it fails, a result in range is that double, and one past it fails
 * the question with the message for a number too large (or too near zero).
 * Computed once for each group, the arithmetic is exact on every engine:
 * missing past the range, zero below it. Sums and averages are the
 * engine's: checked against their exact value (doubles summed as whole
 * multiples of 2^-1074), within a bound of rounding, and never missing,
 * infinite, or an error where no running total can leave the range.
 */

const MAX = Number.MAX_VALUE;
const random = mulberry32(20261206);

/** A double of about 2^`power` (kept within the doubles' powers), with a random mantissa and sign. */
const about = (power: number): number =>
  (random() < 0.5 ? -1 : 1) *
  2 ** Math.min(1023, Math.max(-1074, power)) *
  (1 + Math.floor(random() * 2 ** 52) / 2 ** 52);

/** The double next to `value`, up or down. */
function next(value: number, direction: 1 | -1): number {
  if (value === 0) return direction * Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigInt64(0, view.getBigInt64(0) + BigInt(value > 0 ? direction : -direction));
  return view.getFloat64(0);
}

/** How many of `PAIRS` are worked out by hand; the others are generated. */
const EDGES = 24;
/** Pairs at the edges: sums near 2^1024, products and quotients near 2^1024 and 2^-1075, and anywhere. */
const PAIRS: [number, number][] = (() => {
  const pairs: [number, number][] = [
    [MAX, 2 ** 970],
    [MAX, next(2 ** 970, -1)],
    [MAX, 2 ** 969],
    [MAX, -MAX],
    [-MAX, -(2 ** 971)],
    [2 ** 1023, 2 ** 1023],
    [2 ** 1023, next(2 ** 1023, -1)],
    [2 ** 512, 2 ** 512],
    [2 ** 512, next(2 ** 512, -1)],
    [2 ** -500, 2 ** -575],
    [2 ** -500, next(2 ** -575, 1)],
    // Products a hair above and below 2^-1075, which round to 2^-1075 at 53 bits.
    [next(2 ** -500, 1), next(2 ** -575, -1)],
    [-next(2 ** -500, 1), next(2 ** -575, -1)],
    [next(2 ** -500, 1), next(next(2 ** -575, -1), -1)],
    [Number.MIN_VALUE, 0.5],
    [Number.MIN_VALUE, 0.75],
    [Number.MIN_VALUE, 2],
    [Number.MIN_VALUE, MAX],
    [MAX, Number.MIN_VALUE],
    [1, Number.MIN_VALUE],
    [1e-300, 1e300],
    [5, 0],
    [0, 0],
    [0, -3],
  ];
  if (pairs.length !== EDGES) throw new Error(`${pairs.length} pairs are worked out by hand.`);
  for (let index = 0; index < 60; index++) {
    // Sums and differences near the largest double.
    pairs.push([about(between(random, 1020, 1023)), about(between(random, 960, 1023))]);
    // Products near the largest double and near the smallest.
    const high = between(random, -60, 1083);
    pairs.push([about(high), about(1023 - high + between(random, -1, 1))]);
    const low = between(random, -1074, 40);
    pairs.push([about(low), about(-1075 - low + between(random, -1, 1))]);
    // Quotients near both.
    const over = between(random, -50, 1023);
    pairs.push([about(over), about(over - 1024 + between(random, -1, 1))]);
    const under = between(random, -1074, -30);
    pairs.push([about(under), about(under + 1075 + between(random, -1, 1))]);
    // Anywhere.
    pairs.push([about(between(random, -1074, 1023)), about(between(random, -1074, 1023))]);
  }
  return pairs;
})();

/** IEEE 754's answer as Novi gives it: missing past the range or where undefined, and no negative zero. */
function ieee(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return value === 0 ? 0 : value;
}

/** Doubles nearer zero than this are not normal, and some engines hold none (`Differences.normalDoubles`). */
const SMALLEST_NORMAL = 2 ** -1022;
const isNormal = (value: number | null): boolean =>
  value === null || value === 0 || !(Math.abs(value) < SMALLEST_NORMAL);
/** Whether an engine's tables hold every one of `values`. */
const holds = (engine: Engine, ...values: (number | null)[]): boolean =>
  engine.descriptor.differences.normalDoubles === undefined || values.every(isNormal);
/** `ieee` as the engine holds the answer: zero for one nearer zero than it holds. */
const ieeeOn = (engine: Engine, value: number): number | null =>
  holds(engine, value) ? ieee(value) : 0;

const OPERATIONS: [string, (a: number, b: number) => number][] = [
  ["+", (a, b) => a + b],
  ["-", (a, b) => a - b],
  ["*", (a, b) => a * b],
  ["/", (a, b) => (b === 0 ? Number.NaN : a / b)],
];

// ---------------------------------------------------------------------------
// Sums
// ---------------------------------------------------------------------------

/** Groups of values to sum and average, by group. */
const GROUPS: (number | null)[][] = [
  [1e308, 1e308, 1e308, 1e308],
  [MAX, MAX, -MAX],
  [MAX, -MAX, MAX, -MAX, MAX],
  [-MAX, -MAX, MAX],
  [MAX, Number.MIN_VALUE, -MAX],
  [MAX, 2 ** 960, -MAX],
  [MAX / 4, MAX / 4, -MAX / 8, 2 ** 960],
  [Number.MIN_VALUE, Number.MIN_VALUE, 1e-320],
  [Number.MIN_VALUE, 0],
  [2 ** -1000, -(2 ** -1000), 2 ** -1074],
  [null, null],
  [1.5, null, 2.25],
  Array.from({ length: 12 }, () => about(between(random, 1018, 1023))),
  Array.from({ length: 12 }, () => about(between(random, -1074, -1000))),
  Array.from({ length: 12 }, () => about(between(random, -1074, 1023))),
  Array.from({ length: 12 }, () => about(between(random, -20, 20))),
];

/** A double's exact value in units of 2^-1074, the smallest double. */
function units(value: number): bigint {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Math.abs(value));
  const bits = view.getBigUint64(0);
  const exponent = Number(bits >> 52n);
  const mantissa = bits & ((1n << 52n) - 1n);
  const whole = exponent === 0 ? mantissa : (mantissa | (1n << 52n)) << BigInt(exponent - 1);
  return value < 0 ? -whole : whole;
}

/** The largest double in units of 2^-1074. */
const MAX_UNITS = units(MAX);

/** `value × 2^power`, without passing through a power of two a double cannot hold. */
function scaled(value: number, power: number): number {
  let result = value;
  let left = power;
  while (left > 1000) {
    result *= 2 ** 1000;
    left -= 1000;
  }
  while (left < -1000) {
    result *= 2 ** -1000;
    left += 1000;
  }
  return result * 2 ** left;
}

/**
 * An exact value in units, as the double nearest `units / count`, within a
 * rounding; infinite only where the value itself is past the range.
 */
function approximate(exact: bigint, count: bigint): number {
  const negative = exact < 0n;
  let magnitude = negative ? -exact : exact;
  // Keep 64 significant bits of the quotient, and the power of two dropped.
  let shift = 0;
  while (magnitude / count >= 1n << 64n) {
    magnitude >>= 1n;
    shift += 1;
  }
  let up = 0;
  while (magnitude !== 0n && magnitude / count < 1n << 63n && up < 1100) {
    magnitude <<= 1n;
    up += 1;
  }
  const value = scaled(Number(magnitude / count), shift - up - 1074);
  return negative ? -value : value;
}

/** The sum of the magnitudes of `values` in units: no running total, in any order, is larger. */
const magnitudes = (values: number[]): bigint =>
  values.reduce((sum, value) => sum + (units(value) < 0n ? -units(value) : units(value)), 0n);

/**
 * What a group's sum or average may be. `exact` is its exact value (missing
 * where no value is present; infinite where it is past the range); `bound`
 * how far from it the engine's rounding may take it (each addition rounds
 * by at most half a unit of the running total, which is at most the sum of
 * the magnitudes); `inRange` whether no running total can leave the range,
 * in any order the engine adds in.
 */
function expected(
  values: (number | null)[],
  average: boolean,
): { exact: number | null; bound: number; inRange: boolean } {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) return { exact: null, bound: 0, inRange: true };
  const count = BigInt(average ? present.length : 1);
  const exactUnits = present.reduce((sum, value) => sum + units(value), 0n);
  const size = (exactUnits < 0n ? -exactUnits : exactUnits) / count;
  // Within the range, the nearest double; past it, none (the 64 bits kept may round up to it).
  const exact =
    size > MAX_UNITS
      ? (exactUnits < 0n ? -1 : 1) * Number.POSITIVE_INFINITY
      : Math.max(-MAX, Math.min(MAX, approximate(exactUnits, count)));
  const total = magnitudes(present);
  // A running total that does not leave the range is at most the largest double.
  const largest = Math.min(approximate(total, count), MAX / Number(count));
  const bound = largest * 2 ** -52 * present.length + 4 * Number.MIN_VALUE;
  return { exact, bound, inRange: total <= MAX_UNITS };
}

/**
 * Whether an engine's sum or average (`got`, or the message it failed with)
 * is one it may give: within `bound` of the exact value where no running
 * total can leave the range, and never missing there; elsewhere that, or
 * missing, or the message for a number too large where the engine fails
 * past the range. Never a number past the range or far from the exact one.
 */
function allowed(
  want: ReturnType<typeof expected>,
  got: number | null | { failed: string },
): boolean {
  // An oracle past the range would call every number near it.
  if (!Number.isFinite(want.bound)) throw new Error("The bound must be a finite number.");
  if (want.exact === null) return got === null;
  const near = (value: number) =>
    Number.isFinite(want.exact) && Math.abs(value - (want.exact as number)) <= want.bound;
  if (typeof got === "object" && got !== null)
    return !want.inRange && got.failed === NUMBER_OVERFLOW;
  if (got === null) return !want.inRange;
  return near(got);
}

// ---------------------------------------------------------------------------
// Powers and exponentials
// ---------------------------------------------------------------------------

/**
 * Bases a few doubles either side of where a power reaches the largest
 * double, the smallest, and 2^-1075 (which rounds to zero), for exponents
 * whole and not, of either sign; and arguments of `exp` either side of its
 * edges. Each row is a base, an exponent, and an argument of `exp`.
 */
const POWERS: [number, number, number][] = (() => {
  const rows: [number, number, number][] = [];
  const around = (center: number): number[] => {
    let value = center;
    for (let step = 0; step < 4; step++) value = next(value, -1);
    return Array.from({ length: 9 }, () => {
      const here = value;
      value = next(value, 1);
      return here;
    });
  };
  const exps = [
    ...around(709.782712893384),
    ...around(-745.1332191019412),
    ...around(-744.0346068132731),
    ...around(-708.3964185322641),
  ];
  for (const exponent of [2, 3, 0.5, 1.5, 7, 100, 1023, -2, -3, -0.5]) {
    for (const edge of [MAX, Number.MIN_VALUE, 2 ** -1075, 2 ** -1022]) {
      for (const base of around(edge ** (1 / exponent))) {
        if (!Number.isFinite(base) || base <= 0) continue;
        rows.push([base, exponent, exps[rows.length % exps.length] as number]);
        if (Number.isInteger(exponent)) rows.push([-base, exponent, 1]);
      }
    }
  }
  return rows;
})();

/**
 * Whether `got` is within a few units in the last place of `want`, as
 * engines' math libraries differ by: a result within that of the largest
 * double may be it or missing.
 */
function closeTo(got: number | null, want: number): boolean {
  const edge = MAX * (1 - 2 ** -50);
  if (!Number.isFinite(want)) return got === null || Math.abs(got) >= edge;
  if (got === null) return Math.abs(want) >= edge;
  return Math.abs(got - want) <= Math.max(Math.abs(want) * 2 ** -50, Number.MIN_VALUE);
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

function relation(engine: Engine, name: string, columns: string[]): RelationInfo {
  const { integer, double } = engine.descriptor.types;
  const column = (column: string): ColumnInfo =>
    describedColumn(
      column,
      column === "id" || column === "g" ? "integer" : "float",
      column === "id" || column === "g" ? integer : double,
    );
  return { schema: schemaOf(engine.id), name, displayName: name, columns: columns.map(column) };
}

const metadataOf = (engine: Engine) =>
  metadataFrom([
    relation(engine, "pairs", ["id", "a", "b"]),
    relation(engine, "summed", ["id", "g", "x"]),
    relation(engine, "powers", ["id", "b", "e", "x"]),
  ]);

describe("the oracle of sums", () => {
  it("is exact within the range and never calls a number past it near", () => {
    // In range though its values are not: the average of MAX, MAX, -MAX is MAX / 3.
    const third = expected([MAX, MAX, -MAX], true);
    expect(third.exact).toBe(MAX / 3);
    expect(third.inRange).toBe(false);
    expect(allowed(third, MAX / 3)).toBe(true);
    expect(allowed(third, 0)).toBe(false);
    // Past the range: missing, or the engine's overflow message; a number never.
    const past = expected([1e308, 1e308], false);
    expect(past.exact).toBe(Number.POSITIVE_INFINITY);
    expect(allowed(past, null)).toBe(true);
    expect(allowed(past, MAX)).toBe(false);
    expect(allowed(past, { failed: NUMBER_OVERFLOW })).toBe(true);
    // Where no running total can leave the range, never missing and never far.
    const near = expected([MAX / 4, MAX / 4, -MAX / 8], false);
    expect(near.inRange).toBe(true);
    expect(allowed(near, null)).toBe(false);
    expect(allowed(near, (MAX / 8) * 3)).toBe(true);
    expect(allowed(near, MAX / 4)).toBe(false);
  });
});

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      const { integer: id, double: x } = engine.descriptor.types;
      await engine.create(
        "pairs",
        [
          ["id", id],
          ["a", x],
          ["b", x],
        ],
        PAIRS.map(([a, b], index): SqlParam[] => [index + 1, a, b]).filter(([, a, b]) =>
          holds(engine, a as number, b as number),
        ),
      );
      const rows: SqlParam[][] = [];
      GROUPS.forEach((values, group) => {
        for (const value of values) {
          if (holds(engine, value)) rows.push([rows.length + 1, group, value]);
        }
      });
      await engine.create(
        "summed",
        [
          ["id", id],
          ["g", id],
          ["x", x],
        ],
        rows,
      );
      await engine.create(
        "powers",
        [
          ["id", id],
          ["b", x],
          ["e", x],
          ["x", x],
        ],
        POWERS.map(([b, e, argument], index): SqlParam[] => [index + 1, b, e, argument]).filter(
          ([, b]) => holds(engine, b as number),
        ),
      );
    }
  });

  async function rowsOf(engine: Engine, table: string, stage: Stage): Promise<Value[][]> {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: schemaOf(engine.id), table },
      stages: [stage],
    };
    const resolved = resolve(query, metadataOf(engine));
    expect(resolved.diagnostics).toEqual([]);
    const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
    const compiled = compile(resolved, engine.dialect, settings);
    return run(engine, compiled.request, compiled.decoding, settings);
  }

  const answer = (value: Value): number | null => (value === null ? null : ieee(Number(value)));

  /** Why a stage is refused before it runs, if it is. */
  function refusal(engine: Engine, table: string, stage: Stage): string | undefined {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: schemaOf(engine.id), table },
      stages: [stage],
    };
    const result = tryCompile(resolve(query, metadataOf(engine)), engine.dialect, {
      reportTimeZone: "UTC",
      weekStart: 1,
    });
    return result.ok ? undefined : result.diagnostics.map((each) => each.message).join(" ");
  }

  /** A stage's rows, or the message of the error the engine failed it with, as a person reads it. */
  async function outcomeOf(
    engine: Engine,
    table: string,
    stage: Stage,
  ): Promise<Value[][] | string> {
    try {
      return await rowsOf(engine, table, stage);
    } catch (error) {
      return engine.dialect.mapError(error).message;
    }
  }

  /** A stage computing `expr` of `a` and `b` for each pair, by id. */
  const perRow = (expr: Expr): Stage => ({
    custom: [{ name: "c", expr }],
    fields: [col("id"), { type: "custom", name: "c" }],
    orderBy: [{ by: col("id"), direction: "asc" }],
  });

  /** `expr` with `a` and `b` read as their largest in each pair's group: computed once for each group. */
  function perGroup(expr: Expr): Stage {
    const over = (part: Expr): Expr =>
      part.type === "column"
        ? call("max", [part])
        : part.type === "call"
          ? { ...part, args: part.args.map(over) }
          : part;
    return {
      breakouts: [{ name: "id", expr: col("id") }],
      aggregations: [{ name: "c", expr: over(expr) }],
    };
  }

  /** `((a op b) op a) op b …`, each step's other operand `b` then `a` in turn. */
  function chain(steps: readonly string[]): Expr {
    let expr: Expr = col("a");
    for (const [index, name] of steps.entries()) {
      expr = call(name, [expr, col(index % 2 === 0 ? "b" : "a")]);
    }
    return expr;
  }

  /** IEEE 754's answer for a chain, as Novi gives it: missing from the first step that is. */
  function chained(engine: Engine, steps: readonly string[], a: number, b: number): number | null {
    let value: number | null = a;
    for (const [step, name] of steps.entries()) {
      const operation = OPERATIONS.find(([op]) => op === name)?.[1];
      if (value === null || operation === undefined) return null;
      value = ieeeOn(engine, operation(value, step % 2 === 0 ? b : a));
    }
    return value;
  }

  /** The pairs whose answer differs from IEEE 754's (as Novi gives it), by id. */
  function differing(
    engine: Engine,
    rows: Value[][],
    want: (pair: [number, number]) => number | null,
    ids?: ReadonlySet<number>,
  ): unknown[] {
    const got = new Map(rows.map((row) => [Number(row[0]), answer(row[1] ?? null)]));
    return PAIRS.flatMap(([a, b], index) => {
      if (!holds(engine, a, b) || (ids !== undefined && !ids.has(index + 1))) return [];
      const expected = want([a, b]);
      const found = got.get(index + 1) ?? null;
      return Object.is(found, expected) ? [] : [{ a, b, want: expected, got: found }];
    });
  }

  /** Whether IEEE 754 rounds an operation's result past the range or to zero from operands that are not. */
  const leaves = (a: number, b: number, operation: (a: number, b: number) => number): boolean => {
    const result = operation(a, b);
    if (b === 0 && operation(1, 1) === 1) return false;
    return (
      !Number.isFinite(result) || (result === 0 && a !== 0 && b !== 0 && operation(1, 1) !== 2)
    );
  };

  describe("doubles at the edges of their range", () => {
    it("add, subtract, multiply, and divide for each row as the engine does", async () => {
      for (const engine of engines) {
        for (const [name, operation] of OPERATIONS) {
          const expr: Expr = call(name, [col("a"), col("b")]);
          if (engine.dialect.overflow !== "error") {
            // IEEE 754's answer, with a result past the range missing.
            const rows = await rowsOf(engine, "pairs", perRow(expr));
            const differ = differing(engine, rows, ([a, b]) => ieeeOn(engine, operation(a, b)));
            expect({ engine: engine.name, name, differ }).toEqual({
              engine: engine.name,
              name,
              differ: [],
            });
            continue;
          }
          // In range, IEEE 754's answer; past it, the question fails with one message.
          const inRange = new Set(
            PAIRS.flatMap(([a, b], index) =>
              leaves(a, b, operation) || !holds(engine, a, b, operation(a, b)) ? [] : [index + 1],
            ),
          );
          const rows = await rowsOf(engine, "pairs", {
            ...perRow(expr),
            filters: [call("in", [col("id"), ...[...inRange].map((id) => lit(id))])],
          });
          const differ = differing(engine, rows, ([a, b]) => ieee(operation(a, b)), inRange);
          expect({ engine: engine.name, name, differ }).toEqual({
            engine: engine.name,
            name,
            differ: [],
          });
          const failing: unknown[] = [];
          // Each a question of its own, so of the pairs worked out by hand alone.
          for (const [index, [a, b]] of PAIRS.slice(0, EDGES).entries()) {
            if (inRange.has(index + 1) || !holds(engine, a, b)) continue;
            const outcome = await outcomeOf(engine, "pairs", {
              ...perRow(expr),
              filters: [call("=", [col("id"), lit(index + 1)])],
            });
            const result = operation(a, b);
            const got = Array.isArray(outcome) ? answer(outcome[0]?.[1] ?? null) : undefined;
            const fine = Number.isFinite(result)
              ? outcome === NUMBER_UNDERFLOW || got === 0 || got === result
              : outcome === NUMBER_OVERFLOW;
            if (!fine) failing.push({ a, b, outcome });
          }
          expect({ engine: engine.name, name, failing }).toEqual({
            engine: engine.name,
            name,
            failing: [],
          });
        }
      }
    });

    it("add, subtract, multiply, and divide once for each group exactly: missing past the range", async () => {
      for (const engine of engines) {
        for (const [name, operation] of OPERATIONS) {
          const rows = await rowsOf(engine, "pairs", perGroup(call(name, [col("a"), col("b")])));
          const differ = differing(engine, rows, ([a, b]) => ieeeOn(engine, operation(a, b)));
          expect({ engine: engine.name, name, differ }).toEqual({
            engine: engine.name,
            name,
            differ: [],
          });
        }
      }
    });

    it("compute the same through a chain of operations, each pair computed once", async () => {
      const pickFrom = mulberry32(11);
      const names = OPERATIONS.map(([name]) => name);
      for (let round = 0; round < 4; round++) {
        // Twelve deep: each step's guard, once for each group, repeats the one before.
        const steps = Array.from({ length: 12 }, () => pick(pickFrom, names));
        for (const engine of engines) {
          // A dialect whose planner copies parts may refuse a chain it would copy out (`MAX_MERGED_SIZE`).
          const refused = refusal(engine, "pairs", perGroup(chain(steps)));
          if (refused !== undefined && copiesParts(engine.dialect)) {
            expect(refused).toMatch(/too deeply for .* Use fewer steps in one formula/);
            continue;
          }
          const grouped = await rowsOf(engine, "pairs", perGroup(chain(steps)));
          const differ = differing(engine, grouped, ([a, b]) => chained(engine, steps, a, b));
          expect({ engine: engine.name, steps, differ }).toEqual({
            engine: engine.name,
            steps,
            differ: [],
          });
          // For each row, where a result past the range is not a failure: missing from the step past it.
          if (engine.dialect.overflow === "error") continue;
          const rows = await rowsOf(engine, "pairs", perRow(chain(steps)));
          const each = differing(engine, rows, ([a, b]) => chained(engine, steps, a, b));
          expect({ engine: engine.name, steps, each }).toEqual({
            engine: engine.name,
            steps,
            each: [],
          });
        }
      }
    });

    it("sum and average as the engine does: near their exact value, and never missing or failing where no running total leaves the range", async () => {
      for (const engine of engines) {
        const differ: unknown[] = [];
        for (const [group, values] of GROUPS.entries()) {
          const outcome = await outcomeOf(engine, "summed", {
            filters: [call("=", [col("g"), lit(group)])],
            aggregations: [
              { name: "sum", expr: call("sum", [col("x")]) },
              { name: "avg", expr: call("avg", [col("x")]) },
            ],
          });
          (["sum", "avg"] as const).forEach((name, index) => {
            const held = values.filter((value) => holds(engine, value));
            const want = expected(held, name === "avg");
            // Each addition may give zero for a total nearer zero than the engine holds.
            if (!holds(engine, Number.MIN_VALUE)) want.bound += SMALLEST_NORMAL * held.length;
            const got = Array.isArray(outcome)
              ? answer(outcome[0]?.[index] ?? null)
              : { failed: outcome };
            if (!allowed(want, got)) differ.push({ group, name, want, got });
          });
        }
        expect({ engine: engine.name, differ }).toEqual({ engine: engine.name, differ: [] });
      }
    });

    it("raise to a power and exponentiate near the range's edges, missing past it and never failing", async () => {
      for (const engine of engines) {
        const rows = await rowsOf(engine, "powers", {
          custom: [
            { name: "p", expr: call("power", [col("b"), col("e")]) },
            { name: "ex", expr: call("exp", [col("x")]) },
          ],
          fields: [col("id"), { type: "custom", name: "p" }, { type: "custom", name: "ex" }],
          orderBy: [{ by: col("id"), direction: "asc" }],
        });
        const byId = new Map(rows.map((row) => [Number(row[0]), row]));
        // A result nearer zero than the engine holds is zero, or the least it holds.
        const near = (got: number | null, want: number): boolean =>
          closeTo(got, want) ||
          (!holds(engine, want) && got !== null && Math.abs(got) <= SMALLEST_NORMAL) ||
          (!holds(engine, Number.MIN_VALUE) &&
            got === 0 &&
            Math.abs(want) <= SMALLEST_NORMAL * (1 + 2 ** -40));
        const differ = POWERS.flatMap(([b, e, argument], index) => {
          if (!holds(engine, b)) return [];
          const row = byId.get(index + 1) ?? [];
          const [power, exponential] = [row[1] ?? null, row[2] ?? null].map((value) =>
            value === null ? null : Number(value),
          ) as [number | null, number | null];
          return [
            ...(near(power, b ** e) ? [] : [{ b, e, want: b ** e, got: power }]),
            ...(near(exponential, Math.exp(argument))
              ? []
              : [{ argument, want: Math.exp(argument), got: exponential }]),
          ];
        });
        expect({ engine: engine.name, differ }).toEqual({ engine: engine.name, differ: [] });
      }
    });
  });
});
