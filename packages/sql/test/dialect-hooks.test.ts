import { call, col, custom, metadataFrom, type QueryColumn, type Stage } from "@novi/core";
import { resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { compile, type Dialect, join, sql, sqlite } from "../src/index.ts";
import { DATASOURCE, relations, tableQuery } from "./fixtures.ts";

/**
 * What a dialect may write another way than the compiler does by default,
 * each on SQLite's dialect with that one thing changed: an engine without
 * the `%` operator, and one whose `WITH` takes no column list.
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
