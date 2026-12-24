import type { ColumnInfo, Expr, RelationInfo, Stage } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { lex, resolve, templateFromStatement } from "@novi/query";
import { describe, expect, it } from "vitest";
import { addExact, multiplyExact } from "../src/dialects/databricks-exact.ts";
import { compile, databricks, tryCompile } from "../src/index.ts";
import { raw, render } from "../src/sql.ts";
import { relations, schemaOf, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";

/**
 * What must hold in Databricks statements themselves. Nothing stands in
 * for a warehouse, so what its SQL means is checked only where one is given
 * (`NOVI_TEST_DATABRICKS_URL`), by the suites every engine runs; here the
 * text is held to what Databricks' reference says: what may not be asked of
 * the session, whose zone and `ANSI_MODE` an administrator may set, and the
 * digits a decimal keeps.
 */

const NY = "America/New_York";

const compiled = (table: string, stage: Stage, zone = NY, tables = relations("databricks")) =>
  compile(resolve(tableQuery("databricks", table, stage), metadataFrom(tables)), databricks, {
    reportTimeZone: zone,
    sourceTimeZone: zone,
    weekStart: 1,
  }).request;

const whereOf = (table: string, filter: Expr, tables?: RelationInfo[]) => {
  const request = compiled(table, { filters: [filter], fields: [col("id")] }, NY, tables);
  const where = request.text.split("\n").find((line) => line.startsWith("WHERE ")) ?? "";
  return { where, params: request.params, kinds: request.kinds };
};

/** The fixture's tables with one column of one of them changed. */
const withColumn = (table: string, column: string, info: Partial<ColumnInfo>): RelationInfo[] =>
  relations("databricks").map((each) =>
    each.name !== table
      ? each
      : {
          ...each,
          columns: each.columns.map((own) => (own.name === column ? { ...own, ...info } : own)),
        },
  );

describe("Databricks statements", () => {
  it("name a table by its catalog, its schema, and itself, each quoted apart", () => {
    const [catalog, schema] = (schemaOf("databricks") ?? "").split(".");
    const request = compiled("orders", { fields: [col("id")] });
    expect(request.text).toContain(`FROM \`${catalog}\`.\`${schema}\`.\`orders\` AS t0`);
    expect(databricks.quoteIdentifier("a`b.c")).toBe("`a``b.c`");
    expect(() => databricks.quoteIdentifier("a\u0000b")).toThrow(/cannot be written/);
  });

  it("bind every value as a named parameter, whose type its kind says", () => {
    const { where, params, kinds } = whereOf(
      "orders",
      call("and", [
        call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
        call(">", [col("total"), lit(10.5)]),
        call(">", [col("total"), lit(1e300)]),
        call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
        call("in", [col("quantity"), lit(1), lit(2)]),
      ]),
    );
    expect(where).not.toContain("DROP TABLE");
    expect(where).toContain("(t0.`status` = :p1)");
    // A column of decimals is compared with the digits written, not with a double.
    expect(where).toContain("(t0.`total` > CAST(:p2 AS DECIMAL(3,1)))");
    expect(where).toContain("(t0.`total` > :p3)");
    expect(where).toContain("(t0.`created_at` >= :p4)");
    expect(where).toContain("t0.`quantity` IN (:p5, :p6)");
    expect(params).toEqual([
      "paid'); DROP TABLE orders; --",
      "10.5",
      1e300,
      "2026-01-15T10:00:00.000Z",
      1,
      2,
    ]);
    expect(kinds).toEqual(["text", "exact", "number", "instant", "integer", "integer"]);
  });

  it("write a value used twice once, and copy it into the editor as one tag", () => {
    const request = compiled("orders", {
      custom: [{ name: "dear", expr: call(">", [col("quantity"), lit(3)]) }],
      filters: [call(">", [col("quantity"), lit(3)])],
      fields: [col("id"), { type: "custom", name: "dear" } as never],
    });
    expect(request.params).toEqual([3]);
    const copy = templateFromStatement(request, databricks.syntax);
    expect(copy.tags).toHaveLength(1);
    expect(copy.text.match(/\{\{value1\}\}/g)).toHaveLength(2);
  });

  it("keep filters ranges of the stored column: a period, a day, and a clicked month bar", () => {
    const period = (at: Expr) =>
      call("time-range", [at, lit("2026-01-01", "date"), lit("2026-01-31", "date")]);
    const daily = (at: Expr) => call("=", [at, lit("2026-01-15", "date")]);
    const bar = (at: Expr) =>
      call("=", [
        call("time-bucket", [at], { unit: "month" }),
        lit("2026-01-01T05:00:00Z", "datetime"),
      ]);
    const range = (column: string) =>
      `WHERE ((t0.\`${column}\` >= :p1) AND (t0.\`${column}\` < :p2))`;
    const cases: { table: string; column: string; kind: string; bounds: unknown[][] }[] = [
      {
        table: "orders",
        column: "created_at",
        kind: "instant",
        bounds: [
          ["2026-01-01T05:00:00.000Z", "2026-01-31T05:00:00.000Z"],
          ["2026-01-15T05:00:00.000Z", "2026-01-16T05:00:00.000Z"],
          ["2026-01-01T05:00:00.000Z", "2026-02-01T05:00:00.000Z"],
        ],
      },
      {
        table: "events",
        column: "at_local",
        kind: "local",
        bounds: [
          ["2026-01-01 00:00:00.000", "2026-01-31 00:00:00.000"],
          ["2026-01-15 00:00:00.000", "2026-01-16 00:00:00.000"],
          ["2026-01-01 00:00:00.000", "2026-02-01 00:00:00.000"],
        ],
      },
      {
        table: "events",
        column: "at_ms",
        kind: "integer",
        bounds: [
          [1767243600000, 1769835600000],
          [1768453200000, 1768539600000],
          [1767243600000, 1769922000000],
        ],
      },
    ];
    for (const { table, column, kind, bounds } of cases) {
      [period, daily, bar].forEach((filter, index) => {
        expect({ column, index, ...whereOf(table, filter(col(column))) }).toEqual({
          column,
          index,
          where: range(column),
          params: bounds[index],
          kinds: [kind, kind],
        });
      });
    }
  });

  it("ask nothing of the session's zone or its ANSI mode", () => {
    const text = (fn: string, args: Expr[], options?: Record<string, unknown>) =>
      call(fn, args, options as never);
    const custom = [
      text("time-add", [col("at_text"), lit(3)], { unit: "day" }),
      text("time-add", [col("at_seconds"), lit(3)], { unit: "hour" }),
      text("time-add", [col("at_local"), lit(3)], { unit: "month" }),
      text("time-diff", [col("at_seconds"), col("at_ms")], { unit: "hour" }),
      text("time-diff", [col("at_local"), col("at_ms")], { unit: "month" }),
      text("time-part", [col("at_ms")], { part: "hour-of-day" }),
      text("time-part", [col("at_ms")], { part: "day-of-week" }),
      text("concat", [col("label"), col("count"), col("amount")]),
      text("to-number", [col("label")]),
      text("round", [col("amount"), lit(1)]),
      text("floor", [col("amount")]),
      text("+", [col("count"), lit(1)]),
    ].map((expr, index) => ({ name: `x${index}`, expr }));
    const units = ["minute", "hour", "day", "week", "month", "quarter", "year"] as const;
    const statements = [
      compiled("events", {
        custom,
        fields: custom.map(({ name }) => ({ type: "custom", name }) as never),
      }),
      ...units.map((unit) =>
        compiled("orders", {
          breakouts: [{ name: "at", expr: text("time-bucket", [col("created_at")], { unit }) }],
          aggregations: [{ name: "n", expr: text("count", []) }],
        }),
      ),
    ];
    for (const { text: written } of statements) {
      for (const banned of [
        // Truncates to a TIMESTAMP, in the session's zone.
        /\bDATE_TRUNC\b/i,
        /\bCURRENT_DATE\b/i,
        // A TIMESTAMP and a reading converted into each other, or a part of a TIMESTAMP.
        /AS TIMESTAMP\)/i,
        /\b(?:FROM|TO)_UTC_TIMESTAMP\b/i,
        /\b(?:HOUR|MINUTE|YEAR|DAY)\(/i,
        /EXTRACT\([A-Z]+ FROM t0\.`created_at`\)/,
        /CAST\(t0\.`created_at`/,
        // Text that is no number is an error where the mode is on.
        /(?<!TRY_)CAST\((?:SUBSTR|TRIM)/i,
        // A doubled quote is no quote.
        /[^']''[^',) ]/,
      ]) {
        expect({ banned: String(banned), found: banned.exec(written)?.[0] }).toEqual({
          banned: String(banned),
          found: undefined,
        });
      }
    }
    // The three values CONVERT_TIMEZONE takes: from UTC alone, on a reading.
    const text0 = statements[0]?.text ?? "";
    expect(text0).toContain("CONVERT_TIMEZONE('UTC', :p");
    expect(text0).not.toMatch(/CONVERT_TIMEZONE\(:p/);
  });

  it("hand times over as text: an instant as its reading on UTC, a day as it is", () => {
    const request = compiled("events", {
      fields: [col("at_seconds"), col("at_local"), col("day")],
    });
    expect(request.text).toMatch(/CAST\(\(TIMESTAMP_NTZ'1970-01-01 00:00:00' \+ .* AS STRING\)/);
    expect(request.text).toContain("CAST(t0.`at_local` AS STRING)");
    expect(request.text).toContain("t0.`day` AS ");
  });

  it("match text by functions that take no pattern, folding both sides by Novi's own table", () => {
    expect(
      whereOf("products", call("contains", [col("title"), lit("100%")], { caseSensitive: true }))
        .where,
    ).toBe("WHERE CONTAINS(t0.`title`, :p1)");
    const folded = whereOf("products", call("ends-with", [col("title"), lit("Ab")])).where;
    expect(folded).toMatch(/^WHERE ENDSWITH\(TRANSLATE\(t0\.`title`, .*TRANSLATE\(:p1, /);
    expect(folded).not.toMatch(/\bLOWER\b/i);
  });

  it("read text of another collation by its bytes, and compare one value as stored too", () => {
    const tables = withColumn("orders", "status", {
      databaseType: "STRING COLLATE UNICODE_CI",
    });
    expect(whereOf("orders", call("=", [col("status"), lit("paid")]), tables).where).toBe(
      "WHERE ((t0.`status` = :p1) AND ((t0.`status` COLLATE UTF8_BINARY) = :p1))",
    );
    const grouped = compiled(
      "orders",
      { breakouts: [{ name: "status", expr: col("status") }] },
      NY,
      tables,
    ).text;
    expect(grouped).toContain("(t0.`status` COLLATE UTF8_BINARY) AS c0");
  });

  it("leave out infinities and NaN, which Databricks sorts above every number", () => {
    const { where } = whereOf("events", call("<", [col("amount"), lit(3)]));
    expect(where).toBe("WHERE (t0.`amount` < :p1 AND t0.`amount` > CAST('-Infinity' AS DOUBLE))");
    const above = whereOf("events", call(">", [col("amount"), lit(3)])).where;
    expect(above).toBe("WHERE (t0.`amount` > :p1 AND t0.`amount` < CAST('Infinity' AS DOUBLE))");
    // Two FLOATs would be computed as FLOATs.
    const single = withColumn("events", "amount", { databaseType: "FLOAT" });
    const doubled = compiled(
      "events",
      {
        custom: [{ name: "twice", expr: call("*", [col("amount"), col("amount")]) }],
        fields: [{ type: "custom", name: "twice" } as never],
      },
      NY,
      single,
    ).text;
    expect(doubled).toContain("(CAST(t0.`amount` AS DOUBLE) * CAST(t0.`amount` AS DOUBLE))");
  });

  it("compute a median of a literal's fraction, and offer no variance", () => {
    const request = compiled("events", {
      aggregations: [
        { name: "middle", expr: call("median", [col("amount")]) },
        { name: "high", expr: call("percentile", [col("count")], { p: 0.95 }) },
      ],
    });
    expect(request.text).toContain("PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ");
    expect(request.text).toContain(
      "PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY CAST(t0.`count` AS DOUBLE))",
    );
    const spread = tryCompile(
      resolve(
        tableQuery("databricks", "events", {
          aggregations: [{ name: "spread", expr: call("stddev", [col("amount")]) }],
        }),
        metadataFrom(relations("databricks")),
      ),
      databricks,
      { reportTimeZone: "UTC", weekStart: 1 },
    );
    expect(spread.ok).toBe(false);
  });
});

/** Operands of `precision` digits, `scale` of them places. */
const number = (name: string, precision: number, scale: number) => ({
  sql: raw(name),
  digits: { precision, scale },
});
const written = (result: ReturnType<typeof addExact>) =>
  result === null ? null : { text: render(result.sql, databricks).text, ...result.digits };

describe("Databricks' exact numbers", () => {
  it("add and subtract as they are while the result's type holds every digit", () => {
    expect(written(addExact(number("a", 10, 2), number("b", 12, 5), "+"))).toEqual({
      text: "(a + b)",
      precision: 14,
      scale: 5,
    });
    expect(written(addExact(number("a", 37, 10), number("b", 37, 10), "-"))).toEqual({
      text: "(a - b)",
      precision: 38,
      scale: 10,
    });
    // The engine would drop a place for the carry: both are made decimals it leaves whole.
    expect(written(addExact(number("a", 38, 10), number("b", 19, 0), "-"))).toEqual({
      text: "(CAST(a AS DECIMAL(37,10)) - CAST(b AS DECIMAL(37,10)))",
      precision: 38,
      scale: 10,
    });
    expect(written(addExact(number("a", 38, 0), number("b", 38, 0), "+"))).toEqual({
      text: "(a + b)",
      precision: 38,
      scale: 0,
    });
    expect(addExact(number("a", 38, 38), number("b", 10, 2), "+")).toBeNull();
  });

  it("multiply with every place kept, narrowing whole digits, or not at all", () => {
    expect(written(multiplyExact(number("a", 18, 2), number("b", 18, 4)))).toEqual({
      text: "(a * b)",
      precision: 37,
      scale: 6,
    });
    // The factor declared with fewer whole digits keeps them all; the other, what is left of 37.
    expect(written(multiplyExact(number("a", 38, 2), number("b", 10, 2)))).toEqual({
      text: "(CAST(a AS DECIMAL(27,2)) * b)",
      precision: 38,
      scale: 4,
    });
    expect(written(multiplyExact(number("a", 28, 4), number("b", 28, 4)))).toEqual({
      text: "(CAST(a AS DECIMAL(19,4)) * CAST(b AS DECIMAL(18,4)))",
      precision: 38,
      scale: 8,
    });
    // Whole numbers have no places to lose.
    expect(written(multiplyExact(number("a", 38, 0), number("b", 19, 0)))?.text).toBe("(a * b)");
    // 36 places leave one whole digit for the two.
    expect(multiplyExact(number("a", 38, 18), number("b", 38, 18))).toBeNull();
  });

  const amounts = (type: string) => withColumn("orders", "total", { databaseType: type });
  const computed = (expr: Expr, tables?: RelationInfo[]) =>
    tryCompile(
      resolve(
        tableQuery("databricks", "orders", {
          custom: [{ name: "x", expr }],
          fields: [{ type: "custom", name: "x" } as never],
        }),
        metadataFrom(tables ?? relations("databricks")),
      ),
      databricks,
      { reportTimeZone: "UTC", weekStart: 1 },
    );

  it("compute whole numbers as decimals, which never wrap", () => {
    const sum = computed(call("+", [col("quantity"), col("id")]));
    expect(sum.ok && sum.query.request.text).toContain(
      "(CAST(t0.`quantity` AS DECIMAL(19,0)) + CAST(t0.`id` AS DECIMAL(19,0)))",
    );
    const total = compiled("orders", {
      aggregations: [{ name: "all", expr: call("sum", [col("quantity")]) }],
    });
    expect(total.text).toContain("SUM(CAST(t0.`quantity` AS DECIMAL(19,0)))");
  });

  it("refuse a product no decimal holds, naming its columns and another way", () => {
    const squared = computed(call("*", [col("total"), col("total")]), amounts("DECIMAL(38,18)"));
    expect(squared.ok).toBe(false);
    if (!squared.ok) {
      expect(squared.diagnostics.map((each) => each.message)).toEqual([
        expect.stringMatching(/^Databricks cannot multiply “Total” exactly.*“As a number”/),
      ]);
    }
    const unknown = computed(call("*", [col("total"), col("total")]), amounts("VARIANT"));
    expect(unknown.ok).toBe(false);
  });

  it("compare exact numbers whose common type would round one of them as decimals that hold both", () => {
    const wide = withColumn("orders", "total", { databaseType: "DECIMAL(38,0)" });
    expect(whereOf("orders", call(">", [col("total"), lit(10.5)]), wide).where).toBe(
      "WHERE (CAST(t0.`total` AS DECIMAL(38,1)) > CAST(:p1 AS DECIMAL(3,1)))",
    );
  });

  it("bind exact numbers as written, up to 38 digits", () => {
    expect(databricks.bind(1, "12.50", "exact")).toEqual({
      text: "CAST(:p1 AS DECIMAL(4,2))",
      value: "12.50",
    });
    expectBinding(databricks, [
      ["99999999999999999999999999999999999999", "bound"],
      [`0.${"1".repeat(38)}`, "bound"],
      [`1.${"1".repeat(38)}`, "up to 38 digits"],
      ["100000000000000000000000000000000000000", "up to 38 digits"],
    ]);
  });
});

describe("Databricks' SQL, as it declares it", () => {
  const texts = (sql: string) =>
    lex(sql, databricks.syntax).tokens.map((token) =>
      token.kind === "text" ? token.text : token.kind,
    );

  it("has strings in either quote, raw strings, names in backticks, and paths into a value", () => {
    expect(texts("SELECT 'a\\';b', \"it's;\", `x;y`")).toHaveLength(1);
    // Nothing escapes in a raw string, so this ends at its second quote.
    expect(texts("SELECT r'\\'; DROP TABLE t")).toEqual([
      "SELECT r'\\'",
      "separator",
      " DROP TABLE t",
    ]);
    expect(texts("SELECT `doc`:owner.name, doc:items[0]::STRING")).toHaveLength(1);
    expect(texts("SELECT /* a /* ; */ ; */ 1")).toHaveLength(1);
    expect(texts("SELECT :mine, ?")).toContain("placeholder");
  });
});

describe("Databricks' errors", () => {
  const mapped = (message: string, sqlState?: string) => {
    const error = databricks.mapError(Object.assign(new Error(message), { sqlState }));
    expect(isNoviError(error)).toBe(true);
    return { code: error.code, message: error.message };
  };

  it("say what a person can do", () => {
    const past = /past the largest the database holds/;
    expect(mapped("[ARITHMETIC_OVERFLOW] Overflow", "22003").message).toMatch(past);
    expect(mapped("[NUMERIC_VALUE_OUT_OF_RANGE.WITH_SUGGESTION] 1").message).toMatch(past);
    expect(mapped("[INSUFFICIENT_PERMISSIONS] no SELECT", "42501").code).toBe("forbidden");
    expect(mapped("Statement was canceled").code).toBe("query-cancelled");
    expect(mapped("[PARSE_SYNTAX_ERROR] near 'x'", "42601").code).toBe("query-failed");
  });
});

it("reads both kinds of timestamp a result reports", () => {
  const read = (type: string) =>
    databricks.nativeTimes.find(({ pattern }) => pattern.test(type))?.time;
  expect(read("TIMESTAMP")).toBe("instant");
  expect(read("TIMESTAMP(9)")).toBe("instant");
  expect(read("TIMESTAMP_NTZ")).toBe("source-local");
  expect(read("TIME(6)")).toBeUndefined();
});
