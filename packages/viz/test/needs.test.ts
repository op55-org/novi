import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import { makeResult, periods } from "../src/fixtures.ts";
import { DISTINCT_CAP, resultStats } from "../src/index.ts";
import { registry } from "./helpers.ts";

/**
 * The need a chart gives is the one the result does not meet: a result is
 * never told it needs what it has.
 */

const TEAM = { name: "team", baseType: "string" } as const;
const MONTH = { name: "month", baseType: "datetime", unit: "month" } as const;
const COUNT = {
  name: "count",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
} as const;
const AVERAGE = { ...COUNT, name: "average", baseType: "float", additive: false } as const;
const STATUS = { name: "status", baseType: "string", kind: "raw" } as const;
const TOTAL = { name: "total", baseType: "float", kind: "raw", role: "measure" } as const;
const degrees = (name: "latitude" | "longitude") =>
  ({ name, baseType: "float", semanticType: name }) as const;
const price = (name: string) => ({ ...AVERAGE, name }) as const;

const months = periods({ year: 2026, month: 1 }, 4, "month");
/** One row for each of more values than are counted. */
const many = DISTINCT_CAP + 1;
const days = Array.from({ length: many }, (_, day) => Date.UTC(2023, 0, 1 + day));

const totals = (rows: number) =>
  makeResult(
    [TOTAL],
    Array.from({ length: rows }, (_, row) => [row]),
  );
const oneCount = makeResult([COUNT], [[4]]);
const teams = (rows: number, measure: typeof COUNT | typeof AVERAGE) =>
  makeResult(
    [TEAM, measure],
    Array.from({ length: rows }, (_, row) => [`Team ${row}`, row + 1]),
  );

const cases: { type: string; given: string; result: ResultSet; reason: string }[] = [
  {
    type: "histogram",
    given: "nine rows with a number",
    result: totals(9),
    reason: "Needs at least ten rows to bin.",
  },
  {
    type: "histogram",
    given: "rows with no number",
    result: makeResult([STATUS], [["Paid"], ["Shipped"]]),
    reason: "Needs numbers grouped into bins, or rows with a number to bin.",
  },
  ...["line", "area", "bar"].map((type) => ({
    type,
    given: "a number and no grouping",
    result: oneCount,
    reason: "Needs a grouping, such as a date or a category.",
  })),
  {
    type: "combo",
    given: "two numbers and no grouping",
    result: makeResult([COUNT, AVERAGE], [[4, 2]]),
    reason: "Needs a grouping, such as a date or a category.",
  },
  {
    type: "row",
    given: "a number by month",
    result: makeResult(
      [MONTH, COUNT],
      months.map((month, row) => [month, row]),
    ),
    reason: "Needs a grouping of names, such as a category.",
  },
  {
    type: "waterfall",
    given: "a number and no grouping",
    result: oneCount,
    reason: "Needs a grouping of steps, such as a month or a category.",
  },
  {
    type: "radar",
    given: "a number by month, of four months",
    result: makeResult(
      [MONTH, COUNT],
      months.map((month, row) => [month, row]),
    ),
    reason: "Needs a grouping of names with 3 to 24 values for the spokes.",
  },
  {
    type: "candlestick",
    given: "four prices and no time",
    result: makeResult(["open", "high", "low", "close"].map(price), [[2, 4, 1, 3]]),
    reason: "Needs a time grouping.",
  },
  {
    type: "candlestick",
    given: "neither a time nor four prices",
    result: oneCount,
    reason: "Needs a time grouping and an open, high, low, and close.",
  },
  {
    type: "boxplot",
    given: "rows with a number and no names",
    result: totals(30),
    reason: "Needs rows with a grouping of names.",
  },
  {
    type: "boxplot",
    given: "rows with names and no number",
    result: makeResult([STATUS], [["Paid"], ["Shipped"]]),
    reason: "Needs rows with a number.",
  },
  {
    type: "map",
    given: "a latitude alone",
    result: makeResult([degrees("latitude"), COUNT], [[42.4, 3]]),
    reason: "Needs a longitude.",
  },
  {
    type: "map",
    given: "a longitude alone",
    result: makeResult([degrees("longitude"), COUNT], [[18.5, 3]]),
    reason: "Needs a latitude.",
  },
  // One row for each value, and more values than are counted.
  ...["line", "area", "bar", "row"].map((type) => ({
    type,
    given: "one row for each of too many teams",
    result: teams(many, COUNT),
    reason: "Needs 1,000 values along the axis at most.",
  })),
  {
    type: "trend",
    given: "one row for each of too many days",
    result: makeResult(
      [{ ...MONTH, name: "day", unit: "day" }, COUNT],
      days.map((day, row) => [day, row]),
    ),
    reason: "Needs 1,000 periods at most.",
  },
  {
    type: "waterfall",
    given: "one row for each of too many steps",
    result: teams(many, COUNT),
    reason: "Needs 1,000 steps at most.",
  },
  {
    type: "funnel",
    given: "one row for each of too many steps, of a number that does not add up",
    result: teams(many, AVERAGE),
    reason: "Needs 1,000 steps at most.",
  },
];

describe("a chart that does not fit", () => {
  it.each(cases)("$type says what $given lacks", ({ type, result, reason }) => {
    expect(registry.get(type)?.suitability(result.columns, resultStats(result))).toEqual({
      fits: false,
      reason,
    });
  });

  it("is not said of ten rows with a number, which a histogram bins", () => {
    const result = totals(10);
    expect(
      registry.get("histogram")?.suitability(result.columns, resultStats(result)),
    ).toMatchObject({ fits: true });
  });
});
