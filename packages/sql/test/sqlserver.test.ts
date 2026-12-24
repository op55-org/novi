import type { Expr, Stage } from "@novi/core";
import { call, clockChanges, clockStart, col, lit, metadataFrom, zonedParts } from "@novi/core";
import { resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { type CompileOptions, compile, raw, render, sql, sqlserver } from "../src/index.ts";
import { SQLSERVER } from "./engines/sqlserver.ts";
import { forEachEngine } from "./engines.ts";
import { relations, tableQuery } from "./fixtures.ts";

/**
 * What must hold in SQL Server's statements themselves, beyond what the
 * suites every engine runs check on PostgreSQL with stand-ins: T-SQL's
 * shape (predicates, limits, and sort keys where it takes them), a stored
 * column compared as it is stored so that an index serves it, and its
 * zones, which are tables Novi writes and so are held to core's clock.
 */

const NY = "America/New_York";

const compiled = (table: string, stages: Stage[], options: Partial<CompileOptions> = {}) => {
  const [stage = {}] = stages;
  const query = { ...tableQuery("sqlserver", table, stage), stages };
  return compile(resolve(query, metadataFrom(relations("sqlserver"))), sqlserver, {
    reportTimeZone: NY,
    sourceTimeZone: NY,
    weekStart: 1,
    ...options,
  }).request;
};

const whereOf = (table: string, filter: Expr) => {
  const { text, params } = compiled(table, [{ filters: [filter], fields: [col("id")] }]);
  return { where: text.split("\n").find((line) => line.startsWith("WHERE ")) ?? "", params };
};

describe("SQL Server's statements", () => {
  it("bind every value, and give a number the digits it is written with", () => {
    const { text, params } = compiled("orders", [
      {
        filters: [
          call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
          call(">", [col("total"), lit(10.5)]),
          call(">", [col("total"), lit(1e300)]),
          call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
          call("in", [col("quantity"), lit(1), lit(2)]),
        ],
        fields: [col("id")],
      },
    ]);
    expect(text).not.toContain("DROP TABLE");
    expect(text).toContain("t0.[total] > CAST(@p2 AS decimal(3, 1))");
    expect(text).toContain("t0.[total] > @p3");
    expect(text).toContain("t0.[created_at] >= CAST(@p4 AS datetime2(3))");
    expect(text).toContain("t0.[quantity] IN (@p5, @p6)");
    expect(params).toEqual([
      "paid'); DROP TABLE orders; --",
      "10.5",
      1e300,
      "2026-01-15T10:00:00.000",
      1,
      2,
    ]);
  });

  it("compare a period with the stored column, whatever way it stores a time", () => {
    const period = (at: Expr) =>
      call("time-range", [at, lit("2026-01-01", "date"), lit("2026-01-31", "date")]);
    for (const [table, column, bound, params] of [
      [
        "orders",
        "created_at",
        ["CAST(@p1 AS datetime2(3))", "CAST(@p2 AS datetime2(3))"],
        ["2026-01-01T05:00:00.000", "2026-01-31T05:00:00.000"],
      ],
      [
        "events",
        "at_local",
        ["CAST(@p1 AS datetime2(3))", "CAST(@p2 AS datetime2(3))"],
        ["2026-01-01T00:00:00.000", "2026-01-31T00:00:00.000"],
      ],
      [
        "events",
        "day",
        ["CAST(@p1 AS date)", "CAST(@p2 AS date)"],
        ["2026-01-01", "2026-01-31"],
      ],
      ["events", "at_seconds", ["@p1", "@p2"], [1767243600, 1769835600]],
    ] as const) {
      expect(whereOf(table, period(col(column)))).toEqual({
        where: `WHERE ((t0.[${column}] >= ${bound[0]}) AND (t0.[${column}] < ${bound[1]}))`,
        params,
      });
    }
  });

  it("compare one value of text with the column as stored, and then by its characters", () => {
    const { where } = whereOf("orders", call("=", [col("status"), lit("paid")]));
    expect(where).toContain(
      "(t0.[status] = (CAST((@p1 COLLATE Latin1_General_100_BIN2) AS nvarchar(255)) COLLATE SQL_Latin1_General_CP1_CI_AS) AND ",
    );
    expect(where).toContain(
      "(t0.[status] COLLATE Latin1_General_100_BIN2) = (@p1 COLLATE Latin1_General_100_BIN2)",
    );
  });

  it("match text with every character its own", () => {
    const { where, params } = whereOf("orders", call("contains", [col("status"), lit("5%_[x]!")]));
    expect(where).toContain("LIKE (@p3 COLLATE Latin1_General_100_BIN2) ESCAPE '!'");
    expect(params.at(-1)).toBe("%5!%!_![x]!!%");
  });

  it("limit at the head of a select, and skip rows at its end", () => {
    const stage: Stage = { fields: [col("id")] };
    expect(compiled("orders", [stage], { maxRows: 10 }).text).toMatch(/^SELECT TOP \(10\) /);
    const skipped = compiled("orders", [stage], { maxRows: 10, offset: 20 }).text;
    expect(skipped).not.toContain("TOP");
    expect(skipped).toMatch(/ORDER BY .*\nOFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY$/);
  });

  it("write true and false as a condition where one is asked, and as a value elsewhere", () => {
    const active = col("active", { via: ["user_id"] });
    const { text } = compiled("orders", [{ filters: [active], fields: [col("id"), active] }]);
    expect(text).toContain("WHERE (t1.[active] = 1)");
    const { text: value } = compiled("orders", [
      { custom: [{ name: "big", expr: call(">", [col("total"), lit(10)]) }] },
    ]);
    expect(value).toMatch(/CAST\(CASE WHEN .* THEN 1 ELSE 0 END AS bit\)/);
  });

  it("group by a name given to a value, never by a constant or a place", () => {
    const { text } = compiled("orders", [
      {
        breakouts: [
          { name: "status", expr: col("status") },
          { name: "same", expr: lit("same") },
        ],
        aggregations: [{ name: "n", expr: call("count", []) }],
      },
    ]);
    expect(text).toMatch(/CROSS APPLY \(SELECT .* AS v0, .* AS v1\) AS g1\nGROUP BY g1\.v0, g1\.v1/);
    expect(text).toContain("COUNT_BIG(*)");
  });

  it("send a zone's changes once, however many times a statement reads them", () => {
    const { params, kinds } = compiled("orders", [
      {
        breakouts: [
          { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
          { name: "hour", expr: call("time-part", [col("created_at")], { part: "hour-of-day" }) },
        ],
      },
    ]);
    const tables = params.filter((_, index) => kinds[index] === "zone").map(String);
    expect(tables.length).toBeGreaterThan(0);
    expect(new Set(tables).size).toBe(tables.length);
    // A VARBINARY holds 8,000 bytes before it is a large object, and a table is their digits.
    for (const table of tables) expect(table).toMatch(/^(?:[0-9a-f]{2}){1,8000}$/);
  });

  it("quote a name by doubling what would close it", () => {
    expect(sqlserver.quoteIdentifier("a]; DROP TABLE t; --")).toBe("[a]]; DROP TABLE t; --]");
    expect(() => sqlserver.quoteIdentifier("a\u0000b")).toThrow(/cannot be written/);
  });

  it("answer for an error by its number, and never by what it says", () => {
    for (const [number, code] of [
      [229, "forbidden"],
      [230, "forbidden"],
      [8115, "query-failed"],
      [1033, "invalid-query"],
      [8156, "invalid-query"],
      [1222, "query-timeout"],
      [18456, "datasource-unavailable"],
      [40613, "datasource-unavailable"],
      [50000, "query-failed"],
    ] as const) {
      const error = Object.assign(new Error("Login failed for user 'x'."), { number });
      expect({ number, code: sqlserver.mapError(error).code }).toEqual({ number, code });
    }
  });
});

forEachEngine(
  ({ engines, it }) => {
    const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "");
    const readingOf = (at: number, zone: string) => {
      const { year, month, day, hour, minute, second, millisecond } = zonedParts(at, zone);
      const reading = new Date(0);
      reading.setUTCFullYear(year, month - 1, day);
      return reading.setUTCHours(hour, minute, second, millisecond);
    };
    const read = (value: unknown) => Date.parse(`${String(value).replace(" ", "T")}Z`);

    // A half-hour change, a day skipped, changes that go back before a year's end, an offset
    // changed for good, and one of two hours.
    for (const zone of [
      NY,
      "Europe/London",
      "Australia/Lord_Howe",
      "Pacific/Apia",
      "Africa/Casablanca",
      "Asia/Pyongyang",
      "Antarctica/Troll",
    ]) {
      it(`reads ${zone}'s clock as core does, both ways, around its changes and between them`, async () => {
        const moments: number[] = [];
        const end = Date.parse("2099-12-30T00:00:00Z");
        for (const { at } of clockChanges(zone)) {
          for (const from of [-3_600_000, -1, 0, 1, 1_800_000, 3_599_999, 3_600_000]) {
            if (at + from < end) moments.push(at + from);
          }
        }
        for (let year = 2; year < 2100; year += 7) {
          moments.push(new Date(0).setUTCFullYear(year, 5, 15) + 43_200_000);
        }
        for (const engine of engines) {
          const table = `${SQLSERVER.schema}.clock`;
          await engine.create(
            "clock",
            [
              ["id", "int"],
              ["instant", "datetime2(3)"],
              ["reading", "datetime2(3)"],
            ],
            moments.map((at, id) => [id, iso(at), iso(readingOf(at, zone))]),
          );
          const { toLocal, fromLocal } = sqlserver.time;
          const statement = render(
            sql`SELECT id, ${toLocal(raw("instant"), zone)}, ${fromLocal(raw("reading"), zone)} FROM ${raw(table)}`,
            sqlserver,
          );
          const rows = await engine.raw(statement.text, statement.params, statement.kinds);
          expect(rows).toHaveLength(moments.length);
          const wrong = rows.flatMap(([id, reading, instant]) => {
            const at = moments[Number(id)] as number;
            const wanted = readingOf(at, zone);
            const first = clockStart(zonedParts(wanted, "UTC"), zone);
            return read(reading) === wanted && read(instant) === first
              ? []
              : [{ at: iso(at), reading, instant, wanted: iso(wanted), first: iso(first) }];
          });
          expect(wrong.slice(0, 5)).toEqual([]);
          await engine.raw(`DROP TABLE ${table}`, []);
        }
      }, 60_000);
    }

    it("reads no zone but UTC from 2100 on", async () => {
      const statement = render(
        sql`SELECT ${sqlserver.time.toLocal(raw("CAST('2100-01-01' AS datetime2(3))"), NY)}, ${sqlserver.time.toLocal(raw("CAST('2100-01-01' AS datetime2(3))"), "UTC")}`,
        sqlserver,
      );
      for (const engine of engines) {
        const [row] = await engine.raw(statement.text, statement.params, statement.kinds);
        expect(row?.[0]).toBeNull();
        expect(read(row?.[1])).toBe(Date.UTC(2100, 0, 1));
      }
    });
  },
  { of: [SQLSERVER] },
);
