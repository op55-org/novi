import { bucketReading, clockChangesNear, clockShifts, shiftBucket, startOf } from "./time.ts";
import type { TimeUnit, WeekStart } from "./types.ts";

/**
 * How many buckets of a unit a period can hold: the arithmetic behind "a
 * series fits its chart". Buckets are the clock buckets of `time.ts` (R3).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The most buckets a change of a clock skips whole: the hours of the day Apia and Kwajalein left out. */
const MOST_SKIPPED = 24;

/** A bucket's place among those of its unit, counted on the clock's face: a bucket later is one more. */
function bucketPlace(
  epochMs: number,
  unit: TimeUnit,
  timeZone: string,
  weekStart: WeekStart,
): number {
  if (unit === "minute") return Math.floor(epochMs / MINUTE);
  const reading = Date.parse(`${bucketReading(epochMs, unit, timeZone, weekStart)}Z`);
  switch (unit) {
    case "hour":
      return reading / HOUR;
    case "day":
      return reading / DAY;
    case "week":
      // Weeks that start on one day of the week are whole weeks apart, whatever day it is.
      return Math.floor(reading / (7 * DAY));
    default: {
      const date = new Date(reading);
      return (date.getUTCFullYear() * 12 + date.getUTCMonth()) / MONTHS[unit];
    }
  }
}

/** How many months a unit of whole months holds. */
const MONTHS = { month: 1, quarter: 3, year: 12 } as const;

/**
 * Whether the instants from `from` (included) up to `to` (not included) lie
 * in at most `most` buckets of `unit` on `timeZone`'s clock. A bucket
 * counts once however little of it the span holds, an hour the clock shows
 * twice is one bucket, and one it skips is none. A span that holds no
 * instant lies in none; one whose end is not on the calendar, in too many.
 */
export function holdsAtMost(
  from: number,
  to: number,
  most: number,
  unit: TimeUnit,
  timeZone: string,
  weekStart: WeekStart = 1,
): boolean {
  if (!(to > from)) return Number.isFinite(from) && Number.isFinite(to);
  const place = (at: number) => bucketPlace(at, unit, timeZone, weekStart);
  const jumps = unit !== "minute" && timeZone !== "UTC";
  let earliest = from;
  let latest = to - 1;
  if (jumps) {
    // The clock may read less than at the start just after it goes back near it, and more than at
    // the end just before it goes back near that; between, it has passed all it repeats.
    const near = [from, to].flatMap((end) => clockChangesNear(end, timeZone));
    for (const { at } of near.filter((change) => change.at > from && change.at < to)) {
      if (place(at) < place(earliest)) earliest = at;
      if (place(at - 1) > place(latest)) latest = at - 1;
    }
  }
  // Every bucket from the first to the last is read, but for those the clock skips.
  const last = place(latest);
  const places = last - place(earliest) + 1;
  if (places <= most) return true;
  if (!jumps || !(places <= most + MOST_SKIPPED)) return false;
  // Near the bound, by stepping, which steps over what the clock skips.
  let count = 0;
  let at = startOf(earliest, unit, timeZone, weekStart);
  while (place(at) <= last) {
    count += 1;
    if (count > most) return false;
    at = shiftBucket(at, 1, unit, timeZone, weekStart);
  }
  return true;
}

/** The most days a run of 0 to 11 whole months holds: those of the longest months next to each other. */
const LONGEST_MONTHS = [0, 31, 62, 92, 123, 153, 184, 215, 245, 276, 306, 337] as const;

/** The most days a run of whole months holds; a February 29 falls at most once in four years of them. */
function mostDaysOfMonths(months: number): number {
  const years = Math.floor(months / 12);
  return years * 365 + (LONGEST_MONTHS[months % 12] ?? 0) + Math.ceil(years / 4);
}

/** The most groups of `size` that `count` things in a row fall in, wherever the first group starts. */
const spread = (count: number, size: number): number =>
  count <= 1 ? count : Math.floor((count - 2) / size) + 2;

/** The days of an average month. A run of whole months within a century is at most three days shorter than as many of these. */
const MONTH_DAYS = 365.2425 / 12;

/**
 * The most buckets of `unit` that `amount` whole units of `of` in a row can
 * hold on `timeZone`'s clock, wherever on the calendar they lie: thirty days
 * hold at most 6 weeks, a month at most 31 days, a year at most 54 weeks. It
 * says how long a relative period is ("the previous 30 days") without saying
 * when it is, so its answer is the same whenever it is asked: the night New
 * York's clocks go back has an hour of 120 minutes, so an hour there holds
 * at most that many on any day.
 */
export function mostBuckets(
  amount: number,
  of: TimeUnit,
  unit: TimeUnit,
  timeZone: string,
): number {
  if (of === unit) return amount;
  const { ahead, back } = clockShifts(timeZone);
  if (of === "minute" || of === "hour") {
    const minutes = of === "minute" ? 1 : 60;
    if (unit === "minute") return amount * minutes + back / MINUTE;
    // Where the clock goes ahead, they reach as far on its face as that many more would.
    const across = amount + Math.ceil(ahead / (minutes * MINUTE));
    if (unit === "hour") return spread(across, 60);
    return mostBuckets(spread(across, (24 * 60) / minutes), "day", unit, timeZone);
  }
  const days =
    of === "day" ? amount : of === "week" ? amount * 7 : mostDaysOfMonths(amount * MONTHS[of]);
  switch (unit) {
    case "minute":
      return days * 24 * 60 + back / MINUTE;
    case "hour":
      return days * 24;
    case "day":
      return days;
    case "week":
      return spread(days, 7);
    default: {
      const size = MONTHS[unit];
      if (of === "day" || of === "week") {
        return days <= 1 ? days : Math.floor((days + 1) / (MONTH_DAYS * size)) + 2;
      }
      // Whole months, quarters, and years start where a longer unit does or inside it.
      const own = MONTHS[of];
      return own >= size ? (amount * own) / size : spread(amount, size / own);
    }
  }
}
