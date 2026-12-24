import { describe, expect, it } from "vitest";
import {
  holdsAtMost,
  mostBuckets,
  resolveDateRange,
  shiftBucket,
  startOf,
  TIME_UNITS,
  type TimeUnit,
  type WeekStart,
} from "../src/index.ts";

const at = (text: string) => Date.parse(text);

/** How many buckets a span lies in, counted one by one. */
function counted(from: number, to: number, unit: TimeUnit, zone: string, weekStart: WeekStart) {
  let count = 0;
  for (let start = startOf(from, unit, zone, weekStart); start < to; count++)
    start = shiftBucket(start, 1, unit, zone, weekStart);
  return count;
}

describe("holdsAtMost", () => {
  // Each: the span, its zone and week start, the unit, and exactly how many buckets it lies in.
  const spans: [string, string, string, WeekStart, TimeUnit, number][] = [
    // A day of hours, and one of minutes.
    ["2026-01-15T00:00Z", "2026-01-16T00:00Z", "UTC", 1, "hour", 24],
    ["2026-01-15T00:00Z", "2026-01-15T01:00Z", "UTC", 1, "minute", 60],
    // A bucket counts however little of it the span holds.
    ["2026-01-15T10:30Z", "2026-01-16T10:30Z", "UTC", 1, "hour", 25],
    ["2026-01-31T23:59Z", "2026-02-01T00:01Z", "UTC", 1, "month", 2],
    // The end is not included.
    ["2026-01-01T00:00Z", "2026-02-01T00:00Z", "UTC", 1, "month", 1],
    ["2026-01-01T00:00Z", "2026-02-01T00:00:00.001Z", "UTC", 1, "month", 2],
    // Weeks begin on the day they are told to: March 1, 2026 is a Sunday.
    ["2026-03-01T00:00Z", "2026-03-08T00:00Z", "UTC", 1, "week", 2],
    ["2026-03-01T00:00Z", "2026-03-08T00:00Z", "UTC", 0, "week", 1],
    ["2026-03-01T00:00Z", "2026-03-08T00:00Z", "UTC", 6, "week", 2],
    // The days clocks change in New York: no 02:00 hour in March, two 01:00 hours in one in November.
    ["2026-03-08T05:00Z", "2026-03-09T04:00Z", "America/New_York", 1, "hour", 23],
    ["2026-11-01T04:00Z", "2026-11-02T05:00Z", "America/New_York", 1, "hour", 24],
    ["2026-03-08T05:00Z", "2026-03-09T04:00Z", "America/New_York", 1, "day", 1],
    // Apia had no December 30 in 2011.
    ["2011-12-29T10:00Z", "2011-12-31T10:00Z", "Pacific/Apia", 1, "day", 2],
    // Quarters and years are the calendar's.
    ["2025-12-31T00:00Z", "2026-04-02T00:00Z", "UTC", 1, "quarter", 3],
    ["2016-07-01T00:00Z", "2026-07-01T00:00Z", "UTC", 1, "year", 11],
  ];
  it.each(spans)(
    "from %s to %s in %s (weeks from %i) by %s: %i",
    (from, to, zone, week, unit, n) => {
      expect(counted(at(from), at(to), unit, zone, week)).toBe(n);
      expect(holdsAtMost(at(from), at(to), n, unit, zone, week)).toBe(true);
      expect(holdsAtMost(at(from), at(to), n - 1, unit, zone, week)).toBe(false);
    },
  );

  it("counts none in a span that holds no instant, and too many in one off the calendar", () => {
    const day = at("2026-01-15T00:00Z");
    expect(holdsAtMost(day, day, 0, "day", "UTC")).toBe(true);
    expect(holdsAtMost(day, day - 1, 0, "day", "UTC")).toBe(true);
    expect(holdsAtMost(day, 9e15, 1000, "year", "UTC")).toBe(false);
    expect(holdsAtMost(Number.NaN, day, 1000, "year", "UTC")).toBe(false);
  });
});

describe("mostBuckets", () => {
  it.each<[number, TimeUnit, TimeUnit, number]>([
    [1, "day", "hour", 24],
    [30, "day", "day", 30],
    [30, "day", "week", 6],
    [30, "day", "month", 3],
    [1, "month", "day", 31],
    [3, "month", "day", 92],
    [1, "quarter", "day", 92],
    [1, "quarter", "month", 3],
    [12, "month", "day", 366],
    [1, "year", "week", 54],
    [4, "year", "day", 1461],
    [12, "month", "year", 2],
    [6, "quarter", "year", 3],
    [90, "minute", "hour", 3],
    [48, "hour", "day", 3],
  ])("%i %ss hold at most this many %ss: %i", (amount, of, unit, most) => {
    expect(mostBuckets(amount, of, unit)).toBe(most);
  });

  it("is never less than a period holds, whatever the day, and is reached on some", () => {
    const amounts = [1, 2, 3, 5, 7, 11, 12, 13, 23, 30, 48, 90];
    const units: TimeUnit[] = ["day", "week", "month", "quarter", "year"];
    // Every day of four years in turn, a leap year among them, so every way a period can lie.
    const days = Array.from({ length: 1461 }, (_, i) => at("2023-01-01T12:00Z") + i * 86_400_000);
    for (const own of units) {
      for (const amount of amounts) {
        const spans = new Map<string, { from: number; to: number }>();
        for (const now of days) {
          const { from, to } = resolveDateRange(
            { type: "relative", direction: "last", amount, unit: own, includeCurrent: false },
            now,
            "UTC",
            1,
          );
          spans.set(String(from), { from: from as number, to: to as number });
        }
        for (const unit of units) {
          const most = mostBuckets(amount, own, unit);
          const held = [...spans.values()].map(({ from, to }) => counted(from, to, unit, "UTC", 1));
          const words = `${amount} ${own}s by ${unit}`;
          expect(Math.max(...held), words).toBeLessThanOrEqual(most);
          // Tight, so a period never takes a coarser unit than it needs by more than a bucket.
          expect(Math.max(...held), words).toBeGreaterThanOrEqual(most - 1);
        }
      }
    }
  });

  it("counts a unit's own", () => {
    for (const unit of TIME_UNITS) expect(mostBuckets(7, unit, unit)).toBe(7);
  });
});
