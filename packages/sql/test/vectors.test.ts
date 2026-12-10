import type { Expr } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { BUILTIN_FUNCTIONS } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Engine, openEngines, type Value } from "./engines.ts";
import { tableQuery } from "./fixtures.ts";
import { everywhere, supports, utc } from "./harness.ts";

/**
 * Semantic test vectors: each registry function with expected results, run
 * on every engine whose dialect supports it. The `events` row a scalar
 * vector reads is chosen by `row`; aggregate vectors read every row.
 */

interface Vector {
  fn: string;
  expr: Expr;
  expected: Value;
  /** The `events` row a scalar vector reads (1 by default). */
  row?: number;
  aggregate?: boolean;
}

const v = (fn: string, expr: Expr, expected: Value, row = 1): Vector => ({
  fn,
  expr,
  expected,
  row,
});
const agg = (fn: string, expr: Expr, expected: Value): Vector => ({
  fn,
  expr,
  expected,
  aggregate: true,
});
const c = (name: string) => col(name);

const VECTORS: Vector[] = [
  v("=", call("=", [c("count"), lit(4)]), true),
  v("=", call("=", [c("label"), lit("100% Off_Sale")]), true),
  v("=", call("=", [c("amount"), lit(2.5)]), true),
  // A missing value equals nothing; `= null` asks whether it is missing.
  v("=", call("=", [c("count"), lit(null)]), false),
  v("=", call("=", [c("amount"), lit(null)]), true, 4),
  v("=", call("=", [c("amount"), lit(1)]), false, 4),
  v("!=", call("!=", [c("count"), lit(5)]), true),
  v("!=", call("!=", [c("amount"), lit(1)]), true, 4),
  v("!=", call("!=", [c("amount"), lit(null)]), false, 4),
  v("<", call("<", [c("amount"), lit(1)]), false, 4),
  v("<", call("<", [c("amount"), lit(3)]), true),
  v("<=", call("<=", [c("count"), lit(4)]), true),
  v(">", call(">", [c("count"), lit(4)]), false),
  v(">=", call(">=", [c("amount"), lit(2.5)]), true),
  v("between", call("between", [c("count"), lit(1), lit(4)]), true),
  v("between", call("between", [c("count"), lit(1), lit(4)]), false, 2),
  v("in", call("in", [c("count"), lit(1), lit(4)]), true),
  v("in", call("in", [c("count")]), false),
  v("in", call("in", [c("label"), lit("a"), lit("b")]), false),
  v("in", call("in", [c("amount"), lit(1)]), false, 4),
  v("in", call("in", [c("amount"), lit(1), lit(null)]), true, 4),
  v("not-in", call("not-in", [c("amount"), lit(1)]), true, 4),
  v("not-in", call("not-in", [c("amount"), lit(1), lit(null)]), false, 4),
  v("not-in", call("not-in", [c("count"), lit(1), lit(null)]), true),
  v("not-in", call("not-in", [c("count"), lit(1), lit(2)]), true),
  v("not-in", call("not-in", [c("count")]), true),
  v("is-null", call("is-null", [c("amount")]), true, 4),
  v("not-null", call("not-null", [c("amount")]), true),
  v("is-empty", call("is-empty", [c("label")]), false, 4),
  v("is-empty", call("is-empty", [c("label")]), true, 5),
  v("is-empty", call("is-empty", [lit("")]), true),
  v("not-empty", call("not-empty", [c("label")]), true),
  v("not-empty", call("not-empty", [c("label")]), false, 5),

  v(
    "and",
    call("and", [call("=", [c("count"), lit(4)]), call("=", [c("amount"), lit(2.5)])]),
    true,
  ),
  v("or", call("or", [call("=", [c("count"), lit(5)]), call("=", [c("count"), lit(4)])]), true),
  v("not", call("not", [call("=", [c("count"), lit(4)])]), false),
  v("not", call("not", [call("=", [c("amount"), lit(1)])]), true, 4),
  v("and", call("and", [call("=", [c("amount"), lit(1)]), lit(true)]), false, 4),
  v("or", call("or", [call("=", [c("amount"), lit(1)]), lit(true)]), true, 4),

  v("contains", call("contains", [c("label"), lit("% off")]), true),
  v("contains", call("contains", [c("label"), lit("0%")]), true),
  v("contains", call("contains", [c("label"), lit("_")]), true),
  v("contains", call("contains", [c("label"), lit("_")]), false, 3),
  v("contains", call("contains", [c("label"), lit("%")]), false, 3),
  v("contains", call("contains", [c("label"), lit("off")], { caseSensitive: true }), false),
  v("contains", call("contains", [c("label"), lit("Off")], { caseSensitive: true }), true),
  v("contains", call("contains", [c("label"), call("lower", [lit("OFF_")])]), true),
  v("starts-with", call("starts-with", [c("label"), lit("100%")]), true),
  v("starts-with", call("starts-with", [c("label"), lit("HALF")]), true, 2),
  v(
    "starts-with",
    call("starts-with", [c("label"), lit("HALF")], { caseSensitive: true }),
    false,
    2,
  ),
  v("starts-with", call("starts-with", [c("label"), lit("h%")]), false, 2),
  v("ends-with", call("ends-with", [c("label"), lit("_sale")]), true),
  v("ends-with", call("ends-with", [c("label"), lit("!y")]), true, 4),
  v("ends-with", call("ends-with", [c("label"), lit("Sale")], { caseSensitive: true }), true),
  v("concat", call("concat", [c("label"), lit("-"), c("count")]), "100% Off_Sale-4"),
  v("concat", call("concat", [c("label"), c("amount")]), "x!y", 4),
  v("lower", call("lower", [lit("ABC")]), "abc"),
  v("upper", call("upper", [c("label")]), "PLAIN", 3),
  v("trim", call("trim", [lit("  a ")]), "a"),
  v("length", call("length", [c("label")]), 13),
  v("substring", call("substring", [c("label"), lit(1), lit(3)]), "100"),
  v("substring", call("substring", [c("label"), lit(6)]), "Off_Sale"),
  v("replace", call("replace", [c("label"), lit("Off"), lit("On")]), "100% On_Sale"),

  v("+", call("+", [c("count"), lit(1)]), 5),
  v("+", call("+", [c("amount"), lit(0.5), c("count")]), 7),
  v("-", call("-", [c("count"), lit(10)]), -6),
  v("-", call("-", [c("count")]), -4),
  v("*", call("*", [c("count"), c("amount")]), 10),
  v("/", call("/", [c("count"), lit(8)]), 0.5),
  v("/", call("/", [lit(7), lit(2)]), 3.5),
  v("/", call("/", [c("count"), lit(0)]), null),
  v("abs", call("abs", [c("amount")]), 2.5, 2),
  v("round", call("round", [c("amount")]), 3),
  v("round", call("round", [c("amount")]), -3, 2),
  v("round", call("round", [lit(1.23456), lit(2)]), 1.23),
  // Halves round away from zero, as the number is written.
  v("round", call("round", [lit(0.5)]), 1),
  v("round", call("round", [lit(-0.5)]), -1),
  v("round", call("round", [lit(1.005), lit(2)]), 1.01),
  v("round", call("round", [lit(-1.005), lit(2)]), -1.01),
  v("round", call("round", [lit(1250), lit(-2)]), 1300),
  v("round", call("round", [lit(-1250), lit(-2)]), -1300),
  v("round", call("round", [lit(1234.5678), lit(-1)]), 1230),
  v("round", call("round", [c("count"), lit(-1)]), 0),
  v("round", call("round", [c("amount"), lit(1)]), null, 4),
  v("floor", call("floor", [c("amount")]), -3, 2),
  v("ceil", call("ceil", [c("amount")]), -2, 2),
  v("power", call("power", [lit(2), lit(10)]), 1024),
  v("power", call("power", [lit(-8), lit(0.5)]), null),
  v("power", call("power", [lit(0), lit(-1)]), null),
  v("sqrt", call("sqrt", [lit(16)]), 4),
  v("sqrt", call("sqrt", [lit(-1)]), null),
  v("log", call("log", [lit(1000)]), 3),
  v("log", call("log", [c("amount")]), null, 3),
  v("exp", call("exp", [lit(0)]), 1),

  v("case", call("case", [call(">", [c("count"), lit(3)]), lit("big"), lit("small")]), "big"),
  v("case", call("case", [call(">", [c("count"), lit(3)]), lit("big"), lit("small")]), "small", 2),
  v("case", call("case", [call(">", [c("count"), lit(3)]), lit("big")]), null, 2),
  v("coalesce", call("coalesce", [c("amount"), lit(0)]), 0, 4),
  v("coalesce", call("coalesce", [c("label"), lit("none")]), "none", 5),

  v("to-number", call("to-number", [lit("12.5")]), 12.5),
  v("to-number", call("to-number", [lit(" 7 ")]), 7),
  v("to-number", call("to-number", [lit("abc")]), null),
  v("to-number", call("to-number", [lit("+1")]), 1),
  v("to-number", call("to-number", [lit("-.5")]), -0.5),
  v("to-number", call("to-number", [lit("5.")]), 5),
  v("to-number", call("to-number", [lit("1.5e3")]), 1500),
  v("to-number", call("to-number", [lit("1_000")]), null),
  v("to-number", call("to-number", [lit("0x10")]), null),
  v("to-number", call("to-number", [lit("1,5")]), null),
  v("to-number", call("to-number", [lit("")]), null),
  v("to-number", call("to-number", [lit("Infinity")]), null),
  v("to-number", call("to-number", [lit("1e400")]), null),
  v("to-number", call("to-number", [c("count")]), 4),
  v("to-text", call("to-text", [c("count")]), "4"),

  v("bin", call("bin", [c("amount")], { width: 2 }), 2),
  v("bin", call("bin", [c("amount")], { width: 2 }), -4, 2),
  v("bin", call("bin", [c("amount")], { width: 2, origin: 1 }), 1),

  v(
    "time-bucket",
    call("time-bucket", [c("at_seconds")], { unit: "day" }),
    utc("2026-03-08T00:00:00Z"),
  ),
  v("time-part", call("time-part", [c("at_seconds")], { part: "hour-of-day" }), 6),
  v("time-diff", call("time-diff", [c("at_seconds"), c("at_ms")], { unit: "minute" }), 0),
  v(
    "time-add",
    call("time-add", [c("day"), lit(1)], { unit: "month" }),
    utc("2026-04-08T00:00:00Z"),
  ),
  v(
    "time-range",
    call("time-range", [c("at_seconds"), lit("2026-03-08T06:30:00Z", "datetime"), lit(null)]),
    true,
  ),
  v(
    "time-range",
    call("time-range", [c("at_seconds"), lit(null), lit("2026-03-08T06:30:00Z", "datetime")]),
    false,
  ),

  agg("count", call("count", []), 5),
  agg("count", call("count", [c("amount")]), 4),
  agg("count-distinct", call("count-distinct", [c("day")]), 4),
  agg("sum", call("sum", [c("count")]), 8),
  agg("avg", call("avg", [c("amount")]), 2.25),
  agg("min", call("min", [c("count")]), -3),
  agg("min", call("min", [c("at_seconds")]), utc("2025-12-31T23:59:59Z")),
  agg("max", call("max", [c("amount")]), 9),
  agg("max", call("max", [c("day")]), utc("2026-11-01T00:00:00Z")),
  agg("median", call("median", [c("amount")]), 1.25),
  agg("percentile", call("percentile", [c("amount")], { p: 0.9 }), 7.05),
  agg("stddev", call("stddev", [c("amount")]), Math.sqrt(73.25 / 3)),
  agg("variance", call("variance", [c("amount")]), 73.25 / 3),
  agg("approx-distinct", call("approx-distinct", [c("day")]), 4),
  agg("count-if", call("count-if", [call(">", [c("count"), lit(0)])]), 2),
  agg("sum-if", call("sum-if", [c("amount"), call(">", [c("count"), lit(0)])]), 11.5),
  agg("share", call("share", [call(">", [c("count"), lit(0)])]), 0.4),
  agg("+", call("+", [call("sum", [c("count")]), call("count", [])]), 13),
];

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

describe("semantic vectors", () => {
  it("cover every function of the registry", () => {
    const covered = new Set(VECTORS.map((vector) => vector.fn));
    const missing = BUILTIN_FUNCTIONS.map((def) => def.name).filter(
      (name) => !covered.has(name) && !["now", "time-relative"].includes(name),
    );
    expect(missing).toEqual([]);
  });

  VECTORS.forEach((vector, index) => {
    it(`${vector.fn} #${index}`, async () => {
      const able = engines.filter((engine) => supports(engine, vector.fn));
      const rows = await everywhere(able, (engine) =>
        vector.aggregate
          ? tableQuery(engine, "events", { aggregations: [{ name: "v", expr: vector.expr }] })
          : tableQuery(engine, "events", {
              custom: [{ name: "v", expr: vector.expr }],
              filters: [call("=", [col("id"), lit(vector.row ?? 1)])],
              fields: [{ type: "custom", name: "v" }],
            }),
      );
      const expected =
        typeof vector.expected === "number"
          ? Number(vector.expected.toPrecision(12))
          : vector.expected;
      expect(rows).toEqual([[expected]]);
    });
  });
});

describe("support", () => {
  it("leaves out what a dialect cannot run", () => {
    const sqlite = engines.find((engine) => engine.id === "sqlite") as Engine;
    expect(supports(sqlite, "median")).toBe(false);
    expect(supports(sqlite, "percentile")).toBe(false);
    // Computed by a function Novi registers on every SQLite connection.
    expect(supports(sqlite, "stddev")).toBe(true);
    expect(supports(sqlite, "approx-distinct")).toBe(false);
    // MySQL has no aggregate for a median or a percentile, and MariaDB's are window functions only.
    const without = new Set(["sqlite", "mariadb", "mysql"]);
    for (const engine of engines) {
      expect({ engine: engine.name, median: supports(engine, "median") }).toEqual({
        engine: engine.name,
        median: !without.has(engine.id),
      });
    }
  });
});
