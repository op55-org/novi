import type { BaseType, ColumnInfo, Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "../src/index.ts";
import { type Engine, openEngines, run } from "./engines.ts";
import { DATASOURCE, type EngineId, SCHEMAS } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * Numbers across engines, over values generated from a seed at the limits
 * of each type: 64-bit whole numbers near ±2^62 (so sums and doubles of
 * them stay inside 64 bits), 32-bit ones near ±2^31 (whose sums and
 * products need 64), doubles from 1e-150 to 1e150, and doubles near the
 * largest. Every engine gives the same answer, and it is the exact one:
 * whole numbers worked out with BigInt, doubles as IEEE arithmetic (which
 * JavaScript's is) gives them.
 */

const SEED = 20261206;
const random = mulberry32(SEED);

const TWO_62 = 2n ** 62n;
const TWO_31 = 2 ** 31;

function wide(): bigint {
  const near = BigInt(between(random, 0, 1_000_000));
  const choice = between(random, 0, 3);
  if (choice === 0) return TWO_62 - 1n - near;
  if (choice === 1) return -(TWO_62 - 1n - near);
  if (choice === 2) return BigInt(between(random, -1000, 1000));
  // Anywhere below 2^62, digit by digit.
  return BigInt(Math.floor(random() * 2 ** 31)) * BigInt(Math.floor(random() * 2 ** 31));
}

function narrow(): number {
  const near = between(random, 0, 1000);
  return pick(random, [TWO_31 - 1 - near, -TWO_31 + near, between(random, -50, 50)]);
}

function double(): number {
  const sign = random() < 0.5 ? -1 : 1;
  return sign * (1 + random()) * 10 ** between(random, -150, 150);
}

function huge(): number {
  const sign = random() < 0.5 ? -1 : 1;
  return sign * (1 + random() * 0.79) * 1e308;
}

const ROWS = Array.from({ length: 120 }, (_, index) => ({
  id: index + 1,
  a: wide(),
  b: wide(),
  s: narrow(),
  t: narrow(),
  x: double(),
  y: double(),
  z: huge(),
}));

type Row = (typeof ROWS)[number];

const TYPES: Record<EngineId, Record<"int" | "bigint" | "double", string>> = {
  sqlite: { int: "INTEGER", bigint: "INTEGER", double: "REAL" },
  duckdb: { int: "INTEGER", bigint: "BIGINT", double: "DOUBLE" },
  postgres: { int: "integer", bigint: "bigint", double: "double precision" },
  clickhouse: { int: "Int32", bigint: "Int64", double: "Float64" },
  redshift: { int: "integer", bigint: "bigint", double: "double precision" },
  mariadb: { int: "int", bigint: "bigint", double: "double" },
  mysql: { int: "int", bigint: "bigint", double: "double" },
  influxdb: { int: "Int64", bigint: "Int64", double: "Float64" },
};

const COLUMNS: [keyof Row, "int" | "bigint" | "double", BaseType][] = [
  ["id", "int", "integer"],
  ["a", "bigint", "integer"],
  ["b", "bigint", "integer"],
  ["s", "int", "integer"],
  ["t", "int", "integer"],
  ["x", "double", "float"],
  ["y", "double", "float"],
  ["z", "double", "float"],
];

function relation(engine: EngineId): RelationInfo {
  return {
    schema: SCHEMAS[engine],
    name: "generated",
    displayName: "Generated",
    columns: COLUMNS.map(
      ([name, kind, baseType]): ColumnInfo => ({
        name,
        displayName: name,
        baseType,
        databaseType: TYPES[engine][kind],
        semanticType: null,
        temporalStorage: null,
        primaryKey: name === "id",
        foreignKey: null,
        visibility: "visible",
        display: null,
        fingerprint: null,
      }),
    ),
  };
}

/** The calculations whose answers are whole numbers, read as text. */
const WHOLE = new Set(["a + b", "a - b", "a * 2", "abs(a)", "s + t", "s * t", "s - t"]);

/** The engine's text of a value, every digit of a whole number. */
const TEXT: Record<EngineId, (column: string) => string> = {
  sqlite: (c) => `CAST(${c} AS TEXT)`,
  postgres: (c) => `CAST(${c} AS text)`,
  redshift: (c) => `CAST(${c} AS VARCHAR(400))`,
  duckdb: (c) => `CAST(${c} AS VARCHAR)`,
  clickhouse: (c) => `toString(${c})`,
  mariadb: (c) => `CAST(${c} AS CHAR)`,
  mysql: (c) => `CAST(${c} AS CHAR)`,
  influxdb: (c) => `CAST(${c} AS VARCHAR)`,
};

/** What a result is, compared: exact digits for a whole number, the double for another. */
type Expected = { whole: bigint } | { double: number } | { truth: boolean } | { missing: true };

/** Each calculation, as a question writes it and as it comes out exactly. */
const CALCULATIONS: [string, Expr, (row: Row) => Expected][] = [
  ["a + b", call("+", [col("a"), col("b")]), (r) => ({ whole: r.a + r.b })],
  ["a - b", call("-", [col("a"), col("b")]), (r) => ({ whole: r.a - r.b })],
  ["a * 2", call("*", [col("a"), lit(2)]), (r) => ({ whole: r.a * 2n })],
  ["abs(a)", call("abs", [col("a")]), (r) => ({ whole: r.a < 0n ? -r.a : r.a })],
  ["s + t", call("+", [col("s"), col("t")]), (r) => ({ whole: BigInt(r.s) + BigInt(r.t) })],
  ["s * t", call("*", [col("s"), col("t")]), (r) => ({ whole: BigInt(r.s) * BigInt(r.t) })],
  ["s - t", call("-", [col("s"), col("t")]), (r) => ({ whole: BigInt(r.s) - BigInt(r.t) })],
  ["a < b", call("<", [col("a"), col("b")]), (r) => ({ truth: r.a < r.b })],
  ["x + y", call("+", [col("x"), col("y")]), (r) => ({ double: r.x + r.y })],
  ["x - y", call("-", [col("x"), col("y")]), (r) => ({ double: r.x - r.y })],
  ["x * y", call("*", [col("x"), col("y")]), (r) => ({ double: r.x * r.y })],
  ["x / y", call("/", [col("x"), col("y")]), (r) => ({ double: r.x / r.y })],
  ["abs(x)", call("abs", [col("x")]), (r) => ({ double: Math.abs(r.x) })],
  ["floor(x)", call("floor", [col("x")]), (r) => ({ double: Math.floor(r.x) })],
  ["ceil(x)", call("ceil", [col("x")]), (r) => ({ double: Math.ceil(r.x) })],
  ["x < y", call("<", [col("x"), col("y")]), (r) => ({ truth: r.x < r.y })],
  ["z - x", call("-", [col("z"), col("x")]), (r) => ({ double: r.z - r.x })],
  ["z / 2", call("/", [col("z"), lit(2)]), (r) => ({ double: r.z / 2 })],
  ["z < x", call("<", [col("z"), col("x")]), (r) => ({ truth: r.z < r.x })],
];

/** A decoded value as `Expected` sees it. */
function seen(value: unknown, expected: Expected): Expected | string {
  if (value === null || value === undefined) return { missing: true };
  if ("whole" in expected) return { whole: BigInt(String(value)) };
  if ("truth" in expected) return { truth: value === true || value === 1 || value === "1" };
  // −0 and 0 are the same number here.
  return { double: Number(value) + 0 };
}

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    await engine.create(
      "generated",
      COLUMNS.map(([name, kind]) => [name, TYPES[engine.id][kind]]),
      // As text, which each engine casts exactly (DuckDB's binding takes 1e308 for a bigint).
      ROWS.map((row) => COLUMNS.map(([name]) => (name === "id" ? row.id : String(row[name])))),
    );
  }
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

describe("numbers across engines, over generated values at each type's limits", () => {
  it(`give every engine the exact answer (seed ${SEED})`, async () => {
    for (const engine of engines) {
      for (const [name, expr, exact] of CALCULATIONS) {
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: SCHEMAS[engine.id], table: "generated" },
          stages: [
            {
              custom: [{ name: "v", expr }],
              fields: [col("id"), { type: "custom", name: "v" }],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        };
        const resolved = resolve(query, metadataFrom([relation(engine.id)]));
        expect(resolved.diagnostics).toEqual([]);
        const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
        const compiled = compile(resolved, engine.dialect, settings);
        const decoded = await run(engine, compiled.request, compiled.decoding, settings);
        // Whole numbers as the engine writes them, every digit (a driver may read them as doubles).
        const rows = WHOLE.has(name)
          ? (
              await engine.raw(
                `SELECT c0, ${TEXT[engine.id]("c1")} FROM (${compiled.request.text}) AS whole ORDER BY c0`,
                compiled.request.params,
                compiled.request.kinds,
              )
            ).map((row) => [row[0], row[1]])
          : decoded;
        const wrong = ROWS.flatMap((row, index) => {
          const expected = exact(row);
          const got = seen(rows[index]?.[1], expected);
          return JSON.stringify(got, (_, v) => (typeof v === "bigint" ? v.toString() : v)) ===
            JSON.stringify(expected, (_, v) => (typeof v === "bigint" ? v.toString() : v))
            ? []
            : [
                {
                  row: row.id,
                  got: rows[index]?.[1],
                  expected: String(Object.values(expected)[0]),
                },
              ];
        });
        expect({ engine: engine.name, name, wrong }).toEqual({
          engine: engine.name,
          name,
          wrong: [],
        });
      }
    }
  }, 120_000);
});
