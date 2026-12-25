import {
  call,
  col,
  custom,
  type Expr,
  lit,
  metadataFrom,
  type QueryColumn,
  type Stage,
} from "@novi/core";
import { builtinFunctions, resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { compile, type Dialect, dialectSupport, join, sql, sqlite } from "../src/index.ts";
import { DATASOURCE, relations, tableQuery } from "./fixtures.ts";

/**
 * What a dialect may write another way than the compiler does by default,
 * each on SQLite's dialect with that one thing changed: an engine without
 * the `%` operator, one whose `WITH` takes no column list, and one that
 * computes a function of some types only.
 */

const options = { reportTimeZone: "UTC", weekStart: 1 as const };

const orders = (dialect: Dialect, stage: Stage): string =>
  compile(
    resolve(tableQuery("sqlite", "orders", stage), metadataFrom(relations("sqlite"))),
    dialect,
    options,
  ).request.text;

describe("a dialect's own remainder", () => {
  const mod: Dialect = { ...sqlite, remainder: (a, b) => sql`MOD(${a}, ${b})` };
  const stage: Stage = {
    fields: [custom("weekday"), custom("week")],
    custom: [
      { name: "weekday", expr: call("time-part", [col("created_at")], { part: "day-of-week" }) },
      { name: "week", expr: call("time-part", [col("created_at")], { part: "week-of-year" }) },
    ],
  };

  it("is what every remainder is written with", () => {
    // SQLite's own time functions hold a `%` in their formats, never as an operator.
    const operator = / % /;
    expect(orders(sqlite, stage)).toMatch(operator);
    const text = orders(mod, stage);
    expect(text).not.toMatch(operator);
    expect(text).toContain("MOD(");
  });
});

describe("a dialect whose WITH takes no column list", () => {
  const byPlace: Dialect = {
    ...sqlite,
    nativeColumns: {
      ...sqlite.nativeColumns,
      byPlace: (text, names) =>
        sql`SELECT ${join(
          names.map((name) => sql`NULL AS ${name}`),
          ", ",
        )} FROM (SELECT 1) WHERE FALSE UNION ALL (${text})`,
      invented: (name) => /^f\d+_$/.test(name),
    },
  };
  const read = (names: string[], used: string): string => {
    const columns = names.map(
      (name, index): QueryColumn => ({
        name: `field${index}`,
        displayName: name,
        reportedName: name,
        baseType: "integer",
        kind: "raw",
        role: "measure",
      }),
    );
    const resolved = resolve(
      {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "question", questionId: "q" },
        stages: [{ fields: [col(used)] }],
      },
      metadataFrom([], { q: { name: "Q", columns } }),
    );
    const text = "SELECT 1, 2";
    const query = {
      version: 1 as const,
      type: "native" as const,
      language: "sql",
      datasourceId: DATASOURCE,
      text,
      tags: [],
    };
    return compile(resolved, byPlace, {
      ...options,
      questions: { q: { type: "native", query, values: {} } },
    }).request.text;
  };
  const renamed = "AS (SELECT NULL AS c0, NULL AS c1 FROM (SELECT 1) WHERE FALSE UNION ALL (";

  it("renames repeated outputs by place", () => {
    expect(read(["a", "a"], "field1")).toContain(renamed);
  });

  it("reads by its place an output whose name the engine made for the result", () => {
    expect(read(["a", "f1_"], "field1")).toContain(renamed);
  });

  it("reads any other output by its name", () => {
    const text = read(["a", "f1_"], "field0");
    expect(text).not.toContain("UNION ALL");
    expect(text).toContain(`d0.${sqlite.quoteIdentifier("a")} AS c0`);
  });
});

describe("a function a dialect withholds from some types", () => {
  const limited: Dialect = { ...sqlite, withheld: { variance: ["float"], sum: ["float"] } };
  const variance = (of: Expr): Stage => ({
    aggregations: [{ name: "v", expr: call("variance", [of]) }],
  });
  const whole = variance(col("quantity"));
  const half = variance(call("sqrt", [col("quantity")]));

  it("is no function it has of those types", () => {
    const support = dialectSupport(limited, builtinFunctions());
    expect(support.has("variance")).toBe(true);
    expect(support.has("variance", "integer")).toBe(true);
    expect(support.has("variance", "float")).toBe(false);
    expect(support.has("avg", "float")).toBe(true);
    expect(support.has("median")).toBe(dialectSupport(sqlite, builtinFunctions()).has("median"));
  });

  it("is not written of them, though the question was resolved without knowing", () => {
    expect(orders(limited, whole)).toBe(orders(sqlite, whole));
    expect(orders(sqlite, half)).not.toBe("");
    expect(() => orders(limited, half)).toThrow(
      "SQLite cannot compute Variance of floating-point numbers.",
    );
  });

  it("is not written inside another function's expansion either", () => {
    const sumIf: Stage = {
      aggregations: [
        {
          name: "v",
          expr: call("sum-if", [
            call("sqrt", [col("quantity")]),
            call(">", [col("quantity"), lit(1)]),
          ]),
        },
      ],
    };
    expect(orders(sqlite, sumIf)).toContain("CASE WHEN");
    expect(() => orders(limited, sumIf)).toThrow(/cannot compute Sum of floating-point numbers/);
  });
});
