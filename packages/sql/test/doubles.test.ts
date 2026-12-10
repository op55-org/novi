import type { ColumnInfo, Expr, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { type Engine, keepingRange, openEngines, run, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, SCHEMAS } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * Double arithmetic at the edges of a double's range, on every engine,
 * against IEEE 754 itself (JavaScript's arithmetic, not the code under
 * test): a result past the largest double is missing, one too small to hold
 * is zero, and every other result is the double IEEE 754 rounds to. Sums and
 * averages are checked against their exact value (doubles summed as whole
 * multiples of 2^-1074): missing where it is past the range, and within a
 * rounding of it otherwise, however large the values on the way.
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

/** An exact value in units, as a double near it: `units / count` scaled. */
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
  const value = Number(magnitude / count) * 2 ** (shift - up) * 2 ** -1074;
  return negative ? -value : value;
}

/**
 * The sum or average a group should have: missing where none is present
 * or where its exact value is past the range, and near it otherwise;
 * undefined within a rounding of the range's edge, where either is right.
 */
function expected(
  values: (number | null)[],
  average: boolean,
): { value: number | null } | undefined {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) return { value: null };
  const exact = present.reduce((sum, value) => sum + units(value), 0n);
  const count = average ? BigInt(present.length) : 1n;
  const size = (exact < 0n ? -exact : exact) / count;
  const margin = MAX_UNITS >> 40n;
  if (size > MAX_UNITS + margin) return { value: null };
  if (size >= MAX_UNITS - margin) return undefined;
  return { value: approximate(exact, count) };
}

/** Whether an engine's answer is a double's rounding of `want` away, or so. */
function near(got: number, want: number): boolean {
  return Math.abs(got - want) <= 1e-12 * Math.abs(want) + 4 * Number.MIN_VALUE;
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

const TYPES: Record<EngineId, { id: string; x: string }> = {
  postgres: { id: "integer", x: "double precision" },
  duckdb: { id: "INTEGER", x: "DOUBLE" },
  sqlite: { id: "INTEGER", x: "REAL" },
  clickhouse: { id: "Int32", x: "Float64" },
  redshift: { id: "integer", x: "double precision" },
  mariadb: { id: "int", x: "double" },
  mysql: { id: "int", x: "double" },
  influxdb: { id: "Int64", x: "Float64" },
};

function relation(engine: EngineId, name: string, columns: string[]): RelationInfo {
  const column = (column: string): ColumnInfo => ({
    name: column,
    displayName: column,
    baseType: column === "id" || column === "g" ? "integer" : "float",
    databaseType: column === "id" || column === "g" ? TYPES[engine].id : TYPES[engine].x,
    semanticType: null,
    temporalStorage: null,
    primaryKey: column === "id",
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  });
  return { schema: SCHEMAS[engine], name, displayName: name, columns: columns.map(column) };
}

const metadataOf = (engine: EngineId) =>
  metadataFrom([
    relation(engine, "pairs", ["id", "a", "b"]),
    relation(engine, "summed", ["id", "g", "x"]),
    relation(engine, "powers", ["id", "b", "e", "x"]),
  ]);

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    const { id, x } = TYPES[engine.id];
    await engine.create(
      "pairs",
      [
        ["id", id],
        ["a", x],
        ["b", x],
      ],
      PAIRS.map(([a, b], index): SqlParam[] => [index + 1, a, b]),
    );
    const rows: SqlParam[][] = [];
    GROUPS.forEach((values, group) => {
      for (const value of values) rows.push([rows.length + 1, group, value]);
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
      POWERS.map(([b, e, argument], index): SqlParam[] => [index + 1, b, e, argument]),
    );
  }
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

async function rowsOf(engine: Engine, table: string, stage: Stage): Promise<Value[][]> {
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: SCHEMAS[engine.id], table },
    stages: [stage],
  };
  const resolved = resolve(query, metadataOf(engine.id));
  expect(resolved.diagnostics).toEqual([]);
  const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
  const compiled = compile(resolved, engine.dialect, settings);
  return run(engine, compiled.request, compiled.decoding, settings);
}

const answer = (value: Value): number | null => (value === null ? null : ieee(Number(value)));

describe("doubles at the edges of their range", () => {
  it("add, subtract, multiply, and divide as IEEE 754 rounds, missing past the range", async () => {
    for (const engine of keepingRange(engines)) {
      for (const [name, operation] of OPERATIONS) {
        const expr: Expr = call(name, [col("a"), col("b")]);
        const rows = await rowsOf(engine, "pairs", {
          custom: [{ name: "c", expr }],
          fields: [col("id"), { type: "custom", name: "c" }],
          orderBy: [{ by: col("id"), direction: "asc" }],
        });
        const differ = PAIRS.flatMap(([a, b], index) => {
          const want = ieee(operation(a, b));
          const got = answer(rows[index]?.[1] ?? null);
          return Object.is(got, want) ? [] : [{ a, b, want, got }];
        });
        expect({ engine: engine.id, name, differ }).toEqual({
          engine: engine.id,
          name,
          differ: [],
        });
      }
    }
  }, 300_000);

  it("compute the same through a chain of operations, each pair computed once", async () => {
    const pickFrom = mulberry32(11);
    const names = OPERATIONS.map(([name]) => name);
    for (let chain = 0; chain < 4; chain++) {
      // ((a op b) op a) op b …, twelve deep: each step's guard repeats the one before.
      const all = Array.from({ length: 12 }, () => pick(pickFrom, names));
      for (const engine of keepingRange(engines)) {
        // Without a fence (Redshift), a planner may merge the selects the
        // shared parts are computed in, and copy each into its uses: the
        // stand-in's does, and runs out of memory at four guarded products.
        const fenced = engine.dialect.fence !== undefined || engine.dialect.finite !== undefined;
        const steps = fenced ? all : all.slice(0, 3);
        let expr: Expr = col("a");
        for (const [index, name] of steps.entries()) {
          expr = call(name, [expr, col(index % 2 === 0 ? "b" : "a")]);
        }
        const rows = await rowsOf(engine, "pairs", {
          custom: [{ name: "c", expr }],
          fields: [col("id"), { type: "custom", name: "c" }],
          orderBy: [{ by: col("id"), direction: "asc" }],
        });
        const differ = PAIRS.flatMap(([a, b], index) => {
          let value: number | null = a;
          for (const [step, name] of steps.entries()) {
            const operation = OPERATIONS.find(([op]) => op === name)?.[1];
            if (value === null || operation === undefined) break;
            value = ieee(operation(value, step % 2 === 0 ? b : a));
          }
          const got = answer(rows[index]?.[1] ?? null);
          return Object.is(got, value) ? [] : [{ a, b, want: value, got }];
        });
        expect({ engine: engine.id, steps, differ }).toEqual({
          engine: engine.id,
          steps,
          differ: [],
        });
      }
    }
  }, 300_000);

  it("sum and average to their exact value, missing only where it is past the range", async () => {
    for (const engine of keepingRange(engines)) {
      const rows = await rowsOf(engine, "summed", {
        breakouts: [{ name: "g", expr: col("g") }],
        aggregations: [
          { name: "sum", expr: call("sum", [col("x")]) },
          { name: "avg", expr: call("avg", [col("x")]) },
        ],
      });
      const differ = GROUPS.flatMap((values, group) => {
        const row = rows.find((found) => Number(found[0]) === group);
        return (["sum", "avg"] as const).flatMap((name, index) => {
          const want = expected(values, name === "avg");
          if (want === undefined) return [];
          const got = answer(row?.[index + 1] ?? null);
          const right =
            want.value === null || got === null ? got === want.value : near(got, want.value);
          return right ? [] : [{ group, name, want: want.value, got }];
        });
      });
      expect({ engine: engine.id, differ }).toEqual({ engine: engine.id, differ: [] });
    }
  }, 300_000);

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
      const differ = POWERS.flatMap(([b, e, argument], index) => {
        const row = rows[index] ?? [];
        const [power, exponential] = [row[1] ?? null, row[2] ?? null].map((value) =>
          value === null ? null : Number(value),
        ) as [number | null, number | null];
        return [
          ...(closeTo(power, b ** e) ? [] : [{ b, e, want: b ** e, got: power }]),
          ...(closeTo(exponential, Math.exp(argument))
            ? []
            : [{ argument, want: Math.exp(argument), got: exponential }]),
        ];
      });
      expect({ engine: engine.id, differ }).toEqual({ engine: engine.id, differ: [] });
    }
  }, 300_000);
});
