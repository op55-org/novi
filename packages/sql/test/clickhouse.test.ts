import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { clickhouse, compile, param, render, sql } from "../src/index.ts";
import { lex } from "../src/native/lexer.ts";
import { relations, tableQuery } from "./fixtures.ts";

/**
 * What must hold in ClickHouse statements themselves: values are typed query
 * parameters, names are quoted as ClickHouse reads them, and the settings
 * the SQL relies on are declared. What the SQL means is held by the suites
 * every engine runs.
 */

const compiled = (filters: Parameters<typeof call>[1]) =>
  compile(
    resolve(
      tableQuery("clickhouse", "orders", { filters, fields: [col("id")] }),
      metadataFrom(relations("clickhouse")),
    ),
    clickhouse,
    { reportTimeZone: "UTC", weekStart: 1 },
  ).request;

describe("ClickHouse statements", () => {
  it("bind every value as a typed query parameter, never as text", () => {
    const request = compiled([
      call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
      call(">", [col("total"), lit(10.5)]),
      call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
      call("in", [col("quantity"), lit(1), lit(2)]),
    ]);
    expect(request.text).not.toContain("DROP TABLE");
    expect(request.text).toContain("{p1:String}");
    expect(request.text).toContain("{p2:Float64}");
    expect(request.text).toContain("{p3:DateTime64(3, 'UTC')}");
    // A list of choices is one array in the column's own type (`Dialect.bindList`).
    expect(request.text).toContain("IN {p4:Array(Int32)}");
    expect(request.params).toEqual([
      "paid'); DROP TABLE orders; --",
      10.5,
      "2026-01-15 10:00:00.000",
      "[1,2]",
    ]);
    expect(request.kinds).toEqual(["text", "number", "instant", "list"]);
  });

  it("give a missing value a type that holds one, and exact numbers their scale", () => {
    const missing = render(sql`${param(null, "date")}`, clickhouse);
    expect(missing.text).toBe("{p1:Nullable(Date32)}");
    expect(missing.params).toEqual([null]);
    const exact = render(sql`${param("9007199254740993.25", "exact")}`, clickhouse);
    expect(exact.text).toBe("{p1:Decimal(38, 2)}");
  });

  it("sum a column of 32 bits in 64, missing for a group of 2^32 rows or more, and a wider one in 128", () => {
    const summed = (column: string) =>
      compile(
        resolve(
          tableQuery("clickhouse", "orders", {
            aggregations: [{ name: "s", expr: call("sum", [col(column)]) }],
          }),
          metadataFrom(relations("clickhouse")),
        ),
        clickhouse,
        { reportTimeZone: "UTC", weekStart: 1 },
      ).request.text;
    // `quantity` is an Int32, `id` an Int32, `total` a Decimal.
    expect(summed("quantity")).toContain(
      "if(count() < 4294967296, sumOrNull(toInt64(t0.`quantity`)), NULL)",
    );
    expect(summed("total")).not.toContain("count()");
  });

  it("quote names as ClickHouse reads them, backslashes included", () => {
    expect(clickhouse.quoteIdentifier("plain")).toBe("`plain`");
    expect(clickhouse.quoteIdentifier("a`b")).toBe("`a\\`b`");
    expect(clickhouse.quoteIdentifier("a\\`; DROP")).toBe("`a\\\\\\`; DROP`");
    expect(() => clickhouse.quoteIdentifier("a\u0000b")).toThrow(/cannot be written/);
  });

  it("declare the settings their meaning depends on", () => {
    expect(clickhouse.session?.settings).toMatchObject({
      join_use_nulls: 1,
      join_default_strictness: "ALL",
      transform_null_in: 0,
      enable_positional_arguments: 1,
      session_timezone: "UTC",
      limit: 0,
      group_by_overflow_mode: "throw",
    });
  });

  it("find ClickHouse's own placeholders and quoted names in native text", () => {
    const { tokens } = lex(
      "select `a\\`{{x}}`, {y:String} from t where z = {{z}} # {{comment}}",
      clickhouse.syntax,
    );
    expect(tokens.filter((token) => token.kind === "tag")).toEqual([
      expect.objectContaining({ name: "z" }),
    ]);
    expect(tokens.filter((token) => token.kind === "placeholder")).toEqual([
      expect.objectContaining({ text: "{y:String}" }),
    ]);
  });
});
