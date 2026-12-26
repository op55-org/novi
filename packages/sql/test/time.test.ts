import type { Expr } from "@novi/core";
import { call, col, LARGE_TABLE_PERIOD_LIMITS, lit } from "@novi/core";
import { resolveRelativeTimes } from "@novi/query";
import { describe, expect } from "vitest";
import { forEachEngine } from "./engines.ts";
import { type EngineId, tableQuery } from "./fixtures.ts";
import { everywhere, utc } from "./harness.ts";

/**
 * Times on every engine: buckets on the report zone's calendar around
 * daylight-saving changes, each way of storing times, week starts, and
 * filters that compare stored columns with ranges of instants.
 */

const NY = "America/New_York";

forEachEngine(({ engines, it }) => {
  const bucket = (column: string, unit: string) => call("time-bucket", [col(column)], { unit });
  const countBy = (engine: EngineId, table: string, expr: Expr, filters: Expr[] = []) =>
    tableQuery(engine, table, {
      filters,
      breakouts: [{ name: "b", expr }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });

  describe("buckets in the report zone", () => {
    it("puts instants in New York's days around the spring change", async () => {
      const rows = await everywhere(
        engines,
        (engine) =>
          countBy(engine, "orders", bucket("created_at", "day"), [
            call("time-range", [
              col("created_at"),
              lit("2026-03-08T00:00:00Z", "datetime"),
              lit("2026-03-10T00:00:00Z", "datetime"),
            ]),
          ]),
        { reportTimeZone: NY },
      );
      // 01:30 EST and 03:30 EDT are the same day; 00:00 EDT on the 9th is the next.
      expect(rows).toEqual([
        [utc("2026-03-08T05:00:00Z"), 2],
        [utc("2026-03-09T04:00:00Z"), 1],
      ]);
    });

    it("puts instants in New York's hours around both changes", async () => {
      const rows = await everywhere(
        engines,
        (engine) =>
          countBy(engine, "orders", bucket("created_at", "hour"), [
            call("not-null", [col("created_at")]),
          ]),
        { reportTimeZone: NY },
      );
      expect(rows).toEqual([
        [utc("2026-01-15T10:00:00Z"), 1],
        [utc("2026-02-01T03:00:00Z"), 1],
        [utc("2026-03-08T06:00:00Z"), 1],
        [utc("2026-03-08T07:00:00Z"), 1],
        [utc("2026-03-09T04:00:00Z"), 1],
        // 01:30 EDT and 01:30 EST read 01:00 on the wall clock: one bucket, at the first 01:00.
        [utc("2026-11-01T05:00:00Z"), 2],
      ]);
    });

    it("truncates to months, quarters, and years on the zone's calendar", async () => {
      for (const [unit, expected] of [
        [
          "month",
          [
            [utc("2026-01-01T05:00:00Z"), 2],
            [utc("2026-03-01T05:00:00Z"), 3],
            [utc("2026-11-01T04:00:00Z"), 2],
          ],
        ],
        [
          "quarter",
          [
            [utc("2026-01-01T05:00:00Z"), 5],
            [utc("2026-10-01T04:00:00Z"), 2],
          ],
        ],
        ["year", [[utc("2026-01-01T05:00:00Z"), 7]]],
      ] as const) {
        const rows = await everywhere(
          engines,
          (engine) =>
            countBy(engine, "orders", bucket("created_at", unit), [
              call("not-null", [col("created_at")]),
            ]),
          { reportTimeZone: NY },
        );
        expect(rows).toEqual(expected);
      }
    });

    it("starts weeks on the configured day", async () => {
      const at = (weekStart: 0 | 1) =>
        everywhere(
          engines,
          (engine) =>
            countBy(engine, "events", bucket("day", "week"), [call("not-null", [col("day")])]),
          { weekStart },
        );
      // 2026-03-08 is a Sunday.
      expect(await at(1)).toEqual([
        [utc("2025-12-29T00:00:00Z"), 1],
        [utc("2026-03-02T00:00:00Z"), 1],
        [utc("2026-03-09T00:00:00Z"), 1],
        [utc("2026-10-26T00:00:00Z"), 1],
      ]);
      expect(await at(0)).toEqual([
        [utc("2025-12-28T00:00:00Z"), 1],
        [utc("2026-03-08T00:00:00Z"), 2],
        [utc("2026-11-01T00:00:00Z"), 1],
      ]);
    });
  });

  describe("ways of storing times", () => {
    const hour = (column: string) => (engine: EngineId) =>
      tableQuery(engine, "events", {
        custom: [{ name: "h", expr: bucket(column, "hour") }],
        filters: [call("<", [col("id"), lit(4)])],
        fields: [col("id"), { type: "custom", name: "h" }],
        orderBy: [{ by: col("id"), direction: "asc" }],
      });

    it("reads local and ISO-text columns on the source zone's clock", async () => {
      for (const column of ["at_local", "at_text"]) {
        const rows = await everywhere(engines, hour(column), {
          reportTimeZone: "UTC",
          sourceTimeZone: NY,
        });
        expect(rows).toEqual([
          [1, utc("2026-03-08T06:00:00Z")],
          [2, utc("2026-03-08T07:00:00Z")],
          [3, utc("2026-11-01T05:00:00Z")],
        ]);
      }
    });

    it("reads epoch numbers as instants", async () => {
      for (const column of ["at_seconds", "at_ms"]) {
        const rows = await everywhere(engines, hour(column), { reportTimeZone: NY });
        expect(rows).toEqual([
          [1, utc("2026-03-08T06:00:00Z")],
          [2, utc("2026-03-08T07:00:00Z")],
          [3, utc("2026-11-01T05:00:00Z")],
        ]);
      }
    });

    it("returns raw time columns as instants, wall-clock times, and days", async () => {
      const rows = await everywhere(
        engines,
        (engine) =>
          tableQuery(engine, "events", {
            filters: [call("=", [col("id"), lit(3)])],
            fields: [col("at_local"), col("at_text"), col("at_seconds"), col("at_ms"), col("day")],
          }),
        { reportTimeZone: NY, sourceTimeZone: NY },
      );
      expect(rows).toEqual([
        [
          utc("2026-11-01T05:30:00Z"),
          utc("2026-11-01T05:30:00.250Z"),
          utc("2026-11-01T05:30:00Z"),
          utc("2026-11-01T05:30:00.250Z"),
          utc("2026-11-01T04:00:00Z"),
        ],
      ]);
    });

    it("compares each kind of stored column with a range without converting the column", async () => {
      const window = (column: string) => (engine: EngineId) =>
        tableQuery(engine, "events", {
          filters: [
            call("time-range", [
              col(column),
              lit("2026-03-08T06:00:00Z", "datetime"),
              lit("2026-03-08T07:30:00Z", "datetime"),
            ]),
          ],
          fields: [col("id")],
          orderBy: [{ by: col("id"), direction: "asc" }],
        });
      for (const column of ["at_local", "at_text", "at_seconds", "at_ms"]) {
        expect({
          column,
          rows: await everywhere(engines, window(column), {
            reportTimeZone: NY,
            sourceTimeZone: NY,
          }),
        }).toEqual({
          column,
          rows: [[1]],
        });
      }
    });

    it("reads each end of a range by itself, a day whole and an instant to the instant", async () => {
      // Rows 1 and 2 are on March 8th in New York, at 06:30 and 07:30 UTC.
      const second = "2026-03-08T07:30:00Z";
      const eighth = lit("2026-03-08", "date");
      const ninth = lit("2026-03-09", "date");
      const cases: [string, Expr[], number[][]][] = [
        ["between", [eighth, lit(second, "datetime")], [[1], [2]]],
        ["between", [eighth, lit("2026-03-08T07:29:59Z", "datetime")], [[1]]],
        ["between", [lit(second, "datetime"), eighth], [[2]]],
        ["time-range", [eighth, lit(second, "datetime")], [[1]]],
        ["time-range", [lit(second, "datetime"), ninth], [[2]]],
      ];
      for (const column of ["at_local", "at_text", "at_seconds", "at_ms"]) {
        for (const [fn, ends, rows] of cases) {
          const filter = call(fn, [col(column), ...ends]);
          expect(
            await everywhere(
              engines,
              (engine) =>
                tableQuery(engine, "events", {
                  filters: [filter],
                  fields: [col("id")],
                  orderBy: [{ by: col("id"), direction: "asc" }],
                }),
              { reportTimeZone: NY, sourceTimeZone: NY },
            ),
            JSON.stringify(filter),
          ).toEqual(rows);
        }
      }
    });

    it("compares a date column with an instant's day in the report zone (R4)", async () => {
      const ids = (filter: Expr) =>
        everywhere(
          engines,
          (engine) =>
            tableQuery(engine, "events", {
              filters: [filter],
              fields: [col("id")],
              orderBy: [{ by: col("id"), direction: "asc" }],
            }),
          { reportTimeZone: NY },
        );
      // 05:00 UTC is midnight of March 8th in New York; 06:00 UTC is 01:00 that day.
      // Days: 1 is March 8th, 2 March 9th, 3 November 1st, 4 December 31st 2025, 5 missing.
      const at = (iso: string) => lit(iso, "datetime");
      expect(await ids(call(">=", [col("day"), at("2026-03-08T05:00:00Z")]))).toEqual([
        [1],
        [2],
        [3],
      ]);
      expect(await ids(call(">=", [col("day"), at("2026-03-08T05:00:01Z")]))).toEqual([
        [1],
        [2],
        [3],
      ]);
      expect(await ids(call(">", [col("day"), at("2026-03-08T05:00:00Z")]))).toEqual([[2], [3]]);
      expect(await ids(call(">", [col("day"), at("2026-03-08T06:00:00Z")]))).toEqual([[2], [3]]);
      expect(await ids(call("<", [col("day"), at("2026-03-08T05:00:00Z")]))).toEqual([[4]]);
      expect(await ids(call("<", [col("day"), at("2026-03-08T06:00:00Z")]))).toEqual([[4]]);
      expect(await ids(call("<=", [col("day"), at("2026-03-08T06:00:00Z")]))).toEqual([[1], [4]]);
      expect(await ids(call("=", [col("day"), at("2026-03-08T05:00:00Z")]))).toEqual([[1]]);
      expect(await ids(call("=", [col("day"), at("2026-03-08T06:00:00Z")]))).toEqual([[1]]);
      // 04:59 UTC is still March 7th in New York.
      expect(await ids(call("=", [col("day"), at("2026-03-08T04:59:59Z")]))).toEqual([]);
      expect(await ids(call("not", [call("=", [col("day"), at("2026-03-08T06:00:00Z")])]))).toEqual(
        [[2], [3], [4], [5]],
      );
      expect(
        await ids(
          call("between", [col("day"), at("2026-03-08T06:00:00Z"), at("2026-03-09T04:00:00Z")]),
        ),
      ).toEqual([[1], [2]]);
      expect(await ids(call("=", [col("day"), lit("2026-03-09", "date")]))).toEqual([[2]]);
    });

    it("compares a date with an instant the same way when the instant is an expression", async () => {
      // A constant is compared as a range of the stored column; the same instant behind
      // an expression that changes nothing is compared as computed. Both read days (R4).
      const ids = (filter: Expr) =>
        everywhere(
          engines,
          (engine) =>
            tableQuery(engine, "events", {
              filters: [filter],
              fields: [col("id")],
              orderBy: [{ by: col("id"), direction: "asc" }],
            }),
          { reportTimeZone: NY },
        );
      const unchanged = (iso: string) =>
        call("time-add", [lit(iso, "datetime"), lit(0)], { unit: "minute" });
      for (const iso of [
        "2026-03-08T04:59:59Z",
        "2026-03-08T05:00:00Z",
        "2026-03-08T06:00:00Z",
        "2026-03-09T04:00:00Z",
        "2026-11-01T05:30:00Z",
      ]) {
        for (const op of ["=", "<", "<=", ">", ">="]) {
          const constant = await ids(call(op, [col("day"), lit(iso, "datetime")]));
          expect(await ids(call(op, [col("day"), unchanged(iso)])), `${op} ${iso}`).toEqual(
            constant,
          );
        }
      }
    });
  });

  describe("parts, differences, and moves", () => {
    const values = (expr: Expr, options = {}) =>
      everywhere(
        engines,
        (engine) =>
          tableQuery(engine, "events", {
            custom: [{ name: "v", expr }],
            filters: [call("<", [col("id"), lit(5)])],
            fields: [{ type: "custom", name: "v" }],
            orderBy: [{ by: col("id"), direction: "asc" }],
          }),
        options,
      );
    const part = (name: string) => call("time-part", [col("day")], { part: name });

    it("numbers days of the week from the week start", async () => {
      // Sunday, Monday, Sunday, Wednesday.
      expect(await values(part("day-of-week"), { weekStart: 1 })).toEqual([[7], [1], [7], [3]]);
      expect(await values(part("day-of-week"), { weekStart: 0 })).toEqual([[1], [2], [1], [4]]);
    });

    it("numbers weeks of the year from the week holding January 1st", async () => {
      // 2026-01-01 is a Thursday: with Monday weeks, March 8th is in week 10, March 9th in 11.
      expect(await values(part("week-of-year"), { weekStart: 1 })).toEqual([
        [10],
        [11],
        [44],
        [53],
      ]);
      expect(await values(part("week-of-year"), { weekStart: 0 })).toEqual([
        [11],
        [11],
        [45],
        [53],
      ]);
    });

    it("extracts the other parts on the report zone's clock", async () => {
      const at = (name: string) => call("time-part", [col("at_seconds")], { part: name });
      expect(await values(at("hour-of-day"), { reportTimeZone: NY })).toEqual([
        [1],
        [3],
        [1],
        [18],
      ]);
      expect(await values(at("day-of-month"))).toEqual([[8], [8], [1], [31]]);
      expect(await values(at("day-of-year"))).toEqual([[67], [67], [305], [365]]);
      expect(await values(at("month-of-year"))).toEqual([[3], [3], [11], [12]]);
      expect(await values(at("quarter-of-year"))).toEqual([[1], [1], [4], [4]]);
      expect(await values(at("year"))).toEqual([[2026], [2026], [2026], [2025]]);
      expect(await values(at("minute-of-hour"))).toEqual([[30], [30], [30], [59]]);
    });

    it("counts whole units between times on the report zone's clock", async () => {
      const diff = (unit: string) =>
        call("time-diff", [col("at_seconds"), lit("2026-03-09T12:00:00Z", "datetime")], { unit });
      expect(await values(diff("day"), { reportTimeZone: NY })).toEqual([[1], [1], [-236], [67]]);
      expect(await values(diff("hour"))).toEqual([[29], [28], [-5681], [1620]]);
      expect(await values(diff("month"))).toEqual([[0], [0], [-7], [2]]);
      expect(await values(diff("week"))).toEqual([[0], [0], [-33], [9]]);
      expect(await values(diff("year"))).toEqual([[0], [0], [0], [0]]);
    });

    it("moves times on the calendar, keeping the wall-clock time across a change", async () => {
      const add = (amount: number, unit: string) =>
        call("time-add", [col("at_seconds"), lit(amount)], { unit });
      // 01:30 EST on March 8th plus a day is 01:30 EDT on March 9th: 23 hours later.
      expect((await values(add(1, "day"), { reportTimeZone: NY }))[0]).toEqual([
        utc("2026-03-09T05:30:00Z"),
      ]);
      expect((await values(add(1, "hour"), { reportTimeZone: NY }))[0]).toEqual([
        utc("2026-03-08T07:30:00Z"),
      ]);
      // January 31st plus a month is the last day of February.
      const rows = await everywhere(engines, (engine) =>
        tableQuery(engine, "events", {
          custom: [
            {
              name: "v",
              expr: call("time-add", [lit("2026-01-31", "date"), lit(1)], { unit: "month" }),
            },
          ],
          filters: [call("=", [col("id"), lit(1)])],
          fields: [{ type: "custom", name: "v" }],
        }),
      );
      expect(rows).toEqual([[utc("2026-02-28T00:00:00Z")]]);
    });
  });

  describe("relative dates", () => {
    it("filter by the range of instants they resolve to", async () => {
      const now = utc("2026-03-10T15:00:00Z");
      const rows = await everywhere(
        engines,
        (engine) =>
          resolveRelativeTimes(
            tableQuery(engine, "orders", {
              filters: [
                call("time-relative", [col("created_at")], {
                  direction: "last",
                  amount: 2,
                  unit: "day",
                  includeCurrent: false,
                }),
              ],
              fields: [col("id")],
              orderBy: [{ by: col("id"), direction: "asc" }],
            }),
            now,
            NY,
            1,
          ),
        { reportTimeZone: NY },
      );
      expect(rows).toEqual([[3], [4], [5]]);
    });

    // The rows of each table that are not after this year, quarter, month, week, or day.
    const reached = { year: [7, 4], quarter: [5, 3], month: [5, 3], week: [5, 3], day: [5, 3] };
    for (const [unit, amount] of Object.entries(LARGE_TABLE_PERIOD_LIMITS)) {
      it(`reach back the ${amount} ${unit}s a large table may open on, for every kind of time`, async () => {
        const [orders, events] = reached[unit as keyof typeof reached];
        for (const [table, column, count] of [
          ["orders", "created_at", orders],
          ["events", "at_local", events],
          ["events", "at_text", events],
          ["events", "at_seconds", events],
          ["events", "at_ms", events],
          ["events", "day", events],
        ] as const) {
          const rows = await everywhere(
            engines,
            (engine) =>
              resolveRelativeTimes(
                tableQuery(engine, table, {
                  filters: [
                    call("time-relative", [col(column)], {
                      direction: "last",
                      amount,
                      unit,
                      includeCurrent: true,
                    }),
                  ],
                  aggregations: [{ name: "count", expr: call("count", []) }],
                }),
                utc("2026-03-10T15:00:00Z"),
                NY,
                1,
              ),
            { reportTimeZone: NY, sourceTimeZone: NY },
          );
          expect([column, rows]).toEqual([column, [[count]]]);
        }
      });
    }
  });
});
