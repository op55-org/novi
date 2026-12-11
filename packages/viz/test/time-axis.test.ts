import type { TimeUnit } from "@novi/core";
import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import type { ChartDrawing } from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { draw, render, staticContext } from "./helpers.ts";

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

  it("writes quarters as the calendar does: the year at the first, and at each year's first quarter", async () => {
    const labels = await labelsOf(
      "quarter",
      [0, 3, 6, 9, 12].map((month) => Date.UTC(2024, month, 1)),
    );
    expect(labels.filter((label) => /^Q\d/.test(label))).toEqual([
      "Q1 2024",
      "Q2",
      "Q3",
      "Q4",
      "Q1 2025",
    ]);
  });
});

const DAY = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The calendar days an axis of weeks writes, as days since 1970. A label
 * says its year where the year is new ("Jan 5, 2025", then "Jan 12"), so
 * one without a year is of the year said before it; and a week that
 * starts a month or a year is written as that ("Feb", "Feb 2025", "2026"),
 * which is its first day. Undefined for a label that is none of these, or
 * that comes before any year was said.
 */
function daysOf(labels: readonly string[]): (number | undefined)[] {
  let year: number | undefined;
  return labels.map((label) => {
    if (/^\d{4}$/.test(label)) {
      year = Number(label);
      return Date.UTC(year, 0, 1) / DAY;
    }
    const match = /^([A-Z][a-z]{2})(?: (\d{1,2})(?:, (\d{4}))?| (\d{4}))?$/.exec(label);
    const month = match ? MONTHS.indexOf(match[1] ?? "") : -1;
    if (!match || month < 0) return undefined;
    const said = match[3] ?? match[4];
    if (said !== undefined) year = Number(said);
    return year === undefined ? undefined : Date.UTC(year, month, Number(match[2] ?? 1)) / DAY;
  });
}

/**
 * The x axis' tick labels of a chart of one count a bucket at each of
 * `at`, drawn `width` wide, in `timeZone`.
 */
async function ticksOf(
  unit: TimeUnit,
  at: readonly number[],
  type: string,
  width: number,
  timeZone = "UTC",
): Promise<string[]> {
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
    { timeZone },
  );
  const drawn = await draw(type, result, {}, { ...staticContext(), width });
  const drawing = drawn.drawing as ChartDrawing;
  const read = readDrawing(renderToSVG({ ...drawing.options, width, height: 360 }));
  const plot = read.plots[0];
  return read.labels
    .filter((label) => plot !== undefined && label.y > plot.y1 && label.anchor === "middle")
    .map((label) => label.text);
}

describe("a time axis of weeks or quarters ticks at its buckets' starts", () => {
  // Weeks from a Sunday, a Monday, and a Saturday: two, three, and twelve of them.
  const weeks = [
    { from: "Sunday", first: Date.UTC(2025, 0, 5) },
    { from: "Monday", first: Date.UTC(2025, 0, 6) },
    { from: "Saturday", first: Date.UTC(2025, 0, 4) },
  ];
  for (const { from, first } of weeks) {
    for (const count of [2, 3, 12]) {
      it(`${count} weeks from a ${from}: each tick a week's first day`, async () => {
        const at = Array.from({ length: count }, (_, index) => first + index * 7 * DAY);
        // A week's first day, counted on the calendar from the first bucket's.
        const starts = new Set(
          Array.from({ length: count + 2 }, (_, k) => first / DAY + 7 * (k - 1)),
        );
        for (const type of ["bar", "line", "area", "combo"]) {
          for (const width of [640, 300]) {
            const ticks = await ticksOf("week", at, type, width);
            const days = daysOf(ticks);
            expect([type, width, ticks.length > 0]).toEqual([type, width, true]);
            expect([
              type,
              width,
              days.filter((day) => day === undefined || !starts.has(day)),
            ]).toEqual([type, width, []]);
          }
        }
      });
    }
  }

  it("weeks past a new year: a tick in the new year says it", async () => {
    // Mondays from November 2024 into March 2025, and two years of them: ticks step over January 1.
    for (const count of [16, 104]) {
      const first = Date.UTC(2024, 10, 4);
      const at = Array.from({ length: count }, (_, index) => first + index * 7 * DAY);
      const starts = new Set(at.map((value) => value / DAY));
      for (const type of ["bar", "line"]) {
        for (const width of [640, 300]) {
          const ticks = await ticksOf("week", at, type, width);
          const days = daysOf(ticks);
          // A tick of 2025 written without its year would be read as a day of 2024, which is no bucket's.
          expect([
            type,
            width,
            days.filter((day) => day === undefined || !starts.has(day)),
          ]).toEqual([type, width, []]);
          expect(days.some((day) => day !== undefined && day >= Date.UTC(2025, 0, 1) / DAY)).toBe(
            true,
          );
          // The year is not written on every tick.
          if (ticks.length > 2) {
            expect(ticks.filter((tick) => /\d{4}$/.test(tick)).length).toBeLessThan(ticks.length);
          }
        }
      }
    }
  });

  it("weeks across New York's clock change: each tick a Sunday there", async () => {
    // Sundays at midnight in New York, before and after March 9, 2025's change.
    const at = [
      Date.UTC(2025, 2, 2, 5),
      Date.UTC(2025, 2, 9, 5),
      Date.UTC(2025, 2, 16, 4),
      Date.UTC(2025, 2, 23, 4),
    ];
    const sundays = new Set([1, 2, 3, 4, 5].map((k) => Date.UTC(2025, 2, 2 + 7 * (k - 1)) / DAY));
    for (const type of ["bar", "line"]) {
      const ticks = await ticksOf("week", at, type, 640, "America/New_York");
      expect(ticks.length).toBeGreaterThan(0);
      expect(daysOf(ticks).filter((day) => !sundays.has(day ?? -1))).toEqual([]);
    }
  });

  it("quarters: each tick a quarter of its own, in order", async () => {
    for (const count of [2, 4, 12]) {
      const at = Array.from({ length: count }, (_, index) =>
        Date.UTC(2024 + Math.floor(index / 4), (index % 4) * 3, 1),
      );
      for (const type of ["bar", "line"]) {
        for (const width of [640, 300]) {
          const ticks = await ticksOf("quarter", at, type, width);
          // A quarter's label says its year where the year is new ("Q1 2025",
          // "2025" alone on a long axis); the others are of the year before them.
          let year: number | undefined;
          const order = ticks.map((tick) => {
            const match = /^(?:Q([1-4]))?\s*(\d{4})?$/.exec(tick);
            if (match === null || (match[1] === undefined && match[2] === undefined))
              return Number.NaN;
            if (match[2] !== undefined) year = Number(match[2]);
            return year === undefined ? Number.NaN : year * 4 + Number(match[1] ?? 1);
          });
          expect(order.every((one) => Number.isFinite(one))).toBe(true);
          expect(order.length).toBeGreaterThan(0);
          // No quarter written twice, as a tick between two quarter starts would be.
          expect(order).toEqual([...new Set(order)].sort((a, b) => a - b));
        }
      }
    }
  });
});
