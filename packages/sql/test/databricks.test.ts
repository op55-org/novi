import type { ColumnInfo, Expr, RelationInfo, Stage } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { lex, resolve, templateFromStatement } from "@novi/query";
import { describe, expect, it } from "vitest";
import { compute, type TestTable, write } from "../../../scripts/databricks-test-decimals.ts";
import { addExact, multiplyExact } from "../src/dialects/databricks-exact.ts";
import type { Digits } from "../src/dialects/exact.ts";
import { compile, databricks, tryCompile } from "../src/index.ts";
import { raw, render } from "../src/sql.ts";
import { relations, schemaOf, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";
import { between, mulberry32, pick } from "./random.ts";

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
        call(">", [col("total"), lit(3)]),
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
      3,
      "2026-01-15T10:00:00.000Z",
      1,
      2,
    ]);
    expect(kinds).toEqual(["text", "exact", "integer", "instant", "integer", "integer"]);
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

  it("count a time past the calendar a result shows as missing, at either end", () => {
    const present = (table: string, column: string, info: Partial<ColumnInfo> = {}) =>
      whereOf(table, call("not-null", [col(column)]), withColumn(table, column, info));
    const instant = present("orders", "created_at");
    expect(instant.where).toContain(
      "(t0.`created_at` >= TIMESTAMP_MICROS(-8640000000000000000) AND t0.`created_at` < TIMESTAMP_MICROS(8640000000000001000))",
    );
    expect(instant.params).toEqual([]);
    // On the clock of the source, and of the report: the last each of them can show.
    const local = present("events", "at_local");
    expect(local.where).toContain("(t0.`at_local` >= :p1 AND t0.`at_local` < :p2)");
    expect(local.kinds).toEqual(["local", "local"]);
    expect(local.params).toEqual(["-271821-04-21 04:56:02.000", "+275760-09-12 00:00:00.001"]);
    const date = present("events", "at_local", { baseType: "date", temporalStorage: "date" });
    expect(date.where).toContain("(t0.`at_local` >= :p1 AND t0.`at_local` <= :p2)");
    expect(date.kinds).toEqual(["date", "date"]);
    expect(date.params).toEqual(["-271821-04-22", "+275760-09-12"]);
    // An open range asks it beside its bound, one of days people write does not (above).
    const open = whereOf("orders", call(">=", [col("created_at"), lit("2026-01-15", "date")]));
    expect(open.where).toMatch(/`created_at` >= :p1.* AND .*TIMESTAMP_MICROS\(-864/);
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
  result === null
    ? null
    : { text: render(result.sql, databricks).text, ...result.digits, past: result.past };

/** A plain decimal as a count of its last places. */
const unitsOf = (text: string): { units: bigint; scale: number } => {
  const [whole = "", places = ""] = text.split(".");
  return { units: BigInt(`${whole}${places}`), scale: places.length };
};
const compareExactly = (a: string, b: string): number => {
  const [x, y] = [unitsOf(a), unitsOf(b)];
  const scale = Math.max(x.scale, y.scale);
  const at = (each: typeof x) => each.units * 10n ** BigInt(scale - each.scale);
  return at(x) === at(y) ? 0 : at(x) > at(y) ? 1 : -1;
};

describe("Databricks' exact numbers", () => {
  it("add and subtract with every place kept, giving up a digit before the point for the carry", () => {
    expect(written(addExact(number("a", 10, 2), number("b", 12, 5), "+"))).toEqual({
      text: "(a + b)",
      precision: 14,
      scale: 5,
      past: false,
    });
    expect(written(addExact(number("a", 37, 10), number("b", 37, 10), "-"))).toEqual({
      text: "(a - b)",
      precision: 38,
      scale: 10,
      past: false,
    });
    expect(written(addExact(number("a", 38, 18), number("b", 38, 18), "+"))).toEqual({
      text: "(TRY_CAST(a AS DECIMAL(37,18)) + TRY_CAST(b AS DECIMAL(37,18)))",
      precision: 38,
      scale: 18,
      past: true,
    });
    // Each keeps its own places, and whatever of its digits before them there is room for.
    expect(written(addExact(number("a", 38, 0), number("b", 2, 1), "-"))).toEqual({
      text: "(TRY_CAST(a AS DECIMAL(36,0)) - b)",
      precision: 38,
      scale: 1,
      past: true,
    });
    // Nothing would be left before the point.
    expect(addExact(number("a", 38, 37), number("b", 38, 37), "+")).toBeNull();
    // Whole numbers have no places to lose: only a result past 38 digits is wrong.
    expect(written(addExact(number("a", 38, 0), number("b", 38, 0), "+"))).toEqual({
      text: "(a + b)",
      precision: 38,
      scale: 0,
      past: true,
    });
  });

  it("multiply with every place kept, sharing the digits left before the point, or not at all", () => {
    const product = (a: [number, number], b: [number, number]) =>
      written(multiplyExact(number("a", ...a), number("b", ...b)));
    expect(product([18, 2], [18, 4])).toEqual({
      text: "(a * b)",
      precision: 37,
      scale: 6,
      past: false,
    });
    const shared: [[number, number], [number, number], string, number][] = [
      // The one with fewer keeps all of its own while the other keeps eight.
      [[38, 18], [10, 2], "(TRY_CAST(a AS DECIMAL(27,18)) * b)", 20],
      [[10, 0], [38, 18], "(a * TRY_CAST(b AS DECIMAL(27,18)))", 18],
      [[38, 2], [10, 2], "(TRY_CAST(a AS DECIMAL(27,2)) * b)", 4],
      // Neither does: about half each.
      [[28, 4], [28, 4], "(TRY_CAST(a AS DECIMAL(18,4)) * TRY_CAST(b AS DECIMAL(19,4)))", 8],
      [[38, 10], [38, 10], "(TRY_CAST(a AS DECIMAL(18,10)) * TRY_CAST(b AS DECIMAL(19,10)))", 20],
    ];
    for (const [a, b, text, scale] of shared) {
      expect(product(a, b), text).toEqual({ text, precision: 38, scale, past: true });
    }
    // Fewer than eight digits would be left to one of them, or no room for the places at all.
    expect(product([38, 11], [38, 11])).toBeNull();
    expect(product([38, 18], [38, 18])).toBeNull();
    expect(product([38, 30], [38, 10])).toBeNull();
    // Two of 64 bits have 38 digits together, which is all a decimal has.
    expect(product([19, 0], [19, 0])).toEqual({
      text: "(a * b)",
      precision: 38,
      scale: 0,
      past: false,
    });
    expect(product([38, 0], [19, 0])?.past).toBe(true);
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
  /** Why an expression is refused, which it must be. */
  const refusal = (expr: Expr, tables?: RelationInfo[]): string => {
    const result = computed(expr, tables);
    if (result.ok) throw new Error(`Expected a refusal, not ${result.request.text}`);
    return result.diagnostics.map(({ message }) => message).join(" ");
  };

  it("compute whole numbers as decimals, which never wrap", () => {
    const sum = computed(call("+", [col("quantity"), col("id")]));
    expect(sum.ok && sum.request.text).toMatch(
      /\(CAST\(t0\.`quantity` AS DECIMAL\(\d+,0\)\) \+ CAST\(t0\.`id` AS DECIMAL\(\d+,0\)\)\)/,
    );
    const total = compiled("orders", {
      aggregations: [{ name: "all", expr: call("sum", [col("quantity")]) }],
    });
    expect(total.text).toMatch(/SUM\(CAST\(t0\.`quantity` AS DECIMAL\(\d+,0\)\)\)/);
  });

  it("raise a number past 38 digits, which a warehouse may be set to make missing instead", () => {
    const raised =
      "CASE WHEN PRESENT THEN RAISE_ERROR('ARITHMETIC_OVERFLOW: a number of more than 38 digits') END)";
    const whole = amounts("DECIMAL(38,0)").map((each) => ({
      ...each,
      columns: each.columns.map((own) =>
        own.name === "quantity" ? { ...own, databaseType: "INT" } : own,
      ),
    }));
    const product = computed(call("*", [col("total"), col("total"), col("quantity")]), whole);
    expect(product.ok && product.request.text).toContain(
      `COALESCE(((t0.\`total\` * t0.\`total\`) * CAST(t0.\`quantity\` AS DECIMAL(10,0))), ${raised.replace(
        "PRESENT",
        "t0.`total` IS NOT NULL AND t0.`total` IS NOT NULL AND t0.`quantity` IS NOT NULL",
      )}`,
    );
    // Asked once for the steps of one select, and so no more often than there are steps.
    const raises = (steps: number) => {
      const long = Array.from({ length: steps }, () => col("total") as Expr);
      const chain = computed(
        long.reduce((sum, each) => call("+", [sum, each])),
        whole,
      );
      return chain.ok ? chain.request.text.split("RAISE_ERROR").length - 1 : 0;
    };
    expect(raises(4)).toBe(1);
    expect(raises(30)).toBeLessThanOrEqual(10);
    const total = (type: string) =>
      compiled(
        "orders",
        { aggregations: [{ name: "all", expr: call("sum", [col("total")]) }] },
        NY,
        amounts(type),
      ).text;
    // A total has ten digits more than its values where they fit.
    expect(total("DECIMAL(21,2)")).toContain("SUM(t0.`total`)");
    expect(total("DECIMAL(21,2)")).not.toContain("RAISE_ERROR");
    expect(total("DECIMAL(24,2)")).toContain(
      `COALESCE(SUM(t0.\`total\`), ${raised.replace("PRESENT", "COUNT(t0.`total`) > 0")}`,
    );
    const tens = (type: string, places: number) => {
      const result = computed(call("round", [col("total"), lit(places)]), amounts(type));
      return result.ok && result.request.text.includes("RAISE_ERROR");
    };
    expect([
      tens("DECIMAL(38,0)", -2),
      tens("DECIMAL(38,0)", 2),
      tens("DECIMAL(38,2)", -2),
    ]).toEqual([true, false, false]);
  });

  it("refuse what no decimal holds, naming the columns and another way, and round nothing", () => {
    const wide = amounts("DECIMAL(38,18)");
    expect(refusal(call("*", [col("total"), col("total")]), wide)).toBe(
      "Databricks cannot multiply “Total” exactly: a product keeps every digit after the point, and there are 18 of them in “Total”. Use “Round” on it first, in a custom column, or ask an administrator for a column with fewer digits after the point, or use “As a number” on one of them to compute approximately.",
    );
    // As it says: rounded, even one of them, they multiply.
    const round = call("round", [col("total"), lit(2)]);
    expect(computed(call("*", [round, col("total")]), wide).ok).toBe(true);
    const long = lit("0.12345678901234567890", "number");
    expect(refusal(call("*", [col("total"), long]), wide)).toMatch(
      /19 of them in a constant\. Write it with fewer digits, or use “As a number”/,
    );
    expect(refusal(call("+", [col("total"), col("quantity")]), amounts("DECIMAL(38,37)"))).toMatch(
      /cannot add “Total” and “Quantity” exactly/,
    );
    // A constant that would never fit is known not to before anything runs.
    expect(refusal(call("+", [col("total"), lit(123456789)]), amounts("DECIMAL(38,30)"))).toMatch(
      /cannot add “Total” exactly/,
    );
    expect(
      refusal(call("coalesce", [col("total"), col("quantity")]), amounts("DECIMAL(38,30)")),
    ).toMatch(/cannot choose between “Total” and “Quantity” exactly/);
    expect(refusal(call("*", [col("total"), col("total")]), amounts("VARIANT"))).toMatch(
      /did not say how many digits/,
    );
    // Each stays as it is where the choice's type holds both.
    const chosen = computed(call("coalesce", [col("total"), lit(0)]), wide);
    expect(chosen.ok && chosen.request.text).toContain(
      "COALESCE(t0.`total`, CAST(:p1 AS DECIMAL(1,0)))",
    );
  });

  /** What `expr` over two columns of these types gives for two values, on a warehouse of either mode. */
  const answers = (
    expr: Expr,
    types: { total: string; quantity: string },
    row: { total: string | null; quantity: string | null },
  ) => {
    const tables = relations("databricks").map((each) => ({
      ...each,
      columns: each.columns.map((own) =>
        own.name === "total" || own.name === "quantity"
          ? { ...own, databaseType: types[own.name] }
          : own,
      ),
    }));
    const result = computed(expr, tables);
    if (!result.ok) return null;
    const { text, params } = result.request;
    const values = Object.fromEntries(
      params.map((value, index) => [`p${index + 1}`, String(value)]),
    );
    const table: TestTable = { columns: types, rows: [row] };
    return [true, false].map((ansi) => compute(text, values, table, ansi));
  };
  /** The one value of an answer; undefined where it failed as a number past the largest does. */
  const valueIn = (answer: ReturnType<typeof compute>): string | null | undefined => {
    if ("rows" in answer) return answer.rows[0]?.[0] ?? null;
    const { message, sqlState } = answer.fails;
    const error = databricks.mapError(Object.assign(new Error(message), { sqlState }));
    expect(error.message).toMatch(/past the largest the database holds/);
    return undefined;
  };

  it("would round, fail, or go missing without a word if no room were made for them", () => {
    const types = { total: "DECIMAL(38,18)", quantity: "DECIMAL(38,18)" };
    const row = { total: "10000000000000000000", quantity: "0.000000000000000001" };
    const of = (sql: string) =>
      [true, false].map((ansi) =>
        compute(
          `SELECT ${sql} AS c0 FROM main.s.t AS t0`,
          {},
          { columns: types, rows: [row] },
          ansi,
        ),
      );
    const rounded = {
      columns: [["c0", "DECIMAL(38,17)"]],
      rows: [["10000000000000000000.00000000000000000"]],
    };
    expect(of("(t0.total + t0.quantity)")).toEqual([rounded, rounded]);
    const missing = { columns: [["c0", "DECIMAL(37,18)"]], rows: [[null]] };
    expect(of("CAST(t0.total AS DECIMAL(37,18))")).toEqual([
      { fails: expect.objectContaining({ sqlState: "22003" }) },
      missing,
    ]);
    expect(of("TRY_CAST(t0.total AS DECIMAL(37,18))")).toEqual([missing, missing]);
  });

  it("are computed to the last digit or fail as past the largest, in either mode, however wide", () => {
    const wide = "DECIMAL(38,18)";
    const most = "9999999999999999999.999999999999999999";
    const cases: [
      string,
      string,
      string,
      string | null,
      string | null,
      string | null | undefined,
    ][] = [
      ["+", wide, wide, most, "0.000000000000000001", "10000000000000000000.000000000000000000"],
      ["+", wide, wide, most, most, "19999999999999999999.999999999999999998"],
      ["-", wide, wide, `-${most}`, most, "-19999999999999999999.999999999999999998"],
      // It needs the digit given up.
      ["+", wide, wide, "10000000000000000000", "0.000000000000000001", undefined],
      ["-", wide, wide, "0", "-10000000000000000000", undefined],
      ["+", wide, wide, null, "10000000000000000000", null],
      [
        "*",
        wide,
        "DECIMAL(10,2)",
        "999999999.999999999999999999",
        "99999999.99",
        "99999999989999999.99999999990000000001",
      ],
      ["*", wide, "DECIMAL(10,2)", "0.000000000000000001", "0.01", "0.00000000000000000001"],
      ["*", wide, "DECIMAL(10,2)", "1000000000", "0.01", undefined],
      ["*", wide, "DECIMAL(10,2)", "1000000000", null, null],
      ["*", wide, "INT", "1.5", "2147483647", "3221225470.500000000000000000"],
    ];
    for (const [operator, total, quantity, x, y, expected] of cases) {
      const found = answers(
        call(operator, [col("total"), col("quantity")]),
        { total, quantity },
        { total: x, quantity: y },
      );
      expect(found?.map(valueIn), `${x} ${operator} ${y}`).toEqual([expected, expected]);
    }
    // No decimal has room for the places of these: nothing runs.
    const both = { total: wide, quantity: wide };
    expect(answers(call("*", [col("total"), col("quantity")]), both, both)).toBeNull();
  });

  it("are never near or missing, whatever the types, the values, and the steps", () => {
    const random = mulberry32(20261226);
    const type = (): [number, number] => {
      const precision = pick(random, [38, 38, 37, between(random, 1, 38)]);
      return [precision, between(random, 0, Math.min(precision, 20))];
    };
    /** A value of a type, as wide as it is or short, near the ends of what it holds as often as not. */
    const sampleOf = ([precision, scale]: [number, number]): string => {
      const digits = pick(random, [precision, between(random, 1, precision)]);
      const units = random() < 0.4 ? 10n ** BigInt(digits) - 1n : BigInt(between(random, 0, 1e15));
      const held = units % 10n ** BigInt(precision);
      return write(random() < 0.5 ? held : -held, scale);
    };
    const [total, quantity] = [col("total"), col("quantity")];
    const steps: [string, Expr, (x: bigint, y: bigint, unit: bigint) => bigint][] = [
      ["x + y", call("+", [total, quantity]), (x, y, unit) => (x + y) * unit],
      ["x - y", call("-", [total, quantity]), (x, y, unit) => (x - y) * unit],
      ["x * y", call("*", [total, quantity]), (x, y) => x * y],
      ["x + y - x", call("-", [call("+", [total, quantity]), total]), (_x, y, unit) => y * unit],
      ["-(x + y)", call("-", [call("+", [total, quantity])]), (x, y, unit) => -(x + y) * unit],
      [
        "(x + y) * 2",
        call("*", [call("+", [total, quantity]), lit(2)]),
        (x, y, unit) => 2n * (x + y) * unit,
      ],
    ];
    const counts = { exact: 0, past: 0, refused: 0 };
    const wrong: string[] = [];
    for (let n = 0; n < 400; n++) {
      const [a, b] = [type(), type()];
      const [x, y] = [sampleOf(a), sampleOf(b)];
      const types = { total: `DECIMAL(${a})`, quantity: `DECIMAL(${b})` };
      for (const [name, expr, exactly] of steps) {
        const found = answers(expr, types, { total: x, quantity: y });
        if (found === null) {
          counts.refused += 1;
          continue;
        }
        // All in units of forty places, which hold those of every step.
        const unit = 10n ** 40n;
        const at = (text: string) => {
          const { units, scale } = unitsOf(text);
          return units * 10n ** BigInt(40 - scale);
        };
        const want = exactly(at(x), at(y), unit);
        for (const value of found.map(valueIn)) {
          if (value === undefined) counts.past += 1;
          else if (value !== null && at(value) * unit === want) counts.exact += 1;
          else wrong.push(`${name}: ${x} (${types.total}), ${y} (${types.quantity}): ${value}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(counts.exact).toBeGreaterThan(1000);
    expect(counts.past).toBeGreaterThan(100);
    expect(counts.refused).toBeGreaterThan(10);
  });

  it("are compared with a constant as they are stored, never cast to a type they may not fit", () => {
    const wide = amounts("DECIMAL(38,0)");
    const cases: [string, string, unknown[]][] = [
      [">", "(t0.`total` > CAST(:p1 AS DECIMAL(2,0)))", ["10"]],
      [">=", "(t0.`total` >= CAST(:p1 AS DECIMAL(2,0)))", ["11"]],
      ["<", "(t0.`total` < CAST(:p1 AS DECIMAL(2,0)))", ["11"]],
      ["<=", "(t0.`total` <= CAST(:p1 AS DECIMAL(2,0)))", ["10"]],
      ["=", "(1 = 0)", []],
      ["!=", "(1 = 1)", []],
    ];
    for (const [operator, where, params] of cases) {
      const found = whereOf("orders", call(operator, [col("total"), lit(10.5)]), wide);
      expect({ operator, where: found.where, params: found.params }).toEqual({
        operator,
        where: `WHERE ${where}`,
        params,
      });
    }
    const listed = call("in", [col("total"), lit(10.5), lit(7), lit(1e300)]);
    expect(whereOf("orders", listed, wide)).toMatchObject({
      where: "WHERE (t0.`total` IN (CAST(:p1 AS DECIMAL(1,0))))",
      params: ["7"],
    });
    // Exactly, however a small number is written.
    const small = whereOf("orders", call(">", [col("total"), lit(1e-7)]), amounts("DECIMAL(12,2)"));
    expect(small).toMatchObject({
      where: "WHERE (t0.`total` > CAST(:p1 AS DECIMAL(8,7)))",
      params: ["0.0000001"],
    });
    // A BIGINT beside many places is a decimal of twenty digits to the engine.
    const places = whereOf("orders", call(">", [col("total"), lit(3)]), amounts("DECIMAL(38,30)"));
    expect(places.where).toBe("WHERE (t0.`total` > CAST(:p1 AS DECIMAL(1,0)))");
  });

  it("are refused beside a column whose digits together pass 38", () => {
    const both = (type: string) => {
      const query = tableQuery("databricks", "orders", {
        filters: [call(">", [col("total"), col("quantity")])],
        fields: [col("id")],
      });
      const tables = withColumn("orders", "total", { databaseType: type }).map((each) => ({
        ...each,
        columns: each.columns.map((own) =>
          own.name === "quantity" ? { ...own, databaseType: "BIGINT" } : own,
        ),
      }));
      const result = tryCompile(resolve(query, metadataFrom(tables)), databricks, {
        reportTimeZone: "UTC",
        weekStart: 1,
      });
      return result.ok
        ? result.request.text.split("\n").find((line) => line.startsWith("WHERE "))
        : result.diagnostics.map(({ message }) => message).join(" ");
    };
    expect(both("DECIMAL(20,18)")).toBe("WHERE (t0.`total` > t0.`quantity`)");
    expect(both("DECIMAL(20,19)")).toBe(
      "WHERE (t0.`total` > CAST(t0.`quantity` AS DECIMAL(19,0)))",
    );
    expect(both("DECIMAL(20,20)")).toMatch(/cannot compare “Total” and “Quantity” exactly/);
  });

  it("match a constant as arithmetic without limits says, whatever the type and the constant", () => {
    const random = mulberry32(20261225);
    const digits = (count: number) =>
      Array.from({ length: count }, () => Math.floor(random() * 10)).join("");
    /** A number of a type, near the ends of what it holds as often as not. */
    const numberOf = (precision: number, scale: number) => {
      const all =
        random() < 0.4
          ? pick(random, ["9".repeat(precision), "0".repeat(precision)])
          : digits(precision);
      const text = `${all.slice(0, precision - scale) || "0"}${scale > 0 ? `.${all.slice(precision - scale)}` : ""}`;
      return random() < 0.5 ? `-${text}` : text;
    };
    const constants = (value: string): string[] => {
      const plain = value.replace("-", "");
      const sign = value.startsWith("-") ? "-" : "";
      const longer = `${plain}${plain.includes(".") ? "" : "."}${pick(random, ["5", "0001", "9"])}`;
      return [value, `${sign}${longer}`, `${sign}1${plain}`, "0", "0.5", "-0.5"];
    };
    const compares: Record<string, (order: number) => boolean> = {
      "=": (order) => order === 0,
      "!=": (order) => order !== 0,
      "<": (order) => order < 0,
      "<=": (order) => order <= 0,
      ">": (order) => order > 0,
      ">=": (order) => order >= 0,
    };
    /**
     * What a condition says where the column holds `value`, as the engine
     * would: its sides given a common type, which has to hold every digit
     * of each. Text it does not read is an error.
     */
    const says = (condition: string, params: string[], type: Digits, value: string): boolean => {
      if (condition === "(1 = 0)") return false;
      if (condition === "(1 = 1)" || condition === "(t0.`total` IS NOT NULL)") return true;
      const not = /^\((.*) IS NOT TRUE\)$/.exec(condition)?.[1];
      if (not !== undefined) return !says(not, params, type, value);
      const one = "(?:t0\\.`total`|CAST\\(:p\\d+ AS DECIMAL\\(\\d+,\\d+\\)\\)|:p\\d+)";
      const found = new RegExp(
        `^\\((${one}) (?:(=|<=?|>=?) (${one})|IN \\((${one}(?:, ${one})*)\\))\\)$`,
      ).exec(condition);
      if (found === null) throw new Error(`Not a comparison these tests read: ${condition}`);
      const [, left = "", operator = "=", right, list] = found;
      const types: Digits[] = [];
      const read = (side: string): string => {
        const [, at, precision, scale] = /:p(\d+)(?: AS DECIMAL\((\d+),(\d+)\))?/.exec(side) ?? [];
        if (at === undefined) types.push(type);
        else types.push({ precision: Number(precision ?? 20), scale: Number(scale ?? 0) });
        return at === undefined ? value : (params[Number(at) - 1] ?? "");
      };
      const subject = read(left);
      const others = (list?.split(/, (?=t0|CAST|:)/) ?? [right ?? ""]).map(read);
      const whole = Math.max(...types.map(({ precision, scale }) => precision - scale));
      if (whole + Math.max(...types.map(({ scale }) => scale)) > 38) {
        throw new Error(`Compared in a type that does not hold every digit: ${condition}`);
      }
      const holds = compares[operator] as (order: number) => boolean;
      return others.some((other) => holds(compareExactly(subject, other)));
    };
    const wrong: string[] = [];
    const counts = { checked: 0, refused: 0 };
    for (const [precision, scale] of [
      [38, 0],
      [38, 2],
      [38, 18],
      [38, 37],
      [38, 38],
      [20, 5],
      [5, 5],
    ] as const) {
      const tables = amounts(`DECIMAL(${precision},${scale})`);
      for (let n = 0; n < 12; n++) {
        const value = numberOf(precision, scale);
        // What an exact constant may be: 38 digits in all.
        const given = constants(value).filter((each) => each.replace(/\D/g, "").length <= 38);
        const other = () => pick(random, given);
        const shapes: [operator: string, sides: (string | null)[]][] = [];
        for (const constant of given) {
          for (const operator of Object.keys(compares)) {
            shapes.push([operator, [null, constant]], [operator, [constant, null]]);
            shapes.push([operator, [constant, other()]]);
          }
          shapes.push(["in", [null, constant, other()]], ["in", [constant, null, other()]]);
          shapes.push(["in", [constant, other(), null]], ["in", [constant, other(), other()]]);
        }
        for (const [operator, sides] of shapes) {
          const [subject = null, ...rest] = sides;
          const order = (each: string | null) => compareExactly(subject ?? value, each ?? value);
          const expected = rest.some((each) =>
            (compares[operator === "in" ? "=" : operator] as (order: number) => boolean)(
              order(each),
            ),
          );
          const as = sides.map((side) => (side === null ? col("total") : lit(side, "number")));
          const of = `${value} as ${precision},${scale}: ${sides.join(` ${operator} `)}`;
          try {
            const { where, params } = whereOf("orders", call(operator, as), tables);
            counts.checked += 1;
            const type = { precision, scale };
            if (says(where.replace(/^WHERE /, ""), params.map(String), type, value) !== expected) {
              wrong.push(`${of}: ${where} ${params}`);
            }
          } catch (error) {
            // A column asked about constants is always answered; another shape may have no room.
            const one = sides.filter((side) => side === null).length === 1;
            const covered = one && (operator !== "in" || subject === null);
            const said = isNoviError(error) ? error.message : "";
            if (covered || !/Compare a column with one number at a time/.test(said)) {
              wrong.push(`${of}: ${error}`);
            } else counts.refused += 1;
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(counts.checked).toBeGreaterThan(5000);
    expect(counts.refused).toBeGreaterThan(100);
  });

  it("are refused in a shape no decimal has room for, saying what to do", () => {
    const wide = amounts("DECIMAL(38,0)");
    const why = (filter: Expr): string => {
      try {
        return whereOf("orders", filter, wide).where;
      } catch (error) {
        if (!isNoviError(error)) throw error;
        return error.message;
      }
    };
    const nines = lit("9".repeat(38), "number");
    for (const [filter, named] of [
      // The number is asked about, not the column: none of these is a value the column could hold.
      [call("in", [lit(0.5), col("total"), lit(0.5)]), "“Total”"],
      [call("in", [lit(10.5), col("total"), lit(7)]), "“Total”"],
      [call("in", [lit(7), lit(10.5), col("total")]), "“Total”"],
      [call("in", [col("total"), col("total"), lit(0.5)]), "“Total”"],
      [call(">", [nines, lit(0.1)]), "these numbers"],
      [call("!=", [lit(0.1), nines]), "these numbers"],
      [call("in", [nines, lit(0.1), nines]), "these numbers"],
    ] as const) {
      expect(why(filter)).toContain(
        `Databricks cannot compare ${named} exactly: side by side they need more than its 38 digits. Compare a column with one number at a time, write the numbers with fewer digits,`,
      );
    }
    // Numbers one decimal holds together are compared in any shape.
    expect(why(call("in", [lit(7), col("total"), lit(8)]))).toBe(
      "WHERE (:p1 IN (t0.`total`, :p2))",
    );
    expect(why(call(">", [lit(1.5), lit(0.1)]))).toBe(
      "WHERE (CAST(:p1 AS DECIMAL(2,1)) > CAST(:p2 AS DECIMAL(2,1)))",
    );
  });

  it("are put in bins of a whole width from their whole part, whatever their places", () => {
    const bin = call("bin", [col("total")], { width: 10, origin: 0 });
    const inBin = (type: string) =>
      whereOf("orders", call("=", [bin, lit(20)]), amounts(type)).where;
    for (const [type, number] of [
      ["DECIMAL(12,2)", "t0.`total`"],
      // Beside a BIGINT, the engine would drop places of these.
      ["DECIMAL(38,2)", "FLOOR(t0.`total`)"],
      ["DECIMAL(38,30)", "FLOOR(t0.`total`)"],
    ] as const) {
      const start = computed(bin, amounts(type));
      expect(start.ok && start.request.text, type).toContain(
        "(FLOOR(t0.`total`) - (((FLOOR(t0.`total`) % :p1) + :p2) % :p1))",
      );
      expect(inBin(type), type).toBe(`WHERE ((${number} >= :p1) AND (${number} < :p2))`);
    }
    // The start of a bin is an exact number as a column is, whatever it is compared with.
    const wide = amounts("DECIMAL(38,0)");
    const above = whereOf("orders", call(">", [bin, lit(10.5)]), wide);
    expect(above).toMatchObject({ where: "WHERE (FLOOR(t0.`total`) >= :p1)", params: [20] });
    const listed = whereOf("orders", call("in", [bin, lit(20), lit(10.5)]), wide);
    expect(listed.where).toMatch(/ IN \(CAST\(:p3 AS DECIMAL\(2,0\)\)\)\)$/);
    expect(listed.params).toEqual([10, 20, "20"]);
    const withPlaces = wide.map((each) => ({
      ...each,
      columns: each.columns.map((own) =>
        own.name === "quantity"
          ? { ...own, baseType: "decimal" as const, databaseType: "DECIMAL(10,2)" }
          : own,
      ),
    }));
    expect(() => whereOf("orders", call("=", [bin, col("quantity")]), withPlaces)).toThrow(
      /cannot compare “Total” and “Quantity” exactly/,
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
    expect(databricks.syntax.placeholders).toMatchObject({ named: [":"], paths: true });
    for (const value of ["`doc`", "doc", "(doc)", "docs[0]", "'{}'", '"{}"']) {
      expect(texts(`SELECT ${value}:owner.name, ${value}:items[0]::STRING`), value).toHaveLength(1);
    }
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
    // As the statement raises it where a warehouse would make the number missing.
    expect(
      mapped(
        "[USER_RAISED_EXCEPTION] ARITHMETIC_OVERFLOW: a number of more than 38 digits",
        "P0001",
      ).message,
    ).toMatch(past);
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
