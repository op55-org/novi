import type { ColumnInfo, Expr, Stage } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom, nativeQuerySchema } from "@novi/core";
import { lex, resolve, sqlName } from "@novi/query";
import { describe, expect, it } from "vitest";
import { compile, renderNative, snowflake, tryCompile } from "../src/index.ts";
import { SNOWFLAKE } from "./engines/snowflake.ts";
import { binding, readCell, signInOf } from "./engines/snowflake-account.ts";
import { forEachEngine } from "./engines.ts";
import { DATASOURCE, metadataFor, relations, schemaOf, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";

/**
 * What must hold in Snowflake statements themselves, beyond what the suites
 * every engine runs check on DuckDB with stand-ins: Snowflake's types for
 * bound values, ranges on stored times, exact products, and nothing whose
 * meaning a parameter of the session decides.
 */

const NY = "America/New_York";

const compiled = (table: string, stage: Stage, zone = NY, tables = relations("snowflake")) =>
  compile(resolve(tableQuery("snowflake", table, stage), metadataFrom(tables)), snowflake, {
    reportTimeZone: zone,
    sourceTimeZone: zone,
    weekStart: 1,
  }).request;

const whereOf = (table: string, filter: Expr, tables = relations("snowflake")) => {
  const request = compiled(table, { filters: [filter], fields: [col("id")] }, NY, tables);
  const where = request.text.split("\n").find((line) => line.startsWith("WHERE ")) ?? "";
  return { where, params: request.params };
};

/** The fixture tables with some columns of `table` as given. */
const altered = (table: string, columns: Record<string, Partial<ColumnInfo>>) =>
  relations("snowflake").map((each) =>
    each.name !== table
      ? each
      : {
          ...each,
          columns: each.columns.map((column) => ({ ...column, ...columns[column.name] })),
        },
  );

const range = (column: string, bound: string) =>
  `WHERE ((t0."${column}" >= ${bound}) AND (t0."${column}" < ${bound}))`;

describe("Snowflake statements", () => {
  it("bind every value as a Snowflake type that holds it, in order", () => {
    const request = compiled("orders", {
      filters: [
        call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
        call(">", [col("total"), lit(10.5)]),
        call(">", [col("total"), lit(1e300)]),
        call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
        call("in", [col("quantity"), lit(1), lit(2)]),
      ],
      fields: [col("id")],
    });
    expect(request.text).not.toContain("DROP TABLE");
    expect(request.text).toContain("CAST(? AS VARCHAR)");
    expect(request.text).toContain("CAST(? AS NUMBER(3, 1))");
    expect(request.text).toContain("CAST(? AS FLOAT)");
    expect(request.text).toContain("TO_TIMESTAMP_LTZ(?, 'YYYY-MM-DD HH24:MI:SS.FF3 TZH:TZM')");
    expect(request.text).toContain("CAST(? AS NUMBER(38, 0)), CAST(? AS NUMBER(38, 0))");
    expect(request.params).toEqual([
      "paid'); DROP TABLE orders; --",
      "10.5",
      1e300,
      "2026-01-15 10:00:00.000 +00:00",
      1,
      2,
    ]);
  });

  it("keep filters ranges of the stored column: a period, a day, and a clicked month bar", () => {
    const period = (at: Expr) =>
      call("time-range", [at, lit("2026-01-01", "date"), lit("2026-01-31", "date")]);
    const day = (at: Expr) => call("=", [at, lit("2026-01-15", "date")]);
    const bar = (at: Expr) =>
      call("=", [
        call("time-bucket", [at], { unit: "month" }),
        lit("2026-01-01T05:00:00Z", "datetime"),
      ]);
    const cases: { table: string; column: string; bound: string; bounds: unknown[][] }[] = [
      {
        table: "orders",
        column: "created_at",
        bound: "TO_TIMESTAMP_LTZ(?, 'YYYY-MM-DD HH24:MI:SS.FF3 TZH:TZM')",
        bounds: [
          ["2026-01-01 05:00:00.000 +00:00", "2026-01-31 05:00:00.000 +00:00"],
          ["2026-01-15 05:00:00.000 +00:00", "2026-01-16 05:00:00.000 +00:00"],
          ["2026-01-01 05:00:00.000 +00:00", "2026-02-01 05:00:00.000 +00:00"],
        ],
      },
      {
        table: "events",
        column: "at_local",
        bound: "TO_TIMESTAMP_NTZ(?, 'YYYY-MM-DD HH24:MI:SS.FF3')",
        bounds: [
          ["2026-01-01 00:00:00.000", "2026-01-31 00:00:00.000"],
          ["2026-01-15 00:00:00.000", "2026-01-16 00:00:00.000"],
          ["2026-01-01 00:00:00.000", "2026-02-01 00:00:00.000"],
        ],
      },
      {
        table: "events",
        column: "at_ms",
        bound: "CAST(? AS NUMBER(38, 0))",
        bounds: [
          [1767243600000, 1769835600000],
          [1768453200000, 1768539600000],
          [1767243600000, 1769922000000],
        ],
      },
      {
        table: "events",
        column: "day",
        bound: "TO_DATE(?, 'YYYY-MM-DD')",
        bounds: [["2026-01-01", "2026-01-31"], ["2026-01-15"], ["2026-01-01", "2026-02-01"]],
      },
    ];
    for (const { table, column, bound, bounds } of cases) {
      [period, day, bar].forEach((filter, index) => {
        const expected = bounds[index] as unknown[];
        const where =
          expected.length === 1 ? `WHERE (t0."${column}" = ${bound})` : range(column, bound);
        expect({ column, index, ...whereOf(table, filter(col(column))) }).toEqual({
          column,
          index,
          where,
          params: expected,
        });
      });
    }
  });

  it("compare a TIMESTAMP_NTZ holding UTC readings with readings, so it is compared as stored", () => {
    const { where, params } = whereOf(
      "events",
      call("time-range", [col("at_local"), lit("2026-01-01", "date"), lit("2026-01-31", "date")]),
      altered("events", { at_local: { temporalStorage: "instant" } }),
    );
    expect(where).toBe(range("at_local", "TO_TIMESTAMP_NTZ(?, 'YYYY-MM-DD HH24:MI:SS.FF3')"));
    expect(params).toEqual(["2026-01-01 05:00:00.000", "2026-01-31 05:00:00.000"]);
  });

  it("compare a time kept to the millisecond with one bound value, and a finer one with a range", () => {
    const at = call("=", [col("at_local"), lit("2026-01-15T10:00:00.250", "datetime")]);
    const as = (databaseType: string) =>
      whereOf("events", at, altered("events", { at_local: { databaseType } })).params;
    expect(as("TIMESTAMP_NTZ(3)")).toHaveLength(1);
    expect(as("TIMESTAMP_NTZ(9)")).toEqual(["2026-01-15 10:00:00.250", "2026-01-15 10:00:00.251"]);
  });

  it("read a stored instant as one type, whichever Snowflake keeps it in", () => {
    const { text } = compiled("orders", { fields: [col("created_at")] });
    expect(text).toContain('CAST(t0."created_at" AS TIMESTAMP_LTZ) AS c0');
  });

  it("read ISO text without a conversion that could fail, converting from UTC only", () => {
    const { where } = whereOf("events", call("=", [col("at_text"), lit("2026-01-15", "date")]));
    expect(where).toContain("CONVERT_TIMEZONE('UTC', CAST(?");
    expect(where).not.toMatch(/CONVERT_TIMEZONE\(CAST/);
    expect(where).toContain("TRY_TO_TIMESTAMP_NTZ(");
    expect(where).not.toMatch(/[^_]TO_TIMESTAMP_NTZ\(LEFT/);
  });

  it("use nothing a parameter of the session gives a meaning, and nothing Snowflake lacks", () => {
    const text = (fn: string, args: Expr[], options?: Record<string, unknown>) =>
      call(fn, args, options as never);
    const request = compiled("events", {
      custom: [
        { name: "a", expr: text("substring", [col("label"), lit(2), lit(3)]) },
        { name: "b", expr: text("log", [col("amount")]) },
        { name: "c", expr: text("concat", [col("label"), col("at_local"), col("day")]) },
        { name: "d", expr: text("round", [col("amount"), lit(1)]) },
        { name: "e", expr: text("to-number", [col("label")]) },
        { name: "g", expr: text("upper", [col("label")]) },
        { name: "h", expr: text("to-text", [col("at_text")]) },
        { name: "i", expr: text("not", [text("=", [col("label"), lit("x")])]) },
      ],
      breakouts: [
        { name: "week", expr: text("time-bucket", [col("at_local")], { unit: "week" }) },
        { name: "part", expr: text("time-part", [col("at_text")], { part: "day-of-week" }) },
        { name: "weeks", expr: text("time-part", [col("day")], { part: "week-of-year" }) },
        { name: "shown", expr: { type: "custom", name: "c" } },
        { name: "written", expr: { type: "custom", name: "h" } },
        { name: "negated", expr: { type: "custom", name: "i" } },
      ],
      aggregations: [
        { name: "approx", expr: text("approx-distinct", [col("label")]) },
        { name: "avg", expr: text("avg", [col("count")]) },
        { name: "median", expr: text("median", [col("amount")]) },
        { name: "lengths", expr: text("max", [text("length", [{ type: "custom", name: "a" }])]) },
      ],
    });
    for (const banned of [
      // Decided by WEEK_START and WEEK_OF_YEAR_POLICY.
      /'week'/i,
      /'(?:dayofweek|dow|weekday|weekofyear)'/i,
      // Decided by TIMESTAMP_TYPE_MAPPING, and by the input and output formats.
      /\bTO_TIMESTAMP\(/i,
      /AS TIMESTAMP\)/i,
      /CAST\([^()]*"(?:at_local|day)" AS VARCHAR\)/i,
      // Not in Snowflake.
      /IS (NOT )?TRUE/i,
      /\bLOG10\(/i,
      /AS TEXT\)/i,
      /\\/,
    ]) {
      expect({ banned: String(banned), found: banned.test(request.text) }).toEqual({
        banned: String(banned),
        found: false,
      });
    }
    expect(request.text).toContain("DATE_PART('dayofweekiso', ");
    expect(request.text).toContain("AVG(CAST(");
    expect(request.text).toContain("PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ");
    expect(request.text).toContain(`TO_CHAR(t0."at_local", 'YYYY-MM-DD HH24:MI:SS.FF3')`);
    expect(request.text).toContain(`TO_CHAR(t0."day", 'YYYY-MM-DD')`);
  });

  it("compare text by its bytes everywhere, since the catalog says no column's collation", () => {
    const team = 't0."title"';
    const read = `COLLATE(${team}, '')`;
    const value = "CAST(? AS VARCHAR)";
    const title = col("title");
    const conditions: [Expr, string][] = [
      [call("=", [title, lit("Acme")]), `(${read} = ${value})`],
      [call("!=", [title, lit("Acme")]), `(NOT COALESCE((${read} = ${value}), FALSE))`],
      [call("in", [title, lit("a"), lit("b")]), `(${read} IN (${value}, ${value}))`],
      [call("<", [title, lit("b")]), `(${read} < ${value})`],
      [call("=", [title, col("category")]), `(${read} = COLLATE(t0."category", ''))`],
    ];
    for (const [filter, written] of conditions) {
      const condition = whereOf("products", filter).where.slice("WHERE ".length);
      expect(condition).toBe(written);
    }
    const everywhere = compiled("products", {
      filters: [
        call("contains", [title, lit("W")], { caseSensitive: true }),
        call("starts-with", [title, lit("w")], { caseSensitive: false }),
        call("not-null", [title]),
      ],
      breakouts: [
        { name: "title", expr: title },
        { name: "lower", expr: call("lower", [title]) },
      ],
      aggregations: [
        { name: "first", expr: call("min", [title]) },
        { name: "distinct", expr: call("count-distinct", [title]) },
      ],
      orderBy: [{ by: { type: "output", name: "title" }, direction: "asc" }],
    } as Stage).text;
    // Compared, grouped, sorted, or matched, it is never read bare.
    expect(everywhere).toContain(read);
    expect(everywhere.replaceAll(read, "")).not.toContain(team);
  });

  it("compare a key of text, a policy's column, and a field filter's by their bytes too", () => {
    const query = tableQuery("snowflake", "orders", {
      fields: [col("title", { via: ["product_id"] })],
    });
    const settings = { reportTimeZone: "UTC", weekStart: 1 } as const;
    const guarded = compile(resolve(query, metadataFor("snowflake")), snowflake, {
      ...settings,
      rowPolicy: ({ table }) =>
        table === "orders" ? call("=", [col("status"), lit("paid")]) : undefined,
    }).request.text;
    expect(guarded).toMatch(/WHERE \(COLLATE\(p\d+\."status", ''\) = CAST\(\? AS VARCHAR\)\)/);

    const refs = altered("products", { id: { baseType: "string", databaseType: "VARCHAR(20)" } });
    const orders = refs.find((table) => table.name === "orders");
    const key = orders?.columns.find((column) => column.name === "product_id");
    Object.assign(key ?? {}, { baseType: "string", databaseType: "VARCHAR(20)" });
    const joined = compile(resolve(query, metadataFrom(refs)), snowflake, settings).request.text;
    expect(joined).toContain(`ON COLLATE(t0."product_id", '') = COLLATE(t1."id", '')`);

    const native = nativeQuerySchema.parse({
      type: "native",
      version: 1,
      datasourceId: DATASOURCE,
      text: "SELECT * FROM T WHERE {{team}}",
      tags: [
        {
          name: "team",
          kind: "field-filter",
          type: "text",
          field: { schema: "PUBLIC", table: "T", column: "TEAM" },
        },
      ],
    });
    const about = (databaseType: string | null): ColumnInfo => ({
      ...(orders?.columns.find((column) => column.name === "status") as ColumnInfo),
      name: "TEAM",
      databaseType,
    });
    const filtered = (databaseType: string | null) =>
      renderNative(native, { team: "Acme" }, snowflake, {
        ...settings,
        now: 0,
        field: () => about(databaseType),
      }).text;
    expect(filtered("VARCHAR(80)")).toContain(`COLLATE("T"."TEAM", '') = CAST(? AS VARCHAR)`);
    // Of a type no one named, it is made text first.
    expect(filtered(null)).toContain(`COLLATE(CAST("T"."TEAM" AS VARCHAR), '') = `);
  });

  it("read a UUID as its text", () => {
    const { where } = whereOf(
      "products",
      call("=", [col("title"), lit("F353CA91-4fc5-49f2-9b9e-304f83d11914")]),
      altered("products", { title: { databaseType: "UUID" } }),
    );
    expect(where).toBe('WHERE (CAST(t0."title" AS VARCHAR) = CAST(? AS VARCHAR))');
  });

  it("quote names as Snowflake reads them", () => {
    expect(snowflake.quoteIdentifier("plain")).toBe('"plain"');
    expect(snowflake.quoteIdentifier('a"b')).toBe('"a""b"');
    expect(() => snowflake.quoteIdentifier("a\u0000b")).toThrow(/cannot be written/);
  });

  it("offer a name Snowflake reserves in quotes, and a plain one in capitals bare", () => {
    // docs.snowflake.com/en/sql-reference/reserved-keywords, but the words only SHOW refuses.
    const reserved =
      "ALL ALTER AND ANY AS BETWEEN BY CASE CAST CHECK COLUMN CONNECT CONSTRAINT CREATE CROSS " +
      "CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER DATABASE DELETE DISTINCT " +
      "DROP ELSE EXISTS FALSE FOLLOWING FOR FROM FULL GRANT GROUP HAVING ILIKE IN INCREMENT INNER " +
      "INSERT INTERSECT INTO IS JOIN LATERAL LEFT LIKE LOCALTIME LOCALTIMESTAMP MINUS NATURAL NOT " +
      "NULL OF ON OR ORDER QUALIFY REGEXP REVOKE RIGHT RLIKE ROW ROWS SAMPLE SCHEMA SELECT SET " +
      "SOME START TABLE TABLESAMPLE THEN TO TRIGGER TRUE TRY_CAST UNION UNIQUE UPDATE USING " +
      "VALUES WHEN WHENEVER WHERE WINDOW WITH";
    const words = reserved.split(" ");
    expect(words.filter((word) => sqlName(word, snowflake.syntax) !== `"${word}"`)).toEqual([]);
    expect(sqlName("CREATED_AT", snowflake.syntax)).toBe("CREATED_AT");
    expect(sqlName("created_at", snowflake.syntax)).toBe('"created_at"');
  });

  it("find Snowflake's strings, names, and placeholders in native text", () => {
    const { tokens } = lex(
      `select 'it\\'s {{x}}', $$ {{y}} ' $$, payload:city, ? from "T {{w}}" /* {{v}} */ where z = {{z}}`,
      snowflake.syntax,
    );
    expect(tokens.filter((token) => token.kind === "tag")).toEqual([
      expect.objectContaining({ name: "z" }),
    ]);
    expect(tokens.filter((token) => token.kind === "placeholder")).toEqual([
      expect.objectContaining({ text: "?" }),
    ]);
  });
});

describe("Snowflake's exact numbers", () => {
  const PRICE = "NUMBER(38,10)";
  const priced = (price: string | null, total = "NUMBER(10,2)") =>
    altered("products", {
      price: { baseType: "decimal", databaseType: price },
      vendor_id: { baseType: "decimal", databaseType: total, foreignKey: null },
    });
  const product = (expr: Expr, tables: ReturnType<typeof relations>) =>
    tryCompile(
      resolve(
        tableQuery("snowflake", "products", {
          custom: [{ name: "v", expr }],
          fields: [{ type: "custom", name: "v" } as never],
        }),
        metadataFrom(tables),
      ),
      snowflake,
      { reportTimeZone: "UTC", weekStart: 1 },
    );
  const written = (expr: Expr, tables: ReturnType<typeof relations>) => {
    const attempt = product(expr, tables);
    if (!attempt.ok) throw new Error(attempt.diagnostics.map((each) => each.message).join(" "));
    return attempt.request.text;
  };
  const refusal = (expr: Expr, tables: ReturnType<typeof relations>) => {
    const attempt = product(expr, tables);
    return attempt.ok ? undefined : attempt.diagnostics.map((each) => each.message).join(" ");
  };
  const times = (...args: Expr[]) => call("*", args);

  it("multiply as they are where Snowflake keeps every place", () => {
    // 2 and 10 places are the 12 a product keeps; a whole number adds none.
    expect(written(times(col("price"), col("vendor_id")), priced(PRICE))).toContain(
      '(t0."price" * t0."vendor_id")',
    );
    expect(written(times(col("id"), col("price")), priced("NUMBER(38,30)"))).toContain(
      '(t0."id" * t0."price")',
    );
  });

  it("multiply in DECFLOAT where Snowflake would drop places, and cast to every one of them", () => {
    expect(written(times(col("price"), col("price")), priced(PRICE))).toContain(
      'CAST((CAST(t0."price" AS DECFLOAT) * CAST(t0."price" AS DECFLOAT)) AS NUMBER(38, 20))',
    );
    // Places of what the dialect computed are counted too.
    const text = written(
      times(call("+", [col("price"), col("vendor_id")]), col("price")),
      priced(PRICE),
    );
    expect(text).toContain("AS NUMBER(38, 20))");
  });

  it("refuse a product with more places than a NUMBER has, or of numbers of unknown places", () => {
    expect(refusal(times(col("price"), col("price")), priced("NUMBER(38,19)"))).toMatch(
      /more digits after the point than Snowflake computes exactly/,
    );
    expect(refusal(times(col("price"), col("vendor_id")), priced(null))).toMatch(
      /did not say how many digits follow the point/,
    );
    // Sums need no such knowledge: they keep every place, or fail.
    expect(refusal(call("+", [col("price"), col("vendor_id")]), priced(null))).toBeUndefined();
  });

  it("choose among numbers of different places as one type that keeps them all", () => {
    const [price, vendor] = ['t0."price"', 't0."vendor_id"'];
    const choice = (tables: ReturnType<typeof relations>) =>
      written(call("coalesce", [col("vendor_id"), col("price")]), tables);
    expect(choice(priced(PRICE))).toContain(
      `COALESCE(CAST(${vendor} AS NUMBER(38, 10)), CAST(${price} AS NUMBER(38, 10)))`,
    );
    expect(choice(priced("DECFLOAT(38)"))).toContain(
      `COALESCE(CAST(${vendor} AS DECFLOAT), CAST(${price} AS DECFLOAT))`,
    );
    // Alike, or a double among them: chosen as they are.
    expect(choice(priced("NUMBER(38,2)"))).toContain(`COALESCE(${vendor}, ${price})`);
    const either = call("case", [call(">", [col("id"), lit(1)]), col("vendor_id"), col("price")]);
    expect(written(either, priced(PRICE))).toContain(
      `THEN CAST(${vendor} AS NUMBER(38, 10)) ELSE CAST(${price} AS NUMBER(38, 10)) END)`,
    );
  });

  it("round a double as its 15 digits, whatever their places, in one type", () => {
    const { text } = compiled("events", {
      custom: [{ name: "v", expr: call("round", [col("amount"), lit(2)]) }],
      fields: [{ type: "custom", name: "v" } as never],
    });
    // Rounded to any number of places from none to 18, and kept in 18.
    for (let places = 0; places <= 18; places++) {
      expect(text).toContain(`, ${places}) AS NUMBER(38, 18))`);
    }
  });

  it("refuse arithmetic Snowflake would round past a DECFLOAT's 38 digits", () => {
    const tables = priced("DECFLOAT(38)");
    const price = col("price");
    const rounded = /keeps 38 digits of these numbers and rounds what needs more/;
    const two = lit(2);
    // (x + 2) - x is 1 where x is 38 nines.
    for (const expr of [
      call("-", [call("+", [price, two]), price]),
      call("+", [price, two]),
      call("-", [two, price]),
      times(price, price),
      times(call("-", [price]), two),
      times(call("coalesce", [price, col("vendor_id")]), two),
      call("+", [call("round", [price, two]), two]),
    ]) {
      expect(refusal(expr, tables), JSON.stringify(expr)).toMatch(rounded);
    }
    const summed = (name: string) =>
      tryCompile(
        resolve(
          tableQuery("snowflake", "products", {
            aggregations: [{ name: "v", expr: call(name, [price]) }],
          }),
          metadataFrom(tables),
        ),
        snowflake,
        { reportTimeZone: "UTC", weekStart: 1 },
      );
    const total = summed("sum");
    expect(total.ok ? "" : total.diagnostics[0]?.message).toMatch(rounded);
    for (const name of ["min", "max", "avg", "median"]) expect(summed(name).ok, name).toBe(true);
  });

  it("compute with a DECFLOAT what adds no digits to it, and in doubles once told to", () => {
    const tables = priced("DECFLOAT(38)");
    const price = col("price");
    expect(written(call("-", [price]), tables)).toContain('(- t0."price")');
    expect(written(call("abs", [price]), tables)).toContain('ABS(t0."price")');
    expect(written(call("round", [price, lit(2)]), tables)).toContain('ROUND(t0."price", 2)');
    const double = 'CAST(t0."price" AS FLOAT)';
    expect(written(times(call("to-number", [price]), price), tables)).toContain(` * ${double})`);
    expect(written(call("/", [price, lit(3)]), tables)).toContain(`(${double} / CAST(`);
  });

  it("divide in doubles, whatever its operands are bound or stored as", () => {
    const text = (expr: Expr) => {
      const made = compiled("events", {
        custom: [{ name: "v", expr }],
        fields: [{ type: "custom", name: "v" } as never],
      }).text;
      return made.slice("SELECT ".length, made.indexOf(' AS "v"'));
    };
    const constant = (digits: string) => `CAST(CAST(? AS NUMBER(${digits})) AS FLOAT)`;
    // Of two NUMBER(2, 1), Snowflake gives seven places: 0.3529412.
    expect(text(call("/", [lit(1.2), lit(3.4)]))).toBe(
      `(${constant("2, 1")} / ${constant("2, 1")})`,
    );
    const amount = 't0."amount"';
    expect(text(call("/", [col("amount"), lit(3.4)]))).toBe(`(${amount} / ${constant("2, 1")})`);
    // What is computed from constants is a NUMBER though Novi calls it a double.
    const either = call("coalesce", [lit(1.2), lit(3.4)]);
    expect(text(call("/", [either, lit(3)]))).toMatch(
      /^\(CAST\(COALESCE\(.*\) AS FLOAT\) \/ CAST\(.*AS FLOAT\)\)$/,
    );
    expect(text(times(either, lit(3)))).toMatch(/^\(CAST\(COALESCE\(.*\) AS FLOAT\) \* /);
    // A divisor that may not be finite is made missing before it is a double.
    expect(text(call("/", [lit(1.2), col("amount")]))).toContain(
      ` / NULLIF((CASE WHEN ${amount} > CAST('-inf' AS FLOAT) AND ${amount} < CAST('inf' AS FLOAT) THEN ${amount} END), 0))`,
    );
  });

  it("compute with a double in doubles, constants included, so no place is dropped", () => {
    const text = compiled("events", {
      custom: [{ name: "v", expr: times(col("amount"), lit(0.1)) }],
      fields: [{ type: "custom", name: "v" } as never],
    }).text;
    expect(text).toContain('(t0."amount" * CAST(CAST(? AS NUMBER(1, 1)) AS FLOAT))');
  });

  it("bind exact numbers as written, and refuse what no NUMBER holds", () => {
    const bound = (digits: string) => snowflake.bind(1, digits, "exact").text;
    expect(bound("12.50")).toBe("CAST(? AS NUMBER(4, 2))");
    expect(bound("-0.001")).toBe("CAST(? AS NUMBER(3, 3))");
    expect(bound("9223372036854775808")).toBe("CAST(? AS NUMBER(19, 0))");
    expectBinding(snowflake, [
      ["9".repeat(38), "bound"],
      [`0.${"1".repeat(37)}`, "bound"],
      ["9".repeat(39), "at most 38 digits"],
      [`0.${"1".repeat(38)}`, "at most 38 digits"],
    ]);
  });

  it("bind a double as a NUMBER only where the NUMBER reads back as the same double", () => {
    const bound = (value: number) => snowflake.bind(1, value, "number");
    expect(bound(0.1)).toEqual({ text: "CAST(? AS NUMBER(1, 1))", value: "0.1" });
    expect(bound(0.30000000000000004)).toEqual({
      text: "CAST(? AS FLOAT)",
      value: 0.30000000000000004,
    });
    expect(bound(1e-7)).toEqual({ text: "CAST(? AS FLOAT)", value: 1e-7 });
    // Beside a column of doubles a constant is read from its digits.
    const { where, params } = whereOf("events", call(">", [col("amount"), lit(0.5)]));
    expect(where).toContain('t0."amount" > TO_DOUBLE(CAST(? AS VARCHAR))');
    expect(params).toEqual(["0.5"]);
  });
});

describe("Snowflake errors", () => {
  const mapped = (fields: Record<string, unknown>) => {
    const error = snowflake.mapError(Object.assign(new Error(String(fields.message)), fields));
    if (!isNoviError(error)) throw new Error("Not mapped to a NoviError.");
    return error.code;
  };

  it("say what stopped a run, by the SQLSTATE the service sends", () => {
    expect(mapped({ code: "000604", sqlState: "57014", message: "SQL execution canceled" })).toBe(
      "query-cancelled",
    );
    expect(
      mapped({
        code: "000630",
        sqlState: "57014",
        message: "Statement reached its statement or warehouse timeout of 10 second(s)",
      }),
    ).toBe("query-timeout");
    expect(
      mapped({ code: "000606", sqlState: "57P03", message: "No active warehouse selected" }),
    ).toBe("datasource-unavailable");
    expect(mapped({ code: "000904", sqlState: "42000", message: "invalid identifier 'X'" })).toBe(
      "query-failed",
    );
  });
});

forEachEngine(
  ({ engines, it }) => {
    it("a policy for one name lets no other through, whatever the column's collation", async () => {
      const [engine] = engines;
      if (engine === undefined) return;
      const types: [string, string][] = [
        ["id", "NUMBER(38,0)"],
        ["team", "VARCHAR(80) COLLATE 'en-ci'"],
      ];
      await engine.create("teams", types, [
        [1, "Acme"],
        [2, "ACME"],
        [3, "acme"],
      ]);
      await engine.create("members", types, [
        [1, "ACME"],
        [2, "Acme"],
      ]);
      const reported = await SNOWFLAKE.keys.catalog?.(engine, "teams");
      expect(reported).toContainEqual(["team", "VARCHAR(80)"]);
      const schema = schemaOf("snowflake");
      const plain = { semanticType: null, temporalStorage: null, visibility: "visible" } as const;
      const columns = (link: ColumnInfo["foreignKey"]): ColumnInfo[] => [
        {
          ...plain,
          name: "id",
          displayName: "ID",
          baseType: "integer",
          databaseType: "NUMBER(38,0)",
          primaryKey: true,
          foreignKey: null,
          display: null,
          fingerprint: null,
        },
        {
          ...plain,
          name: "team",
          displayName: "Team",
          baseType: "string",
          databaseType: "VARCHAR(80)",
          primaryKey: false,
          foreignKey: link,
          display: null,
          fingerprint: null,
        },
      ];
      const metadata = metadataFrom([
        { schema, name: "teams", displayName: "Teams", columns: columns(null) },
        {
          schema,
          name: "members",
          displayName: "Members",
          columns: columns({ schema, table: "teams", column: "team" }),
        },
      ]);
      const ask = async (table: string, stage: Stage, policy?: Expr) => {
        const { request } = compile(
          resolve(tableQuery("snowflake", table, stage), metadata),
          snowflake,
          { reportTimeZone: "UTC", weekStart: 1, rowPolicy: () => policy },
        );
        return (await engine.raw(request.text, request.params)).map((row) => row.map(String));
      };
      const ids: Stage = {
        fields: [col("id")],
        orderBy: [{ by: col("id"), direction: "asc" }],
      };
      const team = col("team");
      expect(await ask("teams", ids, call("=", [team, lit("Acme")]))).toEqual([["1"]]);
      expect(await ask("teams", ids, call("in", [team, lit("Acme"), lit("x")]))).toEqual([["1"]]);
      const others = call("!=", [team, lit("Acme")]);
      expect(await ask("teams", { ...ids, filters: [others] })).toEqual([["2"], ["3"]]);
      // A link by the name reaches the row of the same text, and only that.
      const linked: Stage = { ...ids, fields: [col("id"), col("id", { via: ["team"] })] };
      expect(await ask("members", linked)).toEqual([
        ["1", "2"],
        ["2", "1"],
      ]);
      const groups = await ask("teams", {
        breakouts: [{ name: "team", expr: team }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      });
      expect(groups.sort()).toEqual([
        ["ACME", "1"],
        ["Acme", "1"],
        ["acme", "1"],
      ]);
    });

    it("Snowflake's exact products are exact, on the engine", async () => {
      const [engine] = engines;
      if (engine === undefined) return;
      await engine.create(
        "prices",
        [
          ["id", "NUMBER(38,0)"],
          ["a", "NUMBER(20,10)"],
          ["b", "NUMBER(20,8)"],
        ],
        [
          [1, "0.0000000001", "0.00000001"],
          [2, "1.0000000001", "-3.00000001"],
        ],
      );
      const column = (name: string, databaseType: string): ColumnInfo => ({
        name,
        displayName: name,
        baseType: name === "id" ? "integer" : "decimal",
        databaseType,
        semanticType: null,
        temporalStorage: null,
        primaryKey: name === "id",
        foreignKey: null,
        visibility: "visible",
        display: null,
        fingerprint: null,
      });
      const query = {
        type: "structured" as const,
        version: 1 as const,
        datasourceId: DATASOURCE,
        source: { type: "table" as const, schema: schemaOf("snowflake"), table: "prices" },
        stages: [
          {
            custom: [{ name: "v", expr: call("*", [col("a"), col("b")]) }],
            fields: [{ type: "custom", name: "v" } as never],
            orderBy: [{ by: col("id"), direction: "asc" as const }],
          },
        ],
      };
      const { request } = compile(
        resolve(
          query,
          metadataFrom([
            {
              schema: schemaOf("snowflake"),
              name: "prices",
              displayName: "Prices",
              columns: [
                column("id", "NUMBER(38,0)"),
                column("a", "NUMBER(20,10)"),
                column("b", "NUMBER(20,8)"),
              ],
            },
          ]),
        ),
        snowflake,
        { reportTimeZone: "UTC", weekStart: 1 },
      );
      // As text: a double would not hold every digit.
      const rows = await engine.raw(
        `SELECT CAST(v AS VARCHAR) FROM (${request.text}) AS answers (v)`,
        request.params,
      );
      expect(rows).toEqual([["0.000000000000000001"], ["-3.000000010300000001"]]);
    });
  },
  { of: [SNOWFLAKE] },
);

describe("the tests' own client of an account", () => {
  // The cases of the driver's tests (`packages/connectors/test/snowflake.test.ts`).
  it("signs in where and as whom the driver does", () => {
    expect(signInOf("myorg-my_account", "novi")).toEqual({
      host: "myorg-my-account.snowflakecomputing.com",
      subject: "MYORG-MY_ACCOUNT.NOVI",
    });
    expect(signInOf("xy12345.us-east-2.aws", "novi")).toEqual({
      host: "xy12345.us-east-2.aws.snowflakecomputing.com",
      subject: "XY12345.NOVI",
    });
  });

  it("binds a number past the digits of an exact one as a double", () => {
    expect(binding(1e300)).toEqual({ type: "REAL", value: "1e+300" });
    expect(binding(1.5)).toEqual({ type: "REAL", value: "1.5" });
    expect(binding(42)).toEqual({ type: "FIXED", value: "42" });
  });

  it("reads a time only in the form it asks for", () => {
    expect(readCell("2026-01-15", "DATE")).toBe("2026-01-15");
    expect(readCell("1970-01-01 00:00:01.500000000", "TIMESTAMP_NTZ")).toBe(
      "1970-01-01T00:00:01.500",
    );
    expect(readCell("1970-01-01 01:00:01.999999999 +01:00", "TIMESTAMP_TZ")).toBe(1999);
    expect(readCell("1.5", "FIXED")).toBe("1.5");
    for (const type of ["DATE", "TIMESTAMP_NTZ", "TIMESTAMP_LTZ"]) {
      expect(() => readCell("1.500000000", type), type).toThrow(/another form/);
    }
    expect(() => readCell("2026-01-15 00:00:00.000000000", "TIMESTAMP_LTZ")).toThrow();
  });
});
