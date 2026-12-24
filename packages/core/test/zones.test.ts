import { describe, expect, it } from "vitest";
import { bucketIsSpan, startOf, type TimeUnit, type WeekStart } from "../src/index.ts";

/**
 * Clock buckets against the zone database itself: every zone, every change
 * of its clock from 1970 (from when the database is meant to be right) to
 * 2040. The oracle does not use `time.ts`: it finds each change from the
 * offsets `Intl` reports, walks the instants either side of it, and puts
 * each in a bucket by its own reading. Then:
 *
 * - each instant's bucket starts (`startOf`) where the oracle saw that
 *   bucket's first moment, the instant its first reading was first reached;
 * - a bucket is one span (`bucketIsSpan`) exactly when the oracle never saw
 *   it come again after another bucket.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const FROM = Date.UTC(1970, 0, 1);
const TO = Date.UTC(2041, 0, 1);

const formats = new Map<string, Intl.DateTimeFormat>();

/** How far `zone`'s clock is ahead of UTC at `at`, from `Intl` alone. */
function offset(at: number, zone: string): number {
  let format = formats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(zone, format);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(at)) parts[part.type] = part.value;
  const date = new Date(0);
  date.setUTCFullYear(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  date.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second));
  const whole = at - (((at % 1000) + 1000) % 1000);
  return date.getTime() - whole;
}

interface Change {
  at: number;
  before: number;
  after: number;
}

/** The date of each UTC day from the one before 1970 to the one after 2040, as two digits. */
const DATES: string[] = [];
for (let day = FROM - DAY; day <= TO + DAY; day += DAY) {
  DATES.push(String(new Date(day).getUTCDate()).padStart(2, "0"));
}

/**
 * The zone's changes from 1970 to 2040: what its clock shows at each UTC
 * midnight, and each change found to the millisecond between two that
 * differ. One short text a day, its time and whether its date is that UTC
 * day's or the one beside it, is another wherever the offset is another;
 * `offset` read every day instead takes most of a minute over every zone.
 */
function changesOf(zone: string): Change[] {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hourCycle: "h23",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const changes: Change[] = [];
  let shown = "";
  for (let index = 1, day = FROM; day <= TO; index++, day += DAY) {
    // "31, 19:00:00"
    const text = format.format(day);
    const beside = [0, 1, -1].find((days) => text.startsWith(`${DATES[index + days]}, `));
    if (beside === undefined) throw new Error(`${zone} shows "${text}" on day ${DATES[index]}.`);
    const now = `${text.slice(4)} ${beside}`;
    const same = shown === "" || shown === now;
    shown = now;
    if (same) continue;
    const before = offset(day - DAY, zone);
    let low = day - DAY;
    let high = day;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (offset(middle, zone) === before) low = middle;
      else high = middle;
    }
    changes.push({ at: high, before, after: offset(day, zone) });
  }
  return changes;
}

type Unit = Exclude<TimeUnit, "minute">;
const UNITS: { unit: Unit; weekStart: WeekStart }[] = [
  { unit: "hour", weekStart: 1 },
  { unit: "day", weekStart: 1 },
  ...([0, 1, 2, 3, 4, 5, 6] as const).map((weekStart) => ({ unit: "week" as const, weekStart })),
  { unit: "month", weekStart: 1 },
  { unit: "quarter", weekStart: 1 },
  { unit: "year", weekStart: 1 },
];

/** The first reading of the bucket holding a reading (milliseconds on a UTC clock), by the oracle's own arithmetic. */
function label(reading: number, unit: Unit, weekStart: WeekStart): number {
  const date = new Date(reading);
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  switch (unit) {
    case "hour":
      return Math.floor(reading / HOUR) * HOUR;
    case "day":
      return day;
    case "week":
      return day - ((date.getUTCDay() - weekStart + 7) % 7) * DAY;
    case "month":
      return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    case "quarter":
      return Date.UTC(date.getUTCFullYear(), Math.floor(date.getUTCMonth() / 3) * 3, 1);
    case "year":
      return Date.UTC(date.getUTCFullYear(), 0, 1);
  }
}

/** More than one bucket of each unit, and less than two. */
const STEP: Record<Unit, number> = {
  hour: HOUR,
  day: DAY,
  week: 7 * DAY,
  month: 32 * DAY,
  quarter: 93 * DAY,
  year: 367 * DAY,
};

/** The labels of buckets whose readings lie from `low` to `high` (readings), and the next one. */
function edges(low: number, high: number, unit: Unit, weekStart: WeekStart): number[] {
  const found: number[] = [];
  let at = label(low, unit, weekStart);
  while (at <= high) {
    found.push(at);
    // The next bucket's first reading: past this bucket, before the one after.
    at = label(at + STEP[unit], unit, weekStart);
  }
  return found;
}

interface Seen {
  /** The bucket's first moment, where the walk saw it begin. */
  first?: number;
  /** Whether the bucket came again after another. */
  split: boolean;
  /** Instants the walk put in it. */
  instants: number[];
}

/**
 * The instants either side of a change, at the boundaries of every bucket
 * the change touches, and each instant's bucket by its own reading.
 */
function walk(change: Change, unit: Unit, weekStart: WeekStart): { at: number; label: number }[] {
  const span = Math.abs(change.after - change.before) + 2 * HOUR;
  const pieces = [
    { from: change.at - span, to: change.at, offset: change.before },
    { from: change.at, to: change.at + span, offset: change.after },
  ];
  const instants = new Set<number>([change.at - span, change.at - 1, change.at]);
  for (let at = change.at - span; at < change.at + span; at += 15 * 60_000) instants.add(at);
  for (const piece of pieces) {
    for (const edge of edges(piece.from + piece.offset, piece.to + piece.offset, unit, weekStart)) {
      const at = edge - piece.offset;
      if (at >= piece.from && at < piece.to) {
        instants.add(at);
        instants.add(at - 1);
      }
    }
  }
  return [...instants]
    .sort((a, b) => a - b)
    .map((at) => {
      const own = at < change.at ? change.before : change.after;
      return { at, label: label(at + own, unit, weekStart) };
    });
}

const ZONES = Intl.supportedValuesOf("timeZone");

describe("clock buckets in every zone the database has", () => {
  it("start at their first moment, and are one span unless a change sends readings back across an edge", () => {
    const wrong: unknown[] = [];
    let changes = 0;
    // What the walk met: buckets that come twice, and buckets whose first reading the clock skips.
    let split = 0;
    let skippedFirst = 0;
    // Most changes are many zones' (Europe's since 1996 are some 40 zones'), and what a bucket
    // is follows from the clock around its moments and its two edges: the same bucket under
    // the same clock is asked about once.
    const asked = new Set<string>();
    for (const zone of ZONES) {
      const found = changesOf(zone);
      changes += found.length;
      for (const { unit, weekStart } of UNITS) {
        const buckets = new Map<number, Seen>();
        for (const change of found) {
          const points = walk(change, unit, weekStart);
          if (points.every((point) => point.label === points[0]?.label)) continue;
          const ended = new Set<number>();
          points.forEach((point, index) => {
            const previous = points[index - 1];
            let seen = buckets.get(point.label);
            if (seen === undefined) {
              seen = { split: false, instants: [] };
              buckets.set(point.label, seen);
            }
            const begins = previous !== undefined && previous.label !== point.label;
            if (begins && ended.has(point.label)) seen.split = true;
            if (
              begins &&
              previous.at === point.at - 1 &&
              seen.first === undefined &&
              !ended.has(point.label)
            ) {
              seen.first = point.at;
            }
            const next = points[index + 1];
            if (next === undefined || next.label !== point.label) {
              ended.add(point.label);
              seen.instants.push(point.at);
            }
            if (begins || previous === undefined) seen.instants.push(point.at);
          });
        }
        for (const [reading, seen] of buckets) {
          if (seen.split) split += 1;
          if (seen.first === undefined) continue;
          if (seen.first + offset(seen.first, zone) !== reading) skippedFirst += 1;
          const next = label(reading + STEP[unit], unit, weekStart);
          const moments = [seen.first, next, ...seen.instants];
          const clock = found.filter((change) =>
            moments.some((at) => Math.abs(change.at - at) <= 3 * DAY),
          );
          const question = JSON.stringify([unit, weekStart, reading, seen, clock]);
          if (asked.has(question)) continue;
          asked.add(question);
          for (const at of seen.instants) {
            const start = startOf(at, unit, zone, weekStart);
            if (start !== seen.first) {
              wrong.push({
                zone,
                unit,
                weekStart,
                at: new Date(at).toISOString(),
                start: new Date(start).toISOString(),
                first: new Date(seen.first).toISOString(),
              });
            }
          }
          const span = bucketIsSpan(seen.first, unit, zone);
          if (span === seen.split) {
            wrong.push({
              zone,
              unit,
              weekStart,
              bucket: new Date(reading).toISOString(),
              span,
              split: seen.split,
            });
          }
        }
      }
    }
    expect(changes).toBeGreaterThan(10_000);
    expect(split).toBeGreaterThan(200);
    expect(skippedFirst).toBeGreaterThan(100);
    expect(wrong.slice(0, 20)).toEqual([]);
  }, 600_000);
});
