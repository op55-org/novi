import {
  call,
  col,
  isNoviError,
  metadataFrom,
  type NativeQuery,
  type ParameterValues,
  type QueryColumn,
  type Stage,
} from "@novi/core";
import { resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { compile, type Dialect, type NestedQuestion, sqlserver } from "../src/index.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import { forEachEngine } from "./engines.ts";
import { DATASOURCE, descriptorOf } from "./fixtures.ts";

/**
 * SQL questions read by another question, on an engine whose subqueries
 * take neither a `WITH` nor an order alone (`NativeColumns.plainSubqueries`).
 */

const PLAIN = DESCRIPTORS.filter(({ dialect }) => dialect.nativeColumns.plainSubqueries);

const column = (name: string, databaseType: string): QueryColumn => ({
  name,
  displayName: name,
  reportedName: name,
  baseType: "integer",
  databaseType,
  kind: "raw",
  role: "measure",
});

const native = (
  text: string,
  tags: NativeQuery["tags"] = [],
  values: ParameterValues = {},
): NestedQuestion => ({
  type: "native",
  query: { type: "native", version: 1, language: "sql", datasourceId: DATASOURCE, text, tags },
  values,
});

/** A statement over the question `a`, and over `b` where a stage joins it. */
function over(
  dialect: Dialect,
  questions: Record<string, NestedQuestion>,
  stage: Stage = { fields: [col("x")] },
) {
  const columns = [column("x", descriptorOf(dialect.id).types.integer)];
  const resolved = resolve(
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "question", questionId: "a" },
      stages: [stage],
    },
    metadataFrom(
      [],
      Object.fromEntries(Object.keys(questions).map((id) => [id, { name: id, columns }])),
    ),
    { keyTypes: dialect.keyTypes },
  );
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, dialect, { reportTimeZone: "UTC", weekStart: 1, questions }).request;
}

const joined: Stage = {
  joins: [
    {
      alias: "b",
      strategy: "inner",
      source: { type: "question", questionId: "b" },
      on: call("=", [col("x"), col("x", { join: "b" })]),
    },
  ],
  fields: [col("x"), col("x", { join: "b" })],
};
const itself: Stage = {
  ...joined,
  joins: joined.joins?.map((each) => ({
    ...each,
    source: { type: "question" as const, questionId: "a" },
  })),
};

const textOf = (text: string) => over(sqlserver, { a: native(text) }).text;

describe("a SQL question's text as a subquery", () => {
  it("gives the parts of its WITH to the head of the statement", () => {
    const text = textOf(
      "-- mine\nWITH n (x) AS (SELECT ')' + 'a' AS x), [m]]n] AS (SELECT * FROM n) SELECT x FROM [m]]n]",
    );
    expect(text).toMatch(
      /^WITH n \(x\) AS \(SELECT '\)' \+ 'a' AS x\),\n\[m\]\]n\] AS \(SELECT \* FROM n\),\n\w+ AS \(SELECT /,
    );
    expect(text).toContain("FROM (\nSELECT x FROM [m]]n]\n) AS ");
  });

  it("ends an order that has no limit in one that skips nothing", () => {
    expect(textOf("SELECT x FROM t ORDER BY x -- sorted")).toContain(
      "ORDER BY x -- sorted\nOFFSET 0 ROWS\n) AS ",
    );
  });

  it("leaves an order alone where a limit, a function, or a constant holds it", () => {
    for (const text of [
      "SELECT TOP 5 x FROM t ORDER BY x",
      "SELECT x FROM t ORDER BY x OFFSET 5 ROWS",
      "SELECT ROW_NUMBER() OVER (ORDER BY y) AS x FROM t",
      "SELECT 'ORDER BY' AS x /* ORDER BY */ FROM t",
      "SELECT x FROM (SELECT TOP 1 x FROM t ORDER BY x) AS u",
    ]) {
      expect(textOf(text)).toContain(`FROM (\n${text}\n) AS `);
    }
  });

  it("leaves a WITH it cannot read to the server", () => {
    const text = "WITH XMLNAMESPACES ('uri' AS n) SELECT 1 AS x";
    expect(textOf(text)).toContain(`FROM (\n${text}\n) AS `);
  });

  it("keeps each value bound, in a part and in the rest", () => {
    const tag = (name: string) => ({ name, kind: "value" as const, type: "number" as const });
    const { text, params } = over(sqlserver, {
      a: native(
        "WITH n AS (SELECT {{low}} AS x) SELECT x FROM n WHERE x < {{high}} ORDER BY x",
        [tag("low"), tag("high")],
        { low: 1, high: 9 },
      ),
    });
    expect(params).toEqual([1, 9]);
    expect(text).toContain("n AS (SELECT @p1 AS x)");
    expect(text).toContain("WHERE x < @p2 ORDER BY x\nOFFSET 0 ROWS");
  });

  it("refuses a part whose name another question's text uses", () => {
    const a = native("WITH Orders AS (SELECT 1 AS x) SELECT x FROM Orders");
    for (const b of ["SELECT x FROM orders", "SELECT x FROM [ORDERS]"]) {
      let error: unknown;
      try {
        over(sqlserver, { a, b: native(b) }, joined);
      } catch (thrown) {
        error = thrown;
      }
      expect(isNoviError(error) && error.code).toBe("invalid-query");
      expect(String(error)).toMatch(/“Orders”/);
    }
    // Not where it is only the words of a constant.
    expect(() =>
      over(sqlserver, { a, b: native("SELECT 1 AS x WHERE 'orders' = 'orders'") }, joined),
    ).not.toThrow();
  });
});

forEachEngine(
  ({ engines, descriptor, it }) => {
    it("reads a sorted question with a WITH of its own, alone and joined to itself", async () => {
      const text = "WITH n AS (SELECT 1 AS x UNION ALL SELECT 2) SELECT x FROM n ORDER BY x";
      for (const engine of engines) {
        for (const [stage, width] of [
          [undefined, 1],
          [itself, 2],
        ] as const) {
          const request = over(descriptor.dialect, { a: native(text) }, stage);
          const rows = await engine.raw(request.text, request.params, request.kinds);
          expect(rows.map((row) => row.map(Number)).sort()).toEqual(
            [1, 2].map((x) => Array(width).fill(x)),
          );
        }
      }
    });
  },
  { of: PLAIN },
);
