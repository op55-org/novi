import { call, col, lit, type TimeUnit } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  builtinFunctions,
  columnLabel,
  columnType,
  commonType,
  compatible,
  expandCall,
  exprText,
  foreignKeyLabel,
  formatNumber,
  formatTimeText,
  hasErrors,
  humanize,
  literalProblem,
  literalType,
  ordered,
  outputColumns,
  partAt,
  pathWithin,
  rangeWords,
  rawRole,
  relativeText,
  resolve,
  resolveTableExpression,
  timeRangeText,
} from "../src/index.ts";
import { metadata, orders, ordersQuery } from "./fixtures.ts";

describe("types", () => {
  it("reads a column's type with how it stores times", () => {
    expect(columnType({ baseType: "string", temporalStorage: "iso-text" })).toBe("datetime");
    expect(columnType({ baseType: "integer", temporalStorage: "epoch-ms" })).toBe("datetime");
    expect(columnType({ baseType: "string", temporalStorage: "date" })).toBe("date");
    expect(columnType({ baseType: "decimal", temporalStorage: null })).toBe("decimal");
  });

  it("types constants and checks dates", () => {
    expect(literalType(lit(1))).toBe("integer");
    expect(literalType(lit(1.5))).toBe("float");
    expect(literalType(lit(null))).toBe("unknown");
    expect(literalType(lit("2026-01-01", "date"))).toBe("date");
    expect(literalProblem(lit("2026-02-29", "date"))).toBe(
      '"2026-02-29" is not a date (YYYY-MM-DD).',
    );
    expect(literalProblem(lit("2028-02-29", "date"))).toBeUndefined();
    expect(literalProblem(lit("2026-01-01T25:00", "datetime"))).toBe(
      '"2026-01-01T25:00" is not a date and time.',
    );
    expect(literalProblem(lit("2026-01-01T10:00:00+02:00", "datetime"))).toBeUndefined();
    expect(literalProblem(lit(3, "date"))).toBe("A date or time must be written as text.");
  });

  it("knows which types fit together", () => {
    expect(commonType("integer", "decimal")).toBe("decimal");
    expect(commonType("integer", "float")).toBe("float");
    expect(commonType("date", "datetime")).toBe("datetime");
    expect(commonType("string", "integer")).toBeUndefined();
    expect(commonType("unknown", "boolean")).toBe("boolean");
    expect(compatible("unknown", "json")).toBe(true);
    expect(compatible("string", "date")).toBe(false);
    expect(ordered("boolean")).toBe(false);
    expect(ordered("date")).toBe(true);
  });
});

describe("words", () => {
  it("makes display names", () => {
    expect(humanize("created_at")).toBe("Created at");
    expect(humanize("userId")).toBe("User id");
    expect(foreignKeyLabel("Product ID")).toBe("Product");
    expect(foreignKeyLabel("ID")).toBe("ID");
    expect(columnLabel({ displayName: "Category", prefix: "Product" })).toBe("Product → Category");
    expect(formatNumber(1234567.5)).toBe("1,234,567.5");
    expect(formatTimeText("2026-03-05")).toBe("March 5, 2026");
    expect(formatTimeText("2026-03-05T14:30:00Z")).toBe("March 5, 2026 at 14:30");
    expect(formatTimeText("2026-04-01", "quarter")).toBe("Q2 2026");
    expect(formatTimeText("2026-03-02", "week")).toBe("the week of March 2, 2026");
    expect(formatTimeText("soon")).toBe("soon");
  });

  it("writes an instant as the zone's clock reads it, and a day or a reading as it is", () => {
    const newYork = (text: string, unit?: TimeUnit) =>
      formatTimeText(text, unit, "America/New_York");
    expect(newYork("2026-03-05T14:30:00Z")).toBe("March 5, 2026 at 09:30");
    // An offset names an instant too, on whichever day the zone has then.
    expect(newYork("2026-03-05T01:30:05.250+01:00")).toBe("March 4, 2026 at 19:30:05.250");
    expect(newYork("2026-03-05T14:30")).toBe("March 5, 2026 at 14:30");
    expect(newYork("2026-03-05")).toBe("March 5, 2026");
    // São Paulo's clock went from 23:59 to 01:00 as November 4, 2018 began: it is a day all the same.
    expect(formatTimeText("2018-11-04", undefined, "America/Sao_Paulo")).toBe("November 4, 2018");
    // A bucket starts where its period does on the zone's clock, east of UTC the day before in UTC.
    expect(formatTimeText("2026-02-28T23:00:00.000Z", "month", "Europe/Zagreb")).toBe("March 2026");
    expect(newYork("2026-04-01T04:00:00.000Z", "quarter")).toBe("Q2 2026");
    expect(newYork("2026-03-02T05:00:00.000Z", "week")).toBe("the week of March 2, 2026");
    expect(newYork("2026-03-05T14:00:00.000Z", "hour")).toBe("March 5, 2026 at 09:00");
  });

  it("writes an instant with its offset where the clock shows its reading twice", () => {
    const newYork = (text: string, unit?: TimeUnit) =>
      formatTimeText(text, unit, "America/New_York");
    // New York's clock goes from 01:59 back to 01:00 at 06:00 UTC.
    expect(newYork("2026-11-01T05:30:00Z")).toBe("November 1, 2026 at 01:30 (UTC−4)");
    expect(newYork("2026-11-01T06:30:00Z")).toBe("November 1, 2026 at 01:30 (UTC−5)");
    expect(newYork("2026-11-01T06:59:59.999Z")).toBe("November 1, 2026 at 01:59:59.999 (UTC−5)");
    // The readings on either side come once.
    expect(newYork("2026-11-01T04:59:59Z")).toBe("November 1, 2026 at 00:59:59");
    expect(newYork("2026-11-01T07:00:00Z")).toBe("November 1, 2026 at 02:00");
    // A reading without an offset is the first of the two.
    expect(newYork("2026-11-01T01:30")).toBe("November 1, 2026 at 01:30 (UTC−4)");
    // The hour is one bucket holding both; a minute is one of them.
    expect(newYork("2026-11-01T05:00:00Z", "hour")).toBe("November 1, 2026 at 01:00");
    expect(newYork("2026-11-01T06:30:00Z", "minute")).toBe("November 1, 2026 at 01:30 (UTC−5)");
    const at = (text: string, zone: string) => formatTimeText(text, undefined, zone);
    expect(at("2026-10-25T01:30:00Z", "Europe/London")).toBe("October 25, 2026 at 01:30 (UTC+0)");
    // Lord Howe's clock goes back half an hour.
    expect(at("2026-04-04T14:45:00Z", "Australia/Lord_Howe")).toBe(
      "April 5, 2026 at 01:45 (UTC+11)",
    );
    expect(at("2026-04-04T15:15:00Z", "Australia/Lord_Howe")).toBe(
      "April 5, 2026 at 01:45 (UTC+10:30)",
    );
  });

  it("writes both ends of a range with their offsets where either's reading comes twice", () => {
    const range = (from: string | undefined, to: string | undefined) =>
      timeRangeText(from, to, "America/New_York");
    expect(range("2026-11-01T05:30Z", "2026-11-01T06:30Z")).toBe(
      "is from November 1, 2026 at 01:30 (UTC−4) up to November 1, 2026 at 01:30 (UTC−5)",
    );
    expect(range("2026-11-01T05:55Z", "2026-11-01T06:05Z")).toBe(
      "is from November 1, 2026 at 01:55 (UTC−4) up to November 1, 2026 at 01:05 (UTC−5)",
    );
    // Two hours apart, which 00:30 and 01:30 alone do not say.
    expect(range("2026-11-01T04:30Z", "2026-11-01T06:30Z")).toBe(
      "is from November 1, 2026 at 00:30 (UTC−4) up to November 1, 2026 at 01:30 (UTC−5)",
    );
    expect(range("2026-11-01T06:30Z", undefined)).toBe(
      "is on or after November 1, 2026 at 01:30 (UTC−5)",
    );
    expect(range(undefined, "2026-11-01T05:30Z")).toBe(
      "is before November 1, 2026 at 01:30 (UTC−4)",
    );
    // Neither end is in the hour, or the range is the day that holds it.
    expect(range("2026-11-01T04:30Z", "2026-11-01T07:30Z")).toBe(
      "is from November 1, 2026 at 00:30 up to November 1, 2026 at 02:30",
    );
    expect(range("2026-11-01T04:00Z", "2026-11-02T05:00Z")).toBe("is on November 1, 2026");
    // A dashboard filter's words for the same range.
    expect(rangeWords("2026-11-01T05:55Z", "2026-11-01T06:05Z", "America/New_York")).toMatch(
      /^Nov 1, 2026, 1:55\sAM \(UTC−4\) – Nov 1, 2026, 1:05\sAM \(UTC−5\)$/,
    );
  });

  it("decides a filter's offsets for its two ends together, before either is a day", () => {
    const words = (from: string, to: string, zone: string) =>
      rangeWords(from, to, zone).replace(/\s(?=[AP]M)/g, " ");
    const newYork = "America/New_York";
    // An hour and five minutes apart, which 1:55 and 2:00 alone do not say.
    expect(words("2026-11-01T05:55Z", "2026-11-01T07:00Z", newYork)).toBe(
      "Nov 1, 2026, 1:55 AM (UTC−4) – Nov 1, 2026, 2:00 AM (UTC−5)",
    );
    // An end at midnight keeps its time where the other needs its offset, at either end.
    expect(words("2026-11-01T04:00Z", "2026-11-01T06:05Z", newYork)).toBe(
      "Nov 1, 2026, 12:00 AM (UTC−4) – Nov 1, 2026, 1:05 AM (UTC−5)",
    );
    expect(words("2026-11-01T05:30Z", "2026-11-02T05:00Z", newYork)).toBe(
      "Nov 1, 2026, 1:30 AM (UTC−4) – Nov 2, 2026, 12:00 AM (UTC−5)",
    );
    // Havana's clock goes from 00:59 back to 00:00: its day has two midnights, an hour apart.
    expect(words("2026-11-01T04:00Z", "2026-11-01T05:00Z", "America/Havana")).toBe(
      "Nov 1, 2026, 12:00 AM (UTC−4) – Nov 1, 2026, 12:00 AM (UTC−5)",
    );
    expect(timeRangeText("2026-11-01T04:00Z", "2026-11-01T05:00Z", "America/Havana")).toBe(
      "is from November 1, 2026 at 00:00 (UTC−4) up to November 1, 2026 at 00:00 (UTC−5)",
    );
    // Whole days are said as days, the day with two midnights too; a day a person chose stays one.
    expect(words("2026-11-01T04:00Z", "2026-11-02T05:00Z", "America/Havana")).toBe(
      "Nov 1, 2026 – Nov 1, 2026",
    );
    expect(words("2026-10-31", "2026-11-01T05:30Z", newYork)).toBe(
      "Oct 31, 2026 – Nov 1, 2026, 1:30 AM (UTC−4)",
    );
    // Neither reading comes twice: a midnight is its day.
    expect(words("2026-11-01T04:00Z", "2026-11-01T08:00Z", newYork)).toBe(
      "Nov 1, 2026 – Nov 1, 2026, 3:00 AM",
    );
  });

  it("says what a relative period covers, for every unit, in words that cannot be misread", () => {
    const words = (
      direction: "last" | "next" | "current",
      amount: number,
      unit: TimeUnit,
      includeCurrent: boolean,
    ) => relativeText({ direction, amount, unit, includeCurrent });
    const units: [TimeUnit, string, string, string][] = [
      ["minute", "minute", "minutes", "this minute"],
      ["hour", "hour", "hours", "this hour"],
      ["day", "day", "days", "today"],
      ["week", "week", "weeks", "this week"],
      ["month", "month", "months", "this month"],
      ["quarter", "quarter", "quarters", "this quarter"],
      ["year", "year", "years", "this year"],
    ];
    for (const [unit, one, many, current] of units) {
      expect(words("current", 1, unit, false)).toBe(current);
      expect(words("last", 1, unit, false)).toBe(`the previous ${one}`);
      expect(words("last", 7, unit, false)).toBe(`the previous 7 ${many}`);
      expect(words("last", 1, unit, true)).toBe(`the previous ${one} and ${current}`);
      expect(words("last", 7, unit, true)).toBe(`the previous 7 ${many} and ${current}`);
      expect(words("next", 1, unit, false)).toBe(`the next ${one}`);
      expect(words("next", 7, unit, false)).toBe(`the next 7 ${many}`);
      expect(words("next", 2, unit, true)).toBe(`${current} and the next 2 ${many}`);
    }
  });

  it("writes expressions with their functions' words", () => {
    const resolved = resolve(
      ordersQuery({
        custom: [
          { name: "a", expr: call("*", [call("+", [col("total"), lit(1)]), lit(2)]) },
          { name: "b", expr: call("concat", [col("status"), lit("!")]) },
          { name: "c", expr: call("time-part", [col("created_at")], { part: "day-of-week" }) },
          {
            name: "d",
            expr: call("case", [call(">", [col("total"), lit(1)]), lit("big"), lit("small")]),
          },
        ],
      }),
      metadata,
    );
    expect(resolved.stages[0]!.custom.map((named) => exprText(named.expr))).toEqual([
      "(Total + 1) × 2",
      'Status + "!"',
      "Created at: Day of week",
      '"big" if Total > 1, else "small"',
    ]);
  });

  it("decides roles from types and keys", () => {
    expect(rawRole("integer", null, { primaryKey: true, foreignKey: null })).toBe("dimension");
    expect(rawRole("float", "latitude")).toBe("dimension");
    expect(rawRole("decimal", "currency")).toBe("measure");
    expect(rawRole("boolean", null)).toBe("dimension");
  });
});

describe("the resolved form", () => {
  it("gives output columns, parts by reference, and expansions", () => {
    const query = ordersQuery({
      aggregations: [{ name: "c", expr: call("count-if", [call(">", [col("total"), lit(1)])]) }],
    });
    const resolved = resolve(query, metadata);
    expect(outputColumns(resolved).map((column) => column.name)).toEqual(["c"]);
    expect(partAt(query, { stage: 0, clause: "aggregations", index: 0 })).toEqual(
      query.stages[0]!.aggregations![0],
    );
    const aggregation = resolved.stages[0]!.aggregations[0]!.expr;
    const expansion =
      aggregation.kind === "call" ? expandCall(aggregation, builtinFunctions()) : undefined;
    expect(expansion && exprText(expansion)).toBe("Count of 1 if Total > 1");
  });

  it("resolves a row policy against a table's columns, hidden ones included", () => {
    const policy = resolveTableExpression(call("=", [col("secret"), lit("x")]), orders);
    expect(policy.diagnostics).toEqual([]);
    expect(
      resolveTableExpression(call("=", [col("nope"), lit("x")]), orders).diagnostics.map(
        (d) => d.code,
      ),
    ).toEqual(["unknown-column"]);
  });

  it("tells paths and errors apart", () => {
    expect(pathWithin("stages[0].filters[1].args[0]", "stages[0].filters[1]")).toBe(true);
    expect(pathWithin("stages[0].filters[10]", "stages[0].filters[1]")).toBe(false);
    expect(
      hasErrors([{ path: "", code: "unknown-column", message: "", severity: "warning" }]),
    ).toBe(false);
  });
});
