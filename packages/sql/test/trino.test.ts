import type {
  BaseType,
  ColumnInfo,
  Expr,
  NativeQuery,
  QueryColumn,
  Stage,
  StructuredQuery,
  TemporalStorage,
} from "@novi/core";
import { call, col, custom, lit, metadataFrom, type RelationInfo } from "@novi/core";
import { lex, resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CompileOptions,
  changedColumn,
  compile,
  type Dialect,
  param,
  raw,
  render,
  type Sql,
  sql,
  trino,
} from "../src/index.ts";
import { type Engine, isLacking } from "./engines/descriptor.ts";
import { TRINO } from "./engines/trino.ts";
import { onDuckdb } from "./engines/trino-stand-ins.ts";
import { DATASOURCE, relations, tableQuery } from "./fixtures.ts";

/**
 * What must hold in Trino statements themselves, beyond what the suites
 * every engine runs check on DuckDB with stand-ins: Trino's types for bound
 * values, filters on a column as it is stored (which its connectors read
 * partitions and files by), clauses in Trino's order, and no syntax an
 * older Trino, or Athena, refuses.
 */

const NY = "America/New_York";

const compiled = (
  table: string,
  stage: Stage,
  options: Partial<CompileOptions> = {},
  dialect: Dialect = trino,
) =>
  compile(resolve(tableQuery("trino", table, stage), metadataFrom(relations("trino"))), dialect, {
    reportTimeZone: NY,
    sourceTimeZone: "UTC",
    weekStart: 1,
    ...options,
  }).request;

const whereOf = (table: string, filter: Expr) => {
  const request = compiled(table, { filters: [filter], fields: [col("id")] });
  return {
    where: request.text.split("\n").find((line) => line.startsWith("WHERE ")) ?? "",
    params: request.params,
  };
};

const column = (
  name: string,
  baseType: ColumnInfo["baseType"],
  databaseType: string,
  temporalStorage: ColumnInfo["temporalStorage"] = null,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType,
  semanticType: null,
  temporalStorage,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

/** A table as a lake keeps one: a day of text it is partitioned by, and times finer than a millisecond. */
const HITS: RelationInfo = {
  schema: "web",
  name: "hits",
  displayName: "Hits",
  columns: [
    column("dt", "string", "varchar"),
    column("day", "date", "date", "date"),
    column("at", "datetime", "timestamp(6)", "instant"),
    column("zoned", "datetime", "timestamp(6) with time zone", "instant"),
    column("score", "float", "real"),
    column("Path", "string", "varchar(200)"),
  ],
};

const hits = (stage: Stage) => {
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: "web", table: "hits" },
    stages: [stage],
  };
  const resolved = resolve(query, metadataFrom([HITS]));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, trino, { reportTimeZone: NY, weekStart: 0 }).request;
};

const whereHits = (filter: Expr) => {
  const request = hits({ filters: [filter], fields: [col("dt")] });
  return {
    where: request.text.split("\n").find((line) => line.startsWith("WHERE ")) ?? "",
    params: request.params,
  };
};

describe("Trino statements", { meta: { engine: "trino" } }, () => {
  it("bind every value as a `?` cast to its type, never as text", () => {
    const request = compiled("orders", {
      filters: [
        call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
        call(">", [col("total"), lit(10.5)]),
        call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
        call("in", [col("quantity"), lit(1), lit(2)]),
      ],
      fields: [col("id")],
    });
    expect(request.text).not.toContain("DROP TABLE");
    expect(request.text).not.toContain("10.5");
    expect(request.text).toContain("CAST(? AS varchar)");
    expect(request.text).toContain("CAST(? AS double)");
    expect(request.text).toContain("CAST(? AS timestamp(3) with time zone)");
    expect(request.text).toContain("CAST(? AS bigint), CAST(? AS bigint)");
    expect(request.params).toEqual([
      "paid'); DROP TABLE orders; --",
      10.5,
      "2026-01-15 10:00:00.000 UTC",
      1,
      2,
    ]);
    expect(request.kinds).toEqual(["text", "number", "instant", "integer", "integer"]);
  });

  it("bind each kind in the type that holds it, a missing one too, and refuse a number past 38 digits", () => {
    const bound = (value: string | number | boolean | null, kind: Parameters<typeof param>[1]) => {
      const { text, params } = render(sql`${param(value, kind)}`, trino);
      return [text, ...params];
    };
    expect(bound("9223372036854775807", "exact")).toEqual([
      "CAST(? AS bigint)",
      "9223372036854775807",
    ]);
    expect(bound("9223372036854775808", "exact")).toEqual([
      "CAST(? AS decimal(19, 0))",
      "9223372036854775808",
    ]);
    expect(bound("-12.50", "exact")).toEqual(["CAST(? AS decimal(4, 2))", "-12.50"]);
    expect(() => bound("1".repeat(39), "exact")).toThrow(/38 digits/);
    expect(bound(true, "boolean")).toEqual(["CAST(? AS boolean)", true]);
    expect(bound("2026-01-15", "date")).toEqual(["CAST(? AS date)", "2026-01-15"]);
    expect(bound("2026-01-15T10:00:00.123", "local")).toEqual([
      "CAST(? AS timestamp(3))",
      "2026-01-15 10:00:00.123",
    ]);
    for (const kind of ["text", "integer", "number", "exact", "local", "instant"] as const) {
      expect(bound(null, kind).slice(1)).toEqual([null]);
    }
  });

  it("quote every name, a quote in it doubled", () => {
    expect(trino.quoteIdentifier('a"b')).toBe('"a""b"');
    expect(hits({ fields: [col("Path")] }).text).toContain('t0."Path"');
  });

  it("filter a partition's text and a day as they are stored", () => {
    expect(whereHits(call("=", [col("dt"), lit("2026-01-15")]))).toEqual({
      where: `WHERE (t0."dt" = CAST(? AS varchar))`,
      params: ["2026-01-15"],
    });
    expect(
      whereHits(
        call("time-range", [col("day"), lit("2026-01-01", "date"), lit("2026-02-01", "date")]),
      ),
    ).toEqual({
      where: `WHERE ((t0."day" >= CAST(? AS date)) AND (t0."day" < CAST(? AS date)))`,
      params: ["2026-01-01", "2026-02-01"],
    });
  });

  it("filter a time as it is stored: with a reading where it has no zone, a range where it is finer", () => {
    const month = (name: string) =>
      call("time-range", [col(name), lit("2026-01-01", "date"), lit("2026-02-01", "date")]);
    expect(whereHits(month("at"))).toEqual({
      where: `WHERE ((t0."at" >= CAST(? AS timestamp(3))) AND (t0."at" < CAST(? AS timestamp(3))))`,
      params: ["2026-01-01 05:00:00.000", "2026-02-01 05:00:00.000"],
    });
    const zoned = "CAST(? AS timestamp(3) with time zone)";
    expect(whereHits(month("zoned"))).toEqual({
      where: `WHERE ((t0."zoned" >= ${zoned}) AND (t0."zoned" < ${zoned}))`,
      params: ["2026-01-01 05:00:00.000 UTC", "2026-02-01 05:00:00.000 UTC"],
    });
    // The rows a shown time stands for, which hold microseconds.
    expect(
      whereHits(call("=", [col("zoned"), lit("2026-01-01T00:00:00.123Z", "datetime")])),
    ).toEqual({
      where: `WHERE ((t0."zoned" >= ${zoned}) AND (t0."zoned" < ${zoned}))`,
      params: ["2026-01-01 00:00:00.123 UTC", "2026-01-01 00:00:00.124 UTC"],
    });
    // The fixture's own hold milliseconds, so one time is one value.
    expect(
      whereOf("orders", call("=", [col("created_at"), lit("2026-01-01T00:00:00Z", "datetime")]))
        .where,
    ).toBe(`WHERE (t0."created_at" = ${zoned})`);
  });

  it("read a real as the double that is its value, and one that is not finite as missing", () => {
    const { text } = hits({ aggregations: [{ name: "sum", expr: call("sum", [col("score")]) }] });
    expect(text).toContain('SUM(CAST(t0."score" AS double))');
    const { where } = whereHits(call("<", [col("score"), lit(1.5)]));
    expect(where).toContain('CAST(t0."score" AS double) < CAST(? AS double)');
    expect(where).toContain('CAST(t0."score" AS double) > -INFINITY()');
  });

  it("write OFFSET before LIMIT, which is where Trino reads it", () => {
    const { text } = compiled("orders", { fields: [col("id")] }, { maxRows: 11, offset: 20 });
    expect(text).toMatch(/OFFSET 20 LIMIT 11\s*$/);
  });

  it("use nothing a version before `IS TRUE`, or Athena, refuses", () => {
    const { text } = compiled("orders", {
      filters: [
        call("!=", [col("status"), lit("paid")]),
        call("not", [call("=", [col("id"), lit(1)])]),
      ],
      breakouts: [
        { name: "week", expr: call("time-bucket", [col("created_at")], { unit: "week" }) },
      ],
      aggregations: [
        { name: "share", expr: call("share", [call("=", [col("status"), lit("paid")])]) },
        { name: "n", expr: call("approx-distinct", [col("status")]) },
      ],
    });
    expect(text).not.toMatch(/IS (?:NOT )?TRUE/);
    expect(text).not.toMatch(/ENDS_WITH|FILTER \(/i);
    expect(text).toContain("NOT COALESCE(");
    expect(text).toContain("GROUP BY 1");
  });

  it("end a pattern at the end of the text, not before a final line break", () => {
    const { text } = compiled("orders", {
      custom: [
        { name: "n", expr: call("to-number", [col("status")]) },
        { name: "t", expr: call("trim", [col("status")]) },
      ],
      fields: [custom("n"), custom("t")],
    });
    for (const token of text.match(/'(?:[^']|'')*'/g) ?? []) expect(token).not.toMatch(/\$'$/);
    expect(text).toContain("'\\A +| +\\z'");
  });

  it("read an interval as its text where a text function meets it, of either family", () => {
    const about = (databaseType: string) =>
      metadataFrom([
        {
          schema: "s",
          name: "x",
          displayName: "X",
          columns: [column("a", "string", databaseType)],
        },
      ]);
    for (const type of ["interval day to second", "interval year to month"]) {
      for (const [fn, args] of [
        ["length", [col("a")]],
        ["upper", [col("a")]],
        ["concat", [col("a"), lit("!")]],
      ] as const) {
        const question: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: "s", table: "x" },
          stages: [{ custom: [{ name: "v", expr: call(fn, [...args]) }], fields: [custom("v")] }],
        };
        const { text } = compile(resolve(question, about(type)), trino, {
          reportTimeZone: "UTC",
          weekStart: 1,
        }).request;
        expect(text, `${fn} of ${type}`).toContain('CAST(t0."a" AS varchar)');
        expect(text).not.toMatch(/(?:LENGTH|REPLACE|COALESCE)\(t0\."a"/);
      }
    }
  });

  it("read an output without a name by its place, and names that differ in case as one", () => {
    const native = (text: string): NativeQuery => ({
      version: 1,
      type: "native",
      language: "sql",
      datasourceId: DATASOURCE,
      text,
      tags: [],
    });
    const built = (names: string[], text: string) => {
      const columns = names.map(
        (name, index): QueryColumn => ({
          name: `field${index}`,
          displayName: name,
          reportedName: name,
          baseType: "integer",
          databaseType: "bigint",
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
          stages: [{ fields: [col("field0")] }],
        },
        metadataFrom([], { q: { name: "Q", columns } }),
      );
      return compile(resolved, trino, {
        reportTimeZone: "UTC",
        weekStart: 1,
        questions: { q: { type: "native", query: native(text), values: {} } },
      });
    };
    const unnamed = built(["_col0"], "SELECT count(*) FROM web.hits");
    expect(unnamed.request.text).toMatch(/ \(c0\) AS \(\nSELECT count\(\*\) FROM web\.hits\n\)/);
    expect(unnamed.request.text).not.toContain('"_col0"');
    const read = unnamed.native?.[0];
    if (read === undefined) throw new Error("The question reads no SQL question.");
    const described = { name: "_col0", baseType: "integer", databaseType: "bigint" } as const;
    expect(changedColumn(read, [described], trino)).toBeNull();
    const alike = built(["n", "N"], 'SELECT 1 AS n, 2 AS "N"');
    expect(alike.request.text).toMatch(/ \(c0, \w+\) AS \(/);
  });

  it("read a stored time as missing past what a result, or the type instants are converted to, holds", () => {
    const zones = {
      reportTimeZone: "America/New_York",
      sourceTimeZone: "UTC",
      weekStart: 1,
    } as const;
    const present = (
      baseType: BaseType,
      databaseType: string,
      temporalStorage: TemporalStorage,
    ) => {
      const kept = { displayName: "T", baseType, databaseType, temporalStorage };
      const test = trino.keyPresent?.(raw("t"), kept, zones, "reference");
      if (test === undefined) return undefined;
      const { text, params } = render(test, trino);
      return [text, ...params];
    };
    expect(present("date", "date", "date")).toEqual([
      "(t BETWEEN CAST(? AS date) AND CAST(? AS date))",
      "-271821-04-22",
      "275760-09-12",
    ]);
    const readings = "(t >= CAST(? AS timestamp(3)) AND t < CAST(? AS timestamp(3)))";
    expect(present("datetime", "timestamp(6)", "local")).toEqual([
      readings,
      "-271821-04-20 00:00:00.000",
      "275760-09-13 00:00:00.001",
    ]);
    // 2^51 milliseconds from 1970, either way.
    const ends = ["-069387-04-22 03:45:14.752", "73326-09-11 20:14:45.248"];
    expect(present("datetime", "timestamp(6)", "instant")).toEqual([readings, ...ends]);
    const bound = "CAST(CAST(? AS varchar) AS timestamp(6) with time zone)";
    expect(present("datetime", "timestamp(6) with time zone", "instant")).toEqual([
      `(t >= ${bound} AND t < ${bound})`,
      ...ends.map((end) => `${end} UTC`),
    ]);
    // The type itself holds none past them.
    expect(present("datetime", "timestamp(3) with time zone", "instant")).toBeUndefined();
  });

  it("convert to an instant by a cast that gives a missing value where it cannot", () => {
    const { time } = trino;
    const of = (value: Sql) => render(value, trino).text;
    const local = raw("t");
    for (const text of [
      of(time.output(local, "instant")),
      of(time.toLocal(local, "Europe/Paris")),
      of(time.epochMilliseconds(local)),
      ...["UTC", "Europe/Paris"].map((zone) => of(time.fromLocal(local, zone))),
      of(time.shownLocal?.(local, "Europe/Paris") ?? raw("no reading")),
    ]) {
      expect(text).toContain(
        "TRY_CAST(DATE_TRUNC('millisecond', t) AS timestamp(3) with time zone)",
      );
      // Nothing reads the time but that cast: every other step takes what it gives.
      expect(text.replaceAll("TRY_CAST(DATE_TRUNC('millisecond', t)", "")).not.toMatch(/\bt\b/);
    }
  });

  it("are read by its own lexer: `?` a placeholder, no comment within a comment, `$$` strings", () => {
    const kinds = lex(
      "SELECT ? , 'it''s ?', \"a?b\" /* /* ? */ , $$ ? $$",
      trino.syntax,
    ).tokens.map((token) => token.kind);
    expect(kinds.filter((kind) => kind === "placeholder")).toHaveLength(1);
  });
});

/** The engine Trino's cases run on: the stand-in, or a server where one is named. */
async function opened(): Promise<Engine> {
  const engine = await TRINO.instances[0]?.open();
  if (engine === undefined || isLacking(engine)) {
    throw new Error("Trino has no engine to run on.");
  }
  return engine;
}

describe("Trino's answers", { meta: { engine: "trino" } }, () => {
  let engine: Engine;
  beforeAll(async () => {
    engine = await opened();
  });
  afterAll(() => engine.close());

  const context = { sourceZone: "UTC", type: "datetime" } as const;
  const one = async (value: Sql): Promise<number | null> => {
    const { text, params, kinds } = render(sql`SELECT ${value} AS v`, trino);
    const [row] = await engine.raw(text, params, kinds);
    return row?.[0] === null ? null : Number(row?.[0]);
  };

  it("add a count past 32 bits, which date_add refuses before version 480, in two units", async () => {
    const { read, epochMilliseconds } = trino.time;
    const back = (ms: number) =>
      one(epochMilliseconds(read(param(ms, "number"), "epoch-ms", context).sql));
    for (const ms of [0, 1, -1, 1_704_067_200_123, -1_704_067_200_123, 253_402_300_799_999]) {
      expect(await back(ms), String(ms)).toBe(ms);
    }
    const seconds = read(param(1_704_067_200.5, "number"), "epoch-seconds", context).sql;
    expect(await one(epochMilliseconds(seconds))).toBe(1_704_067_200_500);
    // Past what Trino holds there is no time.
    for (const none of [2 ** 51, -(2 ** 51), 1e300]) expect(await back(none)).toBeNull();
    const moved = trino.time.addMinutes(raw("FROM_UNIXTIME(0)"), param(3_000_000_001, "integer"));
    expect(await one(epochMilliseconds(moved))).toBe(3_000_000_001 * 60_000);
  });
});

describe("the stand-ins", { meta: { engine: "trino" } }, () => {
  it("fail on a count past 32 bits, as date_add does before version 480", async () => {
    const engine = await opened();
    try {
      if (engine.standIn === undefined) return;
      const asked = "SELECT DATE_ADD('millisecond', 1704067200000, FROM_UNIXTIME(0)) AS t";
      await expect(engine.raw(asked, [], [])).rejects.toThrow(/INT32/);
    } finally {
      await engine.close();
    }
  });

  it("write a call anew, inside others and beside strings that look like one", () => {
    expect(onDuckdb("SELECT DATE_ADD('day', -1, a.\"DATE_ADD(\"), 'DATE_ADD(' FROM t")).toBe(
      "SELECT (a.\"DATE_ADD(\" + TO_DAYS(CAST(-1 AS INTEGER))), 'DATE_ADD(' FROM t",
    );
    expect(
      onDuckdb(
        "CAST(AT_TIMEZONE(TRY_CAST(DATE_TRUNC('millisecond', x) AS timestamp(3) with time zone), CAST(? AS varchar)) AS timestamp(3))",
      ),
    ).toBe("TIMEZONE(CAST($1 AS varchar), TRY_CAST(DATE_TRUNC('millisecond', x) AS TIMESTAMPTZ))");
    // Values keep the places they are bound in, though the calls name them in another order.
    expect(onDuckdb("SELECT '?', WITH_TIMEZONE(CAST(? AS timestamp(3)), ?), ?")).toBe(
      "SELECT '?', TIMEZONE($2, CAST($1 AS TIMESTAMP)), $3",
    );
    expect(onDuckdb("SELECT * FROM (\nSELECT 1 AS x, 2 AS x\n) AS d0 LIMIT 0")).toBe(
      "(\nSELECT 1 AS x, 2 AS x\n) LIMIT 0",
    );
  });
});
