import type { Expr, QueryColumn, Stage } from "@novi/core";
import { call, col, custom, lit, metadataFrom } from "@novi/core";
import { lex, resolve, templateTags } from "@novi/query";
import { describe, expect, it } from "vitest";
import { bigquery, compile, param, render, sql } from "../src/index.ts";
import { DATASOURCE, relations, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";

/**
 * What must hold in BigQuery statements as text: values named by number,
 * ranges on stored times (a table is billed by the partitions a filter
 * leaves), names quoted part by part, and only syntax GoogleSQL has. The
 * suites every engine runs check answers, on an account only when
 * `NOVI_TEST_BIGQUERY_KEY` names one.
 */

const NY = "America/New_York";

/** A stage over one of the fixture's tables, its columns' types changed by `types`. */
const statement = (
  table: string,
  stage: Stage,
  { zone = NY, types = {} }: { zone?: string; types?: Record<string, string> } = {},
) => {
  const metadata = relations("bigquery").map((relation) => ({
    ...relation,
    columns: relation.columns.map((column) => ({
      ...column,
      databaseType: types[column.name] ?? column.databaseType,
    })),
  }));
  return compile(resolve(tableQuery("bigquery", table, stage), metadataFrom(metadata)), bigquery, {
    reportTimeZone: zone,
    sourceTimeZone: zone,
    weekStart: 1,
  }).request;
};

/** The SQL of one custom column over `table`. */
const written = (table: string, expr: Expr, types?: Record<string, string>): string =>
  statement(table, { custom: [{ name: "v", expr }], fields: [custom("v")] }, { types }).text;

const whereOf = (table: string, filter: Expr) => {
  const { text, params } = statement(table, { filters: [filter], fields: [col("id")] });
  return { where: text.split("\n").find((line) => line.startsWith("WHERE ")) ?? "", params };
};

describe("BigQuery statements", () => {
  it("name every value by its number, and send one used twice once", () => {
    const { text, params, kinds } = statement("orders", {
      filters: [
        call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
        call(">", [col("total"), lit(10.5)]),
        call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
        call("in", [col("quantity"), lit(1), lit(2)]),
        call(">=", [col("quantity"), lit(1)]),
      ],
      fields: [col("id")],
    });
    expect(text).not.toContain("DROP TABLE");
    expect(text).toContain("(t0.`status` = @p1)");
    expect(text).toContain("(t0.`total` > @p2)");
    expect(text).toContain("(t0.`created_at` >= @p3)");
    expect(text).toContain("t0.`quantity` IN (@p4, @p5)");
    expect(text).toContain("(t0.`quantity` >= @p4)");
    expect(params).toEqual([
      "paid'); DROP TABLE orders; --",
      10.5,
      "2026-01-15 10:00:00.000+00:00",
      1,
      2,
    ]);
    expect(kinds).toEqual(["text", "number", "instant", "integer", "integer"]);
  });

  it("keep filters ranges of the stored column, which prune partitions and clusters", () => {
    const period = (at: Expr) =>
      call("time-range", [at, lit("2026-01-01", "date"), lit("2026-01-31", "date")]);
    const range = (column: string) =>
      `WHERE ((t0.\`${column}\` >= @p1) AND (t0.\`${column}\` < @p2))`;
    const bar = (at: Expr) =>
      call("=", [
        call("time-bucket", [at], { unit: "month" }),
        lit("2026-01-01T05:00:00Z", "datetime"),
      ]);
    expect(whereOf("orders", period(col("created_at")))).toEqual({
      where: range("created_at"),
      params: ["2026-01-01 05:00:00.000+00:00", "2026-01-31 05:00:00.000+00:00"],
    });
    expect(whereOf("orders", bar(col("created_at")))).toEqual({
      where: range("created_at"),
      params: ["2026-01-01 05:00:00.000+00:00", "2026-02-01 05:00:00.000+00:00"],
    });
    expect(whereOf("events", period(col("at_local")))).toEqual({
      where: range("at_local"),
      params: ["2026-01-01 00:00:00.000", "2026-01-31 00:00:00.000"],
    });
    expect(whereOf("events", period(col("day")))).toEqual({
      where: range("day"),
      params: ["2026-01-01", "2026-01-31"],
    });
  });

  it("read when a row arrived inside a row policy, whose rows are without it", () => {
    const metadata = relations("bigquery").map((relation) => ({
      ...relation,
      columns: relation.columns.map((column) =>
        column.name === "created_at" ? { ...column, name: "_PARTITIONTIME" } : column,
      ),
    }));
    const { text } = compile(
      resolve(tableQuery("bigquery", "orders", { fields: [col("id")] }), metadataFrom(metadata)),
      bigquery,
      {
        reportTimeZone: "UTC",
        sourceTimeZone: "UTC",
        weekStart: 1,
        rowPolicy: () =>
          call(">=", [col("_PARTITIONTIME"), lit("2026-01-01T00:00:00Z", "datetime")]),
      },
    ).request;
    expect(text).toMatch(
      /\(SELECT \* FROM \S+ AS (p\d+) WHERE \(\1\.`_PARTITIONTIME` >= @p1\)\) AS t\d+/,
    );
    // The two names BigQuery reserves, and no name like them.
    const left = ["_PARTITIONTIME", "_partitiondate", "partition_time", "created_at", "_partial"];
    expect(left.filter((name) => bigquery.outsideStar?.(name))).toEqual([
      "_PARTITIONTIME",
      "_partitiondate",
    ]);
  });

  it("quote a name part by part, and escape what a quoted name may not hold", () => {
    const quote = bigquery.quoteIdentifier;
    expect(quote("orders")).toBe("`orders`");
    expect(quote("device.category")).toBe("`device`.`category`");
    expect(quote("my-project.sales")).toBe("`my-project`.`sales`");
    expect(quote("example.com:shop.sales")).toBe("`example.com:shop`.`sales`");
    expect(quote("a`b\\c")).toBe("`a\\`b\\\\c`");
    expect(quote("a..b")).toBe("`a..b`");
    expect(() => quote("")).toThrow(/empty/);
    expect(() => quote("a\u0000b")).toThrow(/cannot be written/);
  });

  it("use GoogleSQL's functions where it has no operator", () => {
    const parts = written(
      "orders",
      call("time-part", [col("created_at")], { part: "week-of-year" }),
    );
    const bins = written("orders", call("bin", [col("total")], { width: 10 }));
    for (const text of [parts, bins]) {
      expect(text).toContain("MOD(");
      expect(text).not.toMatch(/ % /);
    }
    expect(written("orders", call("/", [col("total"), col("quantity")]))).toContain(
      "SAFE_DIVIDE(CAST(t0.`total` AS FLOAT64), CAST(t0.`quantity` AS FLOAT64))",
    );
  });

  it("convert between instants and a zone's clock by naming the zone, UTC too", () => {
    const bucket = (zone: string) =>
      statement(
        "orders",
        {
          breakouts: [
            { name: "b", expr: call("time-bucket", [col("created_at")], { unit: "week" }) },
          ],
        },
        { zone },
      );
    const utc = bucket("UTC").text;
    expect(utc).toContain("DATETIME(t0.`created_at`, 'UTC')");
    expect(utc).toContain("SAFE.DATETIME_SUB(DATETIME_TRUNC(");
    const local = bucket(NY);
    expect(local.text).toMatch(/DATETIME\(t0\.`created_at`, @p\d\)/);
    expect(local.params).toContain(NY);
    // The default zone, which a project may set, is never read.
    for (const text of [utc, local.text]) {
      expect(text).not.toMatch(/\b(?:DATETIME|TIMESTAMP)\([^,()]*\)/);
    }
  });

  it("compute doubles with functions that give a missing value past the range", () => {
    expect(written("products", call("*", [col("price"), lit(2)]))).toContain(
      "SAFE_MULTIPLY(t0.`price`, @p1)",
    );
    expect(written("products", call("+", [col("price"), lit(1), lit(2)]))).toContain(
      "SAFE_ADD(SAFE_ADD(t0.`price`, @p1), @p2)",
    );
    expect(written("products", call("power", [col("price"), lit(2)]))).toContain("SAFE.POW(");
    // So a result is compared as it is, with no guard against an infinity it cannot be.
    const large = call(">", [call("power", [col("price"), lit(2)]), lit(1)]);
    expect(whereOf("products", large).where).toMatch(/^WHERE \(SAFE\.POW\(/);
    // Whole numbers with the operator, which fails past 64 bits rather than give nothing.
    expect(written("orders", call("+", [col("quantity"), lit(1)]))).toContain(
      "(t0.`quantity` + @p1)",
    );
  });

  it("multiply decimals in the type that holds every place, or refuse to", () => {
    const squared = call("*", [col("total"), col("total")]);
    expect(written("orders", squared, { total: "NUMERIC(10, 2)" })).toContain(
      "(CAST(t0.`total` AS BIGNUMERIC) * CAST(t0.`total` AS BIGNUMERIC))",
    );
    // A NUMERIC has nine places unless its type says fewer: four fit 38, five do not.
    const power = (times: number) =>
      call(
        "*",
        Array.from({ length: times }, () => col("total")),
      );
    expect(written("orders", power(4), { total: "NUMERIC" })).toContain("AS BIGNUMERIC");
    for (const [expr, type] of [
      [power(5), "NUMERIC"],
      [squared, "BIGNUMERIC"],
      [call("*", [call("*", [col("total"), lit(3)]), col("total")]), "BIGNUMERIC(40, 20)"],
    ] as const) {
      expect(() => written("orders", expr, { total: type })).toThrow(/more digits/);
    }
    // Places are known through sums and choices, so a product of one is not refused.
    const sum = call("+", [col("total"), col("total")]);
    expect(
      written("orders", call("*", [sum, call("coalesce", [col("total"), lit(0)])]), {
        total: "NUMERIC(20, 9)",
      }),
    ).toContain("AS BIGNUMERIC");
  });

  it("match text by a pattern that escapes with a backslash", () => {
    const { where, params } = whereOf(
      "orders",
      call("contains", [col("status"), lit("50%_\\É")], { caseSensitive: true }),
    );
    expect(where).toBe("WHERE (t0.`status` LIKE @p1)");
    expect(params).toEqual(["%50\\%\\_\\\\É%"]);
    // Ignoring case, a constant is folded before it is sent, and the column by the same table.
    const folded = whereOf("orders", call("starts-with", [col("status"), lit("ÉΣ")]));
    expect(folded.where).toContain("(TRANSLATE(t0.`status`, '");
    expect(folded.params).toEqual(["éσ%"]);
  });

  it("read a text column with a collation of its own, a place, and a span as plain text", () => {
    const equals = (type: string) =>
      statement(
        "orders",
        { filters: [call("=", [col("status"), lit("a")])], fields: [col("id")] },
        { types: { status: type } },
      ).text;
    expect(equals("STRING COLLATE 'und:ci'")).toContain("(COLLATE(t0.`status`, '') = @p1)");
    expect(equals("GEOGRAPHY")).toContain("(ST_ASTEXT(t0.`status`) = @p1)");
    expect(equals("INTERVAL")).toContain("(CAST(t0.`status` AS STRING) = @p1)");
    expect(equals("STRING(20)")).toContain("(t0.`status` = @p1)");
  });

  it("read a percentile from the values beside its place", () => {
    const { text, params } = statement("products", {
      aggregations: [{ name: "p", expr: call("percentile", [col("price")], { p: 0.9 }) }],
    });
    expect(text).toContain("ARRAY_AGG(");
    expect(text).toContain("IGNORE NULLS ORDER BY ");
    expect(text).toContain("[SAFE_OFFSET(CAST(FLOOR(");
    expect(params).toContain(0.9);
  });

  it("bind exact numbers its types hold, and refuse others", () => {
    expectBinding(bigquery, [
      ["9223372036854775807", "bound"],
      ["99999999999999999999999999999999999999", "bound"],
      ["0.00000000000000000000000000000000000001", "bound"],
      ["1000000000000000000000000000000000000000", "at most 38 digits before the point"],
      ["0.000000000000000000000000000000000000001", "38 after it"],
    ]);
  });
});

describe("a BigQuery question written by hand", () => {
  const read = (names: string[], used: number) => {
    const columns = names.map(
      (name, index): QueryColumn => ({
        name: `field${index}`,
        displayName: name,
        reportedName: name,
        baseType: "integer",
        databaseType: "INT64",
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
        stages: [{ fields: [col(`field${used}`)] }],
      },
      metadataFrom([], { q: { name: "Q", columns } }),
    );
    return compile(resolved, bigquery, {
      reportTimeZone: "UTC",
      weekStart: 1,
      questions: {
        q: {
          type: "native",
          query: {
            version: 1,
            type: "native",
            language: "sql",
            datasourceId: DATASOURCE,
            text: "SELECT 1",
            tags: [],
          },
          values: {},
        },
      },
    }).request.text;
  };

  it("has its outputs read by name, and by place where BigQuery made the name up", () => {
    expect(read(["total", "f0_"], 0)).toContain(
      "SELECT d0.`total` AS c0 FROM (\nSELECT 1\n) AS d0",
    );
    const byPlace =
      "AS (SELECT NULL AS c0, NULL AS c1 FROM (SELECT 1 AS one) WHERE FALSE UNION ALL (\nSELECT 1\n))";
    expect(read(["total", "f0_"], 1)).toContain(byPlace);
    expect(read(["total", "total_1"], 1)).toContain(byPlace);
    // The first of the two kept its name, which means both of them inside.
    expect(read(["total", "total_1"], 0)).toContain(byPlace);
    expect(read(["Total", "total_1"], 0)).toContain(byPlace);
    // A name of that form is a person's own where no other output has the rest of it.
    expect(read(["total", "sales_2024"], 1)).toContain("d0.`sales_2024` AS c1");
    expect(read(["sales", "sales_total"], 0)).toContain("d0.`sales` AS c0");
  });

  it("is described without a LIMIT, which would be billed for the whole read", () => {
    const described = bigquery.nativeColumns.describe(
      sql`SELECT * FROM t WHERE a = ${param("x", "text")}`,
      bigquery,
      sql`d0`,
    );
    expect(described).toMatchObject({
      text: "SELECT * FROM t WHERE a = @p1",
      params: ["x"],
      describeOnly: true,
    });
  });

  it("is read with GoogleSQL's strings, names, comments, and placeholders", () => {
    const { syntax } = bigquery;
    const names = (text: string) => templateTags(text, syntax).names;
    expect(
      names(
        "select {{a}}, '{{b}}', \"{{c}}\", `{{d}}`, '''it's {{e}}''', \"\"\"{{f}}\"\"\" # {{g}}\n, r'\\' {{h}}', {{i}} /* {{j}} */ -- {{k}}",
      ),
    ).toEqual(["a", "i"]);
    const placeholders = lex("select @name, ?, @@row_count", syntax).tokens.filter(
      (token) => token.kind === "placeholder",
    );
    expect(placeholders.length).toBeGreaterThanOrEqual(2);
  });
});

describe("BigQuery's errors", () => {
  it("are given a code and words by their reason", () => {
    const of = (reason: string, message = "") => {
      const { code, message: words } = bigquery.mapError({ reason, message });
      return [code, words];
    };
    expect(of("accessDenied")[0]).toBe("forbidden");
    expect(of("stopped")[0]).toBe("query-cancelled");
    expect(of("timeout")[0]).toBe("query-timeout");
    expect(of("backendError")[0]).toBe("datasource-unavailable");
    expect(of("invalidQuery", "int64 overflow: 9223372036854775807 + 1")).toEqual([
      "query-failed",
      expect.stringContaining("past the largest the database holds"),
    ]);
    expect(of("invalidQuery", "Syntax error")[1]).toBe("The database could not run this query.");
  });

  it("leave every statement's text to its quoting", () => {
    expect(render(sql`${param("a", "text")} = ${param("a", "text")}`, bigquery)).toMatchObject({
      text: "@p1 = @p1",
      params: ["a"],
    });
  });
});
