import type { StructuredQuery } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { builtinFunctions, resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import {
  compile,
  type Dialect,
  duckdb,
  mysql,
  postgres,
  sqlite,
  supportedFunctions,
  tryCompile,
} from "../src/index.ts";
import { relations, tableQuery } from "./fixtures.ts";

/**
 * The SQL each dialect writes, asserted as text. No MySQL server runs here
 * (MariaDB, which shares most of its SQL, runs every suite), so for what is
 * MySQL's own these assertions are what checks it.
 */

const mysqlMetadata = metadataFrom(
  relations("mysql").map((relation) => ({
    ...relation,
    schema: "shop",
    columns: relation.columns.map((column) =>
      column.foreignKey
        ? { ...column, foreignKey: { ...column.foreignKey, schema: "shop" } }
        : column,
    ),
  })),
);
const pgMetadata = metadataFrom(relations("postgres"));

/** Whether a stored MySQL date or time names a day, and the column read as missing where not. */
const namesADay = (column: string) =>
  `(YEAR(${column}) >= 1 AND MONTH(${column}) >= 1 AND DAY(${column}) >= 1 AND DAY(${column}) <= DAY(LAST_DAY(${column})))`;
const dated = (column: string) => `(CASE WHEN ${namesADay(column)} THEN ${column} END)`;

const summary = (schema: string | null): StructuredQuery =>
  ({
    ...tableQuery("postgres", "orders", {
      filters: [
        call("=", [col("status"), lit("paid")]),
        call("time-range", [
          col("created_at"),
          lit("2026-01-01T05:00:00.000Z", "datetime"),
          lit(null),
        ]),
      ],
      breakouts: [
        {
          name: "created_at_month",
          expr: call("time-bucket", [col("created_at")], { unit: "month" }),
        },
        { name: "category", expr: col("category", { via: ["product_id"] }) },
      ],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
      orderBy: [{ by: { type: "output", name: "sum_total" }, direction: "desc" }],
      limit: 10,
    }),
    source: { type: "table", schema, table: "orders" },
  }) as StructuredQuery;

const options = { reportTimeZone: "America/New_York", weekStart: 1 as const, maxRows: 2000 };

describe("the SQL each dialect writes", () => {
  it("PostgreSQL", () => {
    const compiled = compile(resolve(summary("public"), pgMetadata), postgres, options);
    expect(compiled.request.text).toBe(
      [
        'SELECT DATE_TRUNC(\'month\', (t0."created_at" AT TIME ZONE CAST($1 AS text))) AS c0, t1."category" AS c1, SUM(t0."total") AS c2',
        'FROM "public"."orders" AS t0',
        'LEFT JOIN "public"."products" AS t1 ON t0."product_id" = t1."id"',
        'WHERE (t0."status" = CAST($2 AS text)) AND ((t0."created_at" >= CAST($3 AS timestamptz)))',
        "GROUP BY 1, 2",
        // Groups that tie on the sum are told apart by the groupings.
        "ORDER BY c2 DESC NULLS LAST, c0 ASC NULLS LAST, c1 ASC NULLS LAST",
        "LIMIT 10",
      ].join("\n"),
    );
    expect(compiled.request.params).toEqual([
      "America/New_York",
      "paid",
      "2026-01-01T05:00:00.000Z",
    ]);
    // What each value stands for, as the compiler knew it, for engines with typed parameters.
    expect(compiled.request.kinds).toEqual(["zone", "text", "instant"]);
    expect(compiled.decoding).toEqual([
      { baseType: "datetime", time: "report-local" },
      { baseType: "string" },
      { baseType: "decimal" },
    ]);
    expect(compiled.columns.map((column) => column.name)).toEqual([
      "created_at_month",
      "category",
      "sum_total",
    ]);
  });

  it("MySQL", () => {
    const compiled = compile(resolve(summary("shop"), mysqlMetadata), mysql, options);
    // A named zone converts only within the server's range; outside it, missing.
    const convertible = (value: string) =>
      `(FROM_UNIXTIME(NULLIF(UNIX_TIMESTAMP(FROM_UNIXTIME(NULLIF(UNIX_TIMESTAMP(${value}), 0)) + INTERVAL '3:14:08' HOUR_SECOND), 0)) - INTERVAL '3:14:08' HOUR_SECOND)`;
    // A date that names no day is missing, read and filtered alike.
    const month = `CAST(DATE_FORMAT(CONVERT_TZ(${convertible(dated("t0.`created_at`"))}, '+00:00', ?), '%Y-%m-01') AS DATETIME(6))`;
    // Text by code point, whatever the column's collation.
    const category = "(CONVERT(t1.`category` USING utf8mb4) COLLATE utf8mb4_0900_bin)";
    expect(compiled.request.text).toBe(
      [
        `SELECT ${month} AS c0, ${category} AS c1, SUM(t0.\`total\`) AS c2`,
        "FROM `shop`.`orders` AS t0",
        "LEFT JOIN `shop`.`products` AS t1 ON t0.`product_id` = t1.`id`",
        // The stored column first, so its index serves the filter, then the text exactly.
        `WHERE (t0.\`status\` = ? AND (CONVERT(t0.\`status\` USING utf8mb4) COLLATE utf8mb4_0900_bin) = ?) AND (((t0.\`created_at\` >= CAST(? AS DATETIME(6))) AND ${namesADay("t0.`created_at`")}))`,
        "GROUP BY 1, 2",
        // Outputs by their expressions: inside one, an alias names an input's column first.
        // Missing values sort last descending already.
        `ORDER BY SUM(t0.\`total\`) DESC, (${month} IS NULL), ${month} ASC, (${category} IS NULL), ${category} ASC`,
        "LIMIT 10",
      ].join("\n"),
    );
    expect(compiled.request.params).toEqual([
      "America/New_York",
      "paid",
      "paid",
      "2026-01-01 05:00:00.000",
      "America/New_York",
      "America/New_York",
    ]);
  });

  it("MySQL: instants reach the driver as ISO text, and booleans stored as numbers are not zero", () => {
    const query = {
      ...tableQuery("postgres", "orders", {
        filters: [call("=", [col("active", { via: ["user_id"] }), lit(true)])],
        fields: [col("created_at"), col("total")],
      }),
      source: { type: "table", schema: "shop", table: "orders" },
    } as StructuredQuery;
    const compiled = compile(resolve(query, mysqlMetadata), mysql, { ...options, maxRows: 5 });
    expect(compiled.request.text).toBe(
      [
        `SELECT DATE_FORMAT(${dated("t0.`created_at`")}, '%Y-%m-%dT%H:%i:%s.%fZ') AS c0, t0.\`total\` AS c1`,
        "FROM `shop`.`orders` AS t0",
        "LEFT JOIN `shop`.`people` AS t1 ON t0.`user_id` = t1.`id`",
        // True is any number but zero, as it is shown; a range of the stored column.
        "WHERE (t1.`active` <> 0)",
        // Rows cut by a limit come in the order of the table's key.
        "ORDER BY (t0.`id` IS NULL), t0.`id` ASC",
        "LIMIT 5",
      ].join("\n"),
    );
    expect(compiled.request.params).toEqual([]);
    expect(compiled.decoding[0]).toEqual({ baseType: "datetime", time: "instant" });
  });

  it("MySQL: text matching, division, weeks, and case-sensitive matches", () => {
    const query = {
      ...tableQuery("postgres", "events", {
        custom: [
          { name: "ratio", expr: call("/", [col("count"), col("amount")]) },
          { name: "week", expr: call("time-bucket", [col("day")], { unit: "week" }) },
        ],
        filters: [
          call("contains", [col("label"), lit("50%_off")]),
          call("starts-with", [col("label"), lit("A")], { caseSensitive: true }),
        ],
        fields: [
          { type: "custom", name: "ratio" },
          { type: "custom", name: "week" },
        ],
      }),
      source: { type: "table", schema: "shop", table: "events" },
    } as StructuredQuery;
    const compiled = compile(resolve(query, mysqlMetadata), mysql, {
      ...options,
      reportTimeZone: "UTC",
    });
    const [select, from, where, order, limit] = compiled.request.text.split("\n");
    const day = dated("t0.`day`");
    expect(select).toBe(
      `SELECT (CASE WHEN ABS(CAST(t0.\`count\` AS DOUBLE)) > LEAST(ABS(CAST(t0.\`amount\` AS DOUBLE)), 1) * 1.7976931348623157e308 THEN NULL WHEN ABS(CAST(t0.\`amount\` AS DOUBLE)) > 1 AND ABS(CAST(t0.\`count\` AS DOUBLE)) <= GREATEST(ABS(CAST(t0.\`amount\` AS DOUBLE)), 1) * 4.9406564584124654e-324 THEN CAST(t0.\`count\` AS DOUBLE) * 0 ELSE CAST(t0.\`count\` AS DOUBLE) / NULLIF(CAST(t0.\`amount\` AS DOUBLE), 0) END) AS c0, DATE(CAST(DATE_SUB(DATE(CAST(${day} AS DATETIME(6))), INTERVAL MOD(DAYOFWEEK(CAST(${day} AS DATETIME(6))) - 1 + 7 - CAST(? AS SIGNED), 7) DAY) AS DATETIME(6))) AS c1`,
    );
    expect(from).toBe("FROM `shop`.`events` AS t0");
    // Both sides are case-folded by fixed case tables and compared by code point.
    const label = "(CONVERT(t0.`label` USING utf8mb4) COLLATE utf8mb4_0900_bin)";
    expect(where).toMatch(/^WHERE \(\((REPLACE\()+LOWER\(REPLACE\(/u);
    expect(where).toContain(
      `LOWER(REPLACE((CONVERT(${label} USING utf8mb4) COLLATE utf8mb4_0900_bin), 'İ', '\ufdd0')), 'ſ', 's')`,
    );
    expect(where).toContain("'ẛ', 'ṡ') COLLATE utf8mb4_0900_bin) LIKE (");
    expect(where).toContain(
      "LOWER(REPLACE((CONVERT(? USING utf8mb4) COLLATE utf8mb4_0900_bin), 'İ', '\ufdd0'))",
    );
    expect(where).toContain(
      `ESCAPE '!') AND ((CONVERT(${label} USING utf8mb4) COLLATE utf8mb4_0900_bin) LIKE (CONVERT(? USING utf8mb4) COLLATE utf8mb4_0900_bin) ESCAPE '!')`,
    );
    expect(order).toBe("ORDER BY (t0.`id` IS NULL), t0.`id` ASC");
    expect(limit).toBe("LIMIT 2000");
    expect(compiled.request.params).toEqual([1, "%50!%!_off%", "A%"]);
  });

  it("SQLite and DuckDB write the same query their own way", () => {
    const sqliteText = compile(
      resolve(summary(null), metadataFrom(relations("sqlite"))),
      sqlite,
      options,
    ).request.text;
    expect(sqliteText).toContain(
      "NOVI_TO_ZONE(CAST(ROUND(UNIXEPOCH(t0.\"created_at\", 'subsec') * 1000) AS INTEGER), ?1)",
    );
    expect(sqliteText).toContain("LIMIT 10");
    const duckText = compile(
      resolve(summary("main"), metadataFrom(relations("duckdb"))),
      duckdb,
      options,
    ).request.text;
    expect(duckText).toContain(
      "DATE_TRUNC('month', TIMEZONE(CAST($1 AS VARCHAR), t0.\"created_at\"))",
    );
  });

  it("writes a row limit as a checked whole number and every value as a parameter", () => {
    const query = tableQuery("postgres", "orders", {
      filters: [call("=", [col("total"), lit(12.5)]), call("=", [col("quantity"), lit(3)])],
      limit: 7,
    });
    const compiled = compile(resolve(query, pgMetadata), postgres, {
      reportTimeZone: "UTC",
      weekStart: 1,
    });
    expect(compiled.request.text).toContain("CAST($1 AS numeric)");
    expect(compiled.request.text).toContain("CAST($2 AS bigint)");
    expect(compiled.request.text.endsWith("LIMIT 7")).toBe(true);
    expect(compiled.request.params).toEqual([12.5, 3]);
    expect(() =>
      compile(resolve(query, pgMetadata), postgres, {
        reportTimeZone: "UTC",
        weekStart: 1,
        maxRows: 1.5,
      }),
    ).toThrow();
  });

  it("splits long lists past the dialect's longest", () => {
    const small: Dialect = { ...postgres, maxInList: 2 };
    const query = tableQuery("postgres", "orders", {
      filters: [call("in", [col("id"), lit(1), lit(2), lit(3)])],
    });
    const text = compile(resolve(query, pgMetadata), small, { reportTimeZone: "UTC", weekStart: 1 })
      .request.text;
    expect(text).toContain(
      'WHERE (t0."id" IN (CAST($1 AS bigint), CAST($2 AS bigint)) OR t0."id" IN (CAST($3 AS bigint)))',
    );
  });
});

describe("what a dialect cannot do", () => {
  const median = tableQuery("postgres", "orders", {
    aggregations: [{ name: "median", expr: call("median", [col("total")]) }],
  });

  it("is a diagnostic, not wrong SQL", () => {
    for (const dialect of [sqlite, mysql]) {
      const result = tryCompile(resolve(median, pgMetadata), dialect, {
        reportTimeZone: "UTC",
        weekStart: 1,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.diagnostics).toEqual([
          {
            path: "stages[0].aggregations[0].expr",
            code: "unsupported-function",
            message: `${dialect.displayName} cannot compute Median.`,
            severity: "error",
          },
        ]);
      }
      try {
        compile(resolve(median, pgMetadata), dialect, { reportTimeZone: "UTC", weekStart: 1 });
        expect.unreachable();
      } catch (error) {
        expect(isNoviError(error) && error.code).toBe("unsupported");
      }
    }
  });

  it("lists what each dialect supports for the builder", () => {
    const functions = builtinFunctions();
    expect(supportedFunctions(mysql, functions).has("median")).toBe(false);
    expect(supportedFunctions(mysql, functions).has("stddev")).toBe(true);
    // Every function but the DuckDB-only approximate count.
    expect(supportedFunctions(postgres, functions).size).toBe(functions.list().length - 1);
    expect(supportedFunctions(postgres, functions).has("approx-distinct")).toBe(false);
    expect(supportedFunctions(duckdb, functions).has("approx-distinct")).toBe(true);
  });

  it("refuses full joins in MySQL, unresolved relative dates, and queries with errors", () => {
    const join = {
      ...tableQuery("postgres", "orders", {
        joins: [
          {
            alias: "p",
            source: { type: "table", schema: "shop", table: "products" },
            strategy: "full",
            on: call("=", [col("product_id"), col("id", { join: "p" })]),
          },
        ],
      }),
      source: { type: "table", schema: "shop", table: "orders" },
    } as StructuredQuery;
    const joined = tryCompile(resolve(join, mysqlMetadata), mysql, {
      reportTimeZone: "UTC",
      weekStart: 1,
    });
    expect(joined.ok === false && joined.diagnostics.map((d) => d.path)).toEqual([
      "stages[0].joins[0]",
    ]);

    const relative = tableQuery("postgres", "orders", {
      filters: [
        call("time-relative", [col("created_at")], {
          direction: "last",
          amount: 1,
          unit: "day",
          includeCurrent: false,
        }),
      ],
    });
    const unresolved = tryCompile(resolve(relative, pgMetadata), postgres, {
      reportTimeZone: "UTC",
      weekStart: 1,
    });
    expect(unresolved.ok === false && unresolved.diagnostics.map((d) => d.code)).toEqual([
      "unsupported-function",
    ]);

    const broken = tableQuery("postgres", "orders", {
      filters: [call("=", [col("nope"), lit(1)])],
    });
    expect(() =>
      compile(resolve(broken, pgMetadata), postgres, { reportTimeZone: "UTC", weekStart: 1 }),
    ).toThrow("There is no column named nope here.");
  });

  it("refuses more values than the engine binds", () => {
    const values = Array.from({ length: 70_000 }, (_, index) => lit(index));
    const query = tableQuery("postgres", "orders", {
      filters: [call("in", [col("id"), ...values])],
    });
    const result = tryCompile(resolve(query, pgMetadata), postgres, {
      reportTimeZone: "UTC",
      weekStart: 1,
    });
    expect(result.ok === false && result.diagnostics[0]?.message).toMatch(
      /uses 70000 values, more than PostgreSQL accepts/,
    );
  });

  it("maps engine errors to Novi's codes without exposing their text", () => {
    expect(
      postgres.mapError({ code: "57014", message: "canceling statement due to statement timeout" })
        .code,
    ).toBe("query-timeout");
    expect(postgres.mapError({ code: "08006", message: "connection failure" }).code).toBe(
      "datasource-unavailable",
    );
    expect(
      postgres.mapError({ code: "42P01", message: 'relation "x" does not exist' }),
    ).toMatchObject({
      code: "query-failed",
      message: "The database could not run this query.",
    });
    expect(sqlite.mapError({ errcode: 9 }).code).toBe("query-cancelled");
    expect(sqlite.mapError({ errcode: 14 }).code).toBe("datasource-unavailable");
    expect(duckdb.mapError(new Error("INTERRUPT Error: Interrupted!")).code).toBe(
      "query-cancelled",
    );
    expect(mysql.mapError({ errno: 3024 }).code).toBe("query-timeout");
    expect(mysql.mapError({ errno: 1045 }).code).toBe("datasource-unavailable");
    expect(mysql.mapError("weird").code).toBe("query-failed");
  });
});
