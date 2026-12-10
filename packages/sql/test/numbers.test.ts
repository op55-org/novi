import type { BaseType, ColumnInfo, Expr, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NUMBER_OVERFLOW, NUMBER_UNDERFLOW } from "../src/dialects/common.ts";
import { compile, type Dialect, type SqlParam, tryCompile } from "../src/index.ts";
import { DIALECTS } from "./dialects.ts";
import { type Engine, openEngines, run, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, nativeTable, SCHEMAS } from "./fixtures.ts";
import { mulberry32 } from "./random.ts";

/**
 * Numbers at the edges of what engines hold: an exact number is bound as
 * written or the question is refused (nothing is rounded, saturated, or
 * wrapped on the way in); a double past a double's range is missing inside
 * the statement, not infinite, or for arithmetic on each row on an engine
 * that fails past the range, the question fails with one message; whole-
 * number arithmetic fails past the
 * widest whole number the engine holds, with one message; and rounding
 * looks at the value once. Answers are checked as the engine holds them
 * (whether a value is missing, how it compares), not only as decoded.
 */

const TABLE = "edges";

type Kind = "int" | "bigint" | "double" | "text";

/** Each engine's type for each kind of column. */
const TYPES: Record<EngineId, Record<Kind, string>> = {
  sqlite: { int: "INTEGER", bigint: "INTEGER", double: "REAL", text: "TEXT" },
  duckdb: { int: "INTEGER", bigint: "BIGINT", double: "DOUBLE", text: "VARCHAR" },
  postgres: { int: "integer", bigint: "bigint", double: "double precision", text: "text" },
  clickhouse: { int: "Int32", bigint: "Int64", double: "Float64", text: "String" },
  redshift: { int: "integer", bigint: "bigint", double: "double precision", text: "varchar(1024)" },
  mariadb: {
    int: "int",
    bigint: "bigint",
    double: "double",
    text: "varchar(1024) character set utf8mb4 collate utf8mb4_unicode_ci",
  },
  mysql: {
    int: "int",
    bigint: "bigint",
    double: "double",
    text: "varchar(1024) character set utf8mb4 collate utf8mb4_unicode_ci",
  },
  influxdb: { int: "Int64", bigint: "Int64", double: "Float64", text: "Utf8" },
};

const BASE: Record<Kind, BaseType> = {
  int: "integer",
  bigint: "integer",
  double: "float",
  text: "string",
};

/** The columns of the table, with the one row each holds (as text, which each engine casts exactly). */
const COLUMNS: [string, Kind, SqlParam][] = [
  ["id", "int", 1],
  ["i32", "int", 2147483647],
  ["i64", "bigint", "9223372036854775807"],
  ["big", "double", "1e308"],
  ["tiny", "double", "1e-300"],
  ["ten", "double", "10"],
  ["thousand", "double", "1000"],
  ["near_half", "double", "4.9999999999e-11"],
  ["huge_text", "text", "1e999"],
  ["tiny_text", "text", "1e-999"],
];

function relation(engine: EngineId): RelationInfo {
  const info = (name: string, kind: Kind): ColumnInfo => ({
    name,
    displayName: name,
    baseType: BASE[kind],
    databaseType: TYPES[engine][kind],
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
    name: TABLE,
    displayName: TABLE,
    columns: COLUMNS.map(([name, kind]) => info(name, kind)),
  };
}

const query = (engine: EngineId, stage: Stage): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: { type: "table", schema: SCHEMAS[engine], table: TABLE },
  stages: [stage],
});

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    await engine.create(
      TABLE,
      COLUMNS.map(([name, kind]) => [name, TYPES[engine.id][kind]]),
      [COLUMNS.map(([, , value]) => value)],
    );
  }
}, 60_000);
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

type Outcome = { rows: Value[][] } | { refused: string } | { failed: unknown };

/** One engine's answer to a stage on the table: its rows, or its refusal, or the engine's error. */
async function answer(engine: Engine, stage: Stage | Stage[]): Promise<Outcome> {
  const metadata = metadataFrom([relation(engine.id)]);
  const stages = Array.isArray(stage) ? stage : [stage];
  const resolved = resolve({ ...query(engine.id, stages[0] as Stage), stages }, metadata);
  expect(resolved.diagnostics).toEqual([]);
  let compiled: ReturnType<typeof compile>;
  try {
    compiled = compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
  } catch (error) {
    if (isNoviError(error)) return { refused: error.message };
    throw error;
  }
  try {
    const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
    return { rows: await run(engine, compiled.request, compiled.decoding, zones) };
  } catch (error) {
    return { failed: error };
  }
}

/** A value, whether the engine holds it as missing, and whether it holds it as above zero. */
const held = (expr: Expr): Stage => ({
  custom: [
    { name: "value", expr },
    { name: "missing", expr: call("is-null", [expr]) },
    { name: "positive", expr: call(">", [expr, lit(0)]) },
  ],
  fields: [
    { type: "custom", name: "value" },
    { type: "custom", name: "missing" },
    { type: "custom", name: "positive" },
  ],
});

/** Each column of `expr` read as its largest value (`max`). */
function overGroup(expr: Expr): Expr {
  if (expr.type === "column") return call("max", [expr]);
  if (expr.type === "call") return { ...expr, args: expr.args.map(overGroup) };
  return expr;
}

/**
 * `held` of `expr` computed once for the table's one group: its columns
 * read as their largest values, combined in the select around the one that
 * computes those, and held in a step after.
 */
const heldOnce = (expr: Expr): Stage[] => {
  const value = col("value");
  return [
    { aggregations: [{ name: "value", expr: overGroup(expr) }] },
    {
      custom: [
        { name: "missing", expr: call("is-null", [value]) },
        { name: "positive", expr: call(">", [value, lit(0)]) },
      ],
      fields: [value, { type: "custom", name: "missing" }, { type: "custom", name: "positive" }],
    },
  ];
};

describe("exact numbers are bound as written, or refused", () => {
  it("compare a 64-bit column with 2^63 and past it without saturating", async () => {
    const count = (filter: Expr): Stage => ({
      filters: [filter],
      aggregations: [{ name: "n", expr: call("count", []) }],
    });
    for (const engine of engines) {
      // 2^63 is a double exactly, so SQLite binds it as one; 2^63 + 1 is not.
      const equal = await answer(
        engine,
        count(call("=", [col("i64"), lit("9223372036854775808", "number")])),
      );
      const below = await answer(
        engine,
        count(call("<", [col("i64"), lit("9223372036854775808", "number")])),
      );
      const past = await answer(
        engine,
        count(call("=", [col("i64"), lit("9223372036854775809", "number")])),
      );
      expect({ engine: engine.name, equal, below }).toEqual({
        engine: engine.name,
        equal: { rows: [[0]] },
        below: { rows: [[1]] },
      });
      if (engine.id === "sqlite") {
        expect(past).toEqual({ refused: expect.stringContaining("9223372036854775807") });
      } else {
        expect({ engine: engine.name, past }).toEqual({
          engine: engine.name,
          past: { rows: [[0]] },
        });
      }
      const literals = await answer(engine, {
        custom: [
          {
            name: "same",
            expr: call("=", [
              lit("9223372036854775808", "number"),
              lit("9223372036854775807", "number"),
            ]),
          },
        ],
        fields: [{ type: "custom", name: "same" }],
      });
      expect({ engine: engine.name, literals }).toEqual({
        engine: engine.name,
        literals: { rows: [[false]] },
      });
    }
  });

  it("refuse, in every dialect, what its exact type would change, naming the limit", () => {
    const bindsOrRefuses = (dialect: Dialect, text: string): string => {
      try {
        dialect.bind(1, text, "exact");
        return "bound";
      } catch (error) {
        return isNoviError(error) ? error.message : String(error);
      }
    };
    const cases: [string, string, string][] = [
      ["sqlite", "9223372036854775807", "bound"],
      ["sqlite", "-9223372036854775808", "bound"],
      ["sqlite", "9223372036854775808", "bound"],
      ["sqlite", "9223372036854775809", "whole numbers from"],
      ["sqlite", "99999999999999999999999999999999999999", "whole numbers from"],
      ["sqlite", "0.1", "bound"],
      ["sqlite", "2.50", "bound"],
      ["sqlite", "0.12345678901234567891", "significant digits"],
      ["mysql", `0.${"1".repeat(30)}`, "bound"],
      ["mysql", `0.${"1".repeat(31)}`, "30 digits after the point"],
      ["mariadb", `0.${"1".repeat(38)}`, "bound"],
      ["mariadb", `0.${"1".repeat(39)}`, "38 digits after the point"],
      ["redshift", "99999999999999999999999999999999999999", "bound"],
      ["redshift", `0.${"1".repeat(37)}`, "bound"],
      ["postgres", "99999999999999999999999999999999999999", "bound"],
      ["duckdb", "-99999999999999999999999999999999999999", "bound"],
      ["duckdb", `0.${"1".repeat(37)}`, "bound"],
      ["clickhouse", "99999999999999999999999999999999999999", "bound"],
    ];
    for (const [id, text, expected] of cases) {
      const dialect = DIALECTS.find((each) => each.id === id) as Dialect;
      const outcome = bindsOrRefuses(dialect, text);
      expect({ id, text, outcome }).toEqual({
        id,
        text,
        outcome: expected === "bound" ? "bound" : expect.stringContaining(expected),
      });
    }
  });

  it("refuse with a diagnostic, not an error, when compiling", () => {
    const sqlite = DIALECTS.find((each) => each.id === "sqlite") as Dialect;
    const resolved = resolve(
      query("sqlite", {
        filters: [call("=", [col("i64"), lit("9223372036854775809", "number")])],
        fields: [col("id")],
      }),
      metadataFrom([relation("sqlite")]),
    );
    const result = tryCompile(resolved, sqlite, { reportTimeZone: "UTC", weekStart: 1 });
    expect(result).toEqual({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "invalid-literal" })],
    });
  });
});

describe("a double past a double's range", () => {
  const MISSING = [null, true, false];
  const ZERO = [0, false, false];
  // Written so that no step can fail: missing past the range, zero below it, for each row.
  const guarded: [string, Expr, Value[]][] = [
    ["text past the largest double", call("to-number", [col("huge_text")]), MISSING],
    ["text below the smallest", call("to-number", [col("tiny_text")]), ZERO],
    ["text constant past the largest", call("to-number", [lit("1e999")]), MISSING],
    ["a power past the largest", call("power", [col("ten"), lit(400)]), MISSING],
    ["a power below the smallest", call("power", [col("ten"), lit(-400)]), ZERO],
    [
      "a negative base's odd power past",
      call("power", [call("-", [col("ten")]), lit(401)]),
      MISSING,
    ],
    ["an exponential past the largest", call("exp", [col("thousand")]), MISSING],
    ["an exponential below the smallest", call("exp", [call("-", [col("thousand")])]), ZERO],
    ["a logarithm of zero", call("log", [call("-", [col("ten"), col("ten")])]), MISSING],
    ["a root of a negative", call("sqrt", [call("-", [col("ten")])]), MISSING],
  ];

  it.each(guarded)("%s is missing or zero inside the statement", async (_, expr, expected) => {
    for (const engine of engines) {
      const outcome = await answer(engine, held(expr));
      expect({ engine: engine.name, outcome }).toEqual({
        engine: engine.name,
        outcome: { rows: [expected] },
      });
    }
  });

  // The engine's own operators, for each row: past the range, an engine
  // whose arithmetic holds infinity gives missing, and one that fails fails
  // the question with the message for a number too large; below it, zero,
  // or (PostgreSQL) the message for a number too near zero.
  const arithmetic: [string, Expr, "past" | "below"][] = [
    ["a quotient past the largest", call("/", [col("big"), col("tiny")]), "past"],
    ["a quotient below the smallest", call("/", [col("tiny"), col("big")]), "below"],
    ["a product past the largest", call("*", [col("big"), col("ten")]), "past"],
    ["a sum past the largest", call("+", [col("big"), col("big")]), "past"],
    ["a difference past the largest", call("-", [call("-", [col("big")]), col("big")]), "past"],
    [
      "a sum past the largest on the way",
      call("+", [col("big"), col("big"), call("-", [col("big")])]),
      "past",
    ],
    ["a product below the smallest", call("*", [col("tiny"), col("tiny")]), "below"],
    [
      "a product below the smallest on the way",
      call("*", [call("/", [col("ten"), col("big")]), col("tiny")]),
      "below",
    ],
  ];

  it.each(arithmetic)("%s, for each row, is the engine's", async (_, expr, edge) => {
    for (const engine of engines) {
      const outcome = await answer(engine, held(expr));
      if (engine.dialect.overflow === "infinity") {
        expect({ engine: engine.name, outcome }).toEqual({
          engine: engine.name,
          outcome: { rows: [edge === "past" ? MISSING : ZERO] },
        });
        continue;
      }
      const message =
        "failed" in outcome ? engine.dialect.mapError(outcome.failed).message : undefined;
      const allowed =
        edge === "past"
          ? message === NUMBER_OVERFLOW
          : message === NUMBER_UNDERFLOW ||
            JSON.stringify(outcome) === JSON.stringify({ rows: [ZERO] });
      expect({ engine: engine.name, outcome: message ?? outcome, allowed }).toEqual({
        engine: engine.name,
        outcome: message ?? outcome,
        allowed: true,
      });
    }
  });

  it.each(arithmetic)(
    "%s, computed once for each group, is missing or zero on every engine",
    async (_, expr, edge) => {
      for (const engine of engines) {
        const outcome = await answer(engine, heldOnce(expr));
        expect({ engine: engine.name, outcome }).toEqual({
          engine: engine.name,
          outcome: { rows: [edge === "past" ? MISSING : ZERO] },
        });
      }
    },
  );
});

describe("whole-number arithmetic", () => {
  it("never wraps or fails on a 32-bit column whose result a wider type holds", async () => {
    for (const engine of engines) {
      const outcome = await answer(engine, held(call("+", [col("i32"), col("i32")])));
      expect({ engine: engine.name, outcome }).toEqual({
        engine: engine.name,
        outcome: { rows: [[4294967294, false, true]] },
      });
    }
  });

  it("fails past the widest whole number the engine holds, with one message", async () => {
    for (const engine of engines) {
      const outcome = await answer(engine, held(call("+", [col("i64"), lit(1)])));
      if (engine.id === "clickhouse" || engine.id === "duckdb" || engine.id === "influxdb") {
        // ClickHouse, DuckDB, and InfluxDB compute it in a wider type that holds
        // it (Int128, HUGEINT, DECIMAL(38, 0)).
        expect({ engine: engine.name, outcome }).toEqual({
          engine: engine.name,
          outcome: { rows: [[2 ** 63, false, true]] },
        });
        continue;
      }
      expect({ engine: engine.name, failed: "failed" in outcome }).toEqual({
        engine: engine.name,
        failed: true,
      });
      if (!("failed" in outcome) || engine.standIn) continue;
      expect({
        engine: engine.name,
        message: engine.dialect.mapError(outcome.failed).message,
      }).toEqual({
        engine: engine.name,
        message: NUMBER_OVERFLOW,
      });
    }
  });
});

describe("rounding", () => {
  it("looks at the value once: a value below a half stays below it", async () => {
    for (const engine of engines) {
      for (const value of [col("near_half"), lit(0.000000000049999999999)]) {
        const outcome = await answer(engine, held(call("round", [value, lit(10)])));
        expect({ engine: engine.name, outcome }).toEqual({
          engine: engine.name,
          outcome: { rows: [[0, false, false]] },
        });
      }
    }
  });

  it("keeps a double too large to have digits after the point as it is", async () => {
    for (const engine of engines) {
      for (const value of [1e100, -1.5e300, 1.7976931348623157e308, 123456789e30]) {
        for (const digits of [2, 0, -2]) {
          const outcome = await answer(engine, held(call("round", [lit(value), lit(digits)])));
          expect({ engine: engine.name, value, digits, outcome }).toEqual({
            engine: engine.name,
            value,
            digits,
            outcome: { rows: [[value, false, value > 0]] },
          });
        }
      }
    }
  });

  it("agrees with the shortest decimal rounded half away from zero, over generated doubles", async () => {
    const random = mulberry32(20261206);
    const values: number[] = [];
    for (let index = 0; index < 400; index++) {
      const digits = Math.floor(random() * 21) - 10;
      // A half at that place, nudged a few units of its last digit either way, at magnitudes around it.
      const unit = 10 ** -digits;
      const whole = Math.floor(random() * 1000) - 500;
      const nudge = (Math.floor(random() * 7) - 3) * 10 ** (Math.floor(random() * 6) - 18);
      values.push((whole + 0.5) * unit * (1 + nudge));
    }
    const rows = values.map((value, index) => [index + 1, String(value)]);
    for (const engine of engines) {
      await engine.create(
        "halves",
        [
          ["id", TYPES[engine.id].int],
          ["x", TYPES[engine.id].double],
        ],
        rows,
      );
      const metadata = metadataFrom([
        {
          schema: SCHEMAS[engine.id],
          name: "halves",
          displayName: "halves",
          columns: [
            { ...(relation(engine.id).columns[0] as ColumnInfo) },
            { ...(relation(engine.id).columns[3] as ColumnInfo), name: "x", displayName: "x" },
          ],
        },
      ]);
      const wrong: string[] = [];
      for (let digits = -10; digits <= 10; digits++) {
        const resolved = resolve(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: SCHEMAS[engine.id], table: "halves" },
            stages: [
              {
                custom: [{ name: "r", expr: call("round", [col("x"), lit(digits)]) }],
                fields: [col("id"), col("x"), { type: "custom", name: "r" }],
                orderBy: [{ by: col("id"), direction: "asc" }],
              },
            ],
          },
          metadata,
        );
        const compiled = compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
        const got = await run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        for (const [id, x, rounded] of got) {
          const expected = roundShown(Number(x), digits, engine.id === "redshift" ? 15 : undefined);
          if (Number(Number(rounded).toPrecision(12)) !== Number(expected.toPrecision(12))) {
            wrong.push(`${id}: round(${x}, ${digits}) = ${rounded}, not ${expected}`);
          }
        }
      }
      expect({ engine: engine.name, wrong: wrong.slice(0, 10) }).toEqual({
        engine: engine.name,
        wrong: [],
      });
    }
  });
});

/**
 * A double rounded as it is written (its shortest decimal), halves away
 * from zero, exactly; on Redshift, as Redshift shows it: its exact value cut
 * to `significant` figures first.
 */
function roundShown(value: number, digits: number, significant?: number): number {
  if (value === 0) return 0;
  const negative = value < 0;
  let { units, scale } =
    significant === undefined ? shortest(Math.abs(value)) : binary(Math.abs(value));
  const at = (places: number) => {
    if (places >= scale) return;
    const step = 10n ** BigInt(scale - places);
    units = ((units + step / 2n) / step) * step;
  };
  if (significant !== undefined) at(significant - units.toString().length + scale);
  at(digits);
  const result = Number(`${units}e${-scale}`);
  return negative ? -result : result;
}

/** A positive double's shortest decimal, as digits over a power of ten. */
function shortest(value: number): { units: bigint; scale: number } {
  const [mantissa = "0", power = "0"] = value.toExponential().split("e");
  const figures = mantissa.replace(".", "");
  return { units: BigInt(figures), scale: figures.length - 1 - Number(power) };
}

/** A positive double's exact value, as digits over a power of ten. */
function binary(value: number): { units: bigint; scale: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const significand = exponent === 0 ? fraction : fraction | (1n << 52n);
  const power = (exponent === 0 ? 1 : exponent) - 1075;
  if (power >= 0) return { units: significand << BigInt(power), scale: 0 };
  return { units: significand * 5n ** BigInt(-power), scale: -power };
}

describe("DuckDB's widest unsigned whole numbers", () => {
  it("compare with constants exactly, as stored, and refuse other whole numbers", async () => {
    const duckdb = engines.find((engine) => engine.id === "duckdb");
    if (duckdb === undefined) throw new Error("DuckDB is embedded and always runs.");
    const largest = "340282366920938463463374607431768211455";
    await duckdb.create(
      "unsigned",
      [
        ["id", "INTEGER"],
        ["x", "UHUGEINT"],
        ["y", "INTEGER"],
      ],
      [
        [1, largest, 1],
        [2, "0", -1],
        [3, null, 0],
      ],
    );
    const info = (name: string, databaseType: string): ColumnInfo => ({
      ...(relation("duckdb").columns[0] as ColumnInfo),
      name,
      displayName: name,
      databaseType,
      primaryKey: name === "id",
    });
    const metadata = metadataFrom([
      {
        schema: SCHEMAS.duckdb,
        name: "unsigned",
        displayName: "unsigned",
        columns: [info("id", "INTEGER"), info("x", "UHUGEINT"), info("y", "INTEGER")],
      },
    ]);
    const ids = async (filter: Expr) => {
      const resolved = resolve(
        {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: SCHEMAS.duckdb, table: "unsigned" },
          stages: [
            {
              filters: [filter],
              fields: [col("id")],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        },
        metadata,
      );
      const result = tryCompile(resolved, duckdb.dialect, { reportTimeZone: "UTC", weekStart: 1 });
      if (!result.ok) return result.diagnostics.map((diagnostic) => diagnostic.code);
      const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
      return (await run(duckdb, result.request, result.decoding, zones)).map((row) => row[0]);
    };
    const x = col("x");
    expect(await ids(call("<", [x, lit(1)]))).toEqual([2]);
    expect(await ids(call(">=", [x, lit(1)]))).toEqual([1]);
    expect(
      await ids(call(">", [x, lit("99999999999999999999999999999999999999", "number")])),
    ).toEqual([1]);
    expect(await ids(call(">", [x, lit(-1)]))).toEqual([1, 2]);
    expect(await ids(call("=", [x, lit(-1)]))).toEqual([]);
    expect(await ids(call("!=", [x, lit(0)]))).toEqual([1, 3]);
    expect(await ids(call("in", [x, lit(-1), lit(0)]))).toEqual([2]);
    expect(await ids(call("=", [x, x]))).toEqual([1, 2]);
    expect(await ids(call("=", [x, col("y")]))).toEqual(["unsupported-function"]);
  });
});

describe("a native question's numbers", () => {
  it("are computed with as the driver typed them, and not at all where their width is unknown", async () => {
    for (const engine of engines) {
      const native = {
        type: "native" as const,
        version: 1 as const,
        language: "sql",
        datasourceId: DATASOURCE,
        text: `select i32 from ${nativeTable(engine, TABLE)}`,
        tags: [],
      };
      const sum = async (databaseType: string | undefined) => {
        const metadata = metadataFrom([relation(engine.id)], {
          n: {
            name: "N",
            columns: [
              {
                name: "i32",
                displayName: "i32",
                baseType: "integer",
                kind: "raw",
                role: "dimension",
                ...(databaseType === undefined ? {} : { databaseType }),
              },
            ],
          },
        });
        const resolved = resolve(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "question", questionId: "n" },
            stages: [
              {
                custom: [{ name: "v", expr: call("+", [col("i32"), col("i32")]) }],
                fields: [{ type: "custom", name: "v" }],
              },
            ],
          },
          metadata,
        );
        const result = tryCompile(resolved, engine.dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
          questions: { n: { type: "native", query: native, values: {} } },
        });
        if (!result.ok) return result.diagnostics.map((diagnostic) => diagnostic.message);
        const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
        return run(engine, result.request, result.decoding, zones);
      };
      expect({ engine: engine.name, typed: await sum(TYPES[engine.id].int) }).toEqual({
        engine: engine.name,
        typed: [[4294967294]],
      });
      // ClickHouse's arithmetic wraps in a type too narrow, so it must know the width.
      expect({ engine: engine.name, untyped: await sum(undefined) }).toEqual({
        engine: engine.name,
        untyped:
          engine.id === "clickhouse"
            ? [expect.stringContaining("did not say how large")]
            : [[4294967294]],
      });
    }
  });
});
