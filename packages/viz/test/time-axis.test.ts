import type { TimeUnit } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { readDrawing } from "./drawn.ts";
import { draw, render } from "./helpers.ts";

/**
 * A time axis names a lone bucket so it reads by itself, as the bucket's
 * column writes it in a tooltip or a table (`timeAxisFormat`): a month with
 * its year, a day as its date, a year as the year. Along several buckets of
 * a calendar unit it says the year (and an hour's day) once, at its first
 * label, and not on every tick; a quarter, which no calendar label names,
 * is written whole.
 */

const cases: { unit: TimeUnit; at: number; reads: string; not: string[] }[] = [
  { unit: "month", at: Date.UTC(2026, 0, 1), reads: "Jan 2026", not: ["2026", "Jan"] },
  { unit: "month", at: Date.UTC(2026, 2, 1), reads: "Mar 2026", not: ["2026", "Mar"] },
  { unit: "day", at: Date.UTC(2026, 2, 5), reads: "Mar 5, 2026", not: ["Mar 5", "5"] },
  { unit: "year", at: Date.UTC(2026, 0, 1), reads: "2026", not: [] },
];

describe("a time axis of one bucket", () => {
  for (const type of ["bar", "row"]) {
    for (const { unit, at, reads, not } of cases) {
      it(`${type}: one row by ${unit} at ${new Date(at).toISOString().slice(0, 10)} reads "${reads}"`, async () => {
        const result = fixtures.makeResult(
          [
            { name: "at", displayName: "At", baseType: "datetime", unit },
            {
              name: "count",
              displayName: "Count",
              baseType: "integer",
              kind: "aggregation",
              additive: true,
            },
          ],
          [[at, 4]],
        );
        const drawn = await draw(type, result);
        const labels = readDrawing(render(drawn.drawing, result)).labels.map((label) => label.text);
        expect(labels).toContain(reads);
        for (const bare of not) expect(labels).not.toContain(bare);
      });
    }
  }
});

/** Labels of a chart (bars unless given) of one count at each of `at`, by `unit`. */
async function labelsOf(unit: TimeUnit, at: readonly number[], type = "bar"): Promise<string[]> {
  const result = fixtures.makeResult(
    [
      { name: "at", displayName: "At", baseType: "datetime", unit },
      {
        name: "count",
        displayName: "Count",
        baseType: "integer",
        kind: "aggregation",
        additive: true,
      },
    ],
    at.map((value, index) => [value, index + 1]),
  );
  const drawn = await draw(type, result);
  return readDrawing(render(drawn.drawing, result)).labels.map((label) => label.text);
}

describe("a time axis of several buckets", () => {
  it("says the year of a few months inside one year once", async () => {
    const labels = await labelsOf(
      "month",
      [1, 2, 3, 4].map((month) => Date.UTC(2024, month, 1)),
    );
    expect(labels).toContain("Feb 2024");
    expect(labels).toContain("Mar");
    expect(labels.filter((label) => label.includes("2024"))).toEqual(["Feb 2024"]);
  });

  it("ticks a line of a few months at its months, not at weeks between them", async () => {
    const labels = await labelsOf(
      "month",
      [1, 2, 3, 4].map((month) => Date.UTC(2025, month, 1)),
      "line",
    );
    expect(labels.filter((label) => /^(Feb 2025|Mar|Apr|May)$/.test(label))).toEqual([
      "Feb 2025",
      "Mar",
      "Apr",
      "May",
    ]);
    expect(labels.filter((label) => /^[A-Z][a-z]{2} \d{1,2}$/.test(label))).toEqual([]);
  });

  it("says the day of hours inside one day once", async () => {
    const labels = await labelsOf(
      "hour",
      [9, 10, 11, 12, 13].map((hour) => Date.UTC(2024, 2, 10, hour)),
    );
    expect(labels.filter((label) => label.includes("Mar 10"))).toEqual(["Mar 10, 2024, 09:00"]);
    expect(labels).toContain("10:00");
  });

  it("ticks a line of years at its years, each written as its column writes it", async () => {
    const labels = await labelsOf(
      "year",
      [2021, 2022, 2023, 2024].map((year) => Date.UTC(year, 0, 1)),
      "line",
    );
    expect(labels.filter((label) => /^20\d\d$/.test(label))).toEqual([
      "2021",
      "2022",
      "2023",
      "2024",
    ]);
    expect(
      labels.filter((label) => /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/.test(label)),
    ).toEqual([]);
  });

  it("writes each quarter whole, as its column does", async () => {
    const labels = await labelsOf(
      "quarter",
      [0, 3, 6, 9].map((month) => Date.UTC(2024, month, 1)),
    );
    expect(labels).toContain("Q1 2024");
    expect(labels).toContain("Q3 2024");
  });
});
