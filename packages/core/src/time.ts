import type { DateRange } from "./query.ts";
import type { TimeUnit, WeekStart } from "./types.ts";
import { type WallClockReading, type ZonedParts, zoneClock } from "./zone-clock.ts";

/**
 * Calendar arithmetic in a time zone. Every place that needs "midnight",
 * "the start of this month", or "30 days ago" in a zone uses these: the
 * server when it turns relative dates into instants, drivers when they turn
 * calendar days into instants, and the web app's date pickers.
 *
 * Instants are epoch milliseconds. Zones are IANA names or `UTC`.
 */

/** The primitives below come from the one implementation the SQLite driver also runs. */
const clock = zoneClock();

/**
 * What `timeZone`'s wall clock reads at `epochMs`. An instant outside the
 * range a Date holds reads as NaN in every part, so arithmetic on it gives
 * NaN rather than throwing.
 */
export function zonedParts(epochMs: number, timeZone: string): ZonedParts {
  return clock.zonedParts(epochMs, timeZone);
}

/** How far `timeZone`'s wall clock is ahead of UTC at `epochMs`, in milliseconds. */
export function zoneOffset(epochMs: number, timeZone: string): number {
  return clock.zoneOffset(epochMs, timeZone);
}

/**
 * The instant at which `timeZone`'s wall clock reads the given date and
 * time. A reading the clock skips (when clocks go forward) gives the instant
 * the same span after the change; one it shows twice (when they go back)
 * gives the first.
 */
export function zonedToEpoch(parts: WallClockReading, timeZone: string): number {
  return clock.zonedToEpoch(parts, timeZone);
}

const positiveModulo = (value: number, by: number): number => ((value % by) + by) % by;

/** A wall-clock reading moved by whole days, with the month and year carried. */
function addDays(reading: WallClockReading, days: number): WallClockReading {
  const date = new Date(0);
  date.setUTCFullYear(reading.year, reading.month - 1, reading.day + days);
  return {
    ...reading,
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

/** A wall-clock reading moved by whole months, with the day kept or clamped to the month's last. */
function addMonths(reading: WallClockReading, months: number): WallClockReading {
  const index = reading.year * 12 + (reading.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = positiveModulo(index, 12) + 1;
  const last = addDays({ year, month: month + 1, day: 1 }, -1).day;
  return { ...reading, year, month, day: Math.min(reading.day, last) };
}

/** A wall-clock reading moved by whole hours, with the day carried. */
function addHours(reading: WallClockReading, hours: number): WallClockReading {
  const total = (reading.hour ?? 0) + hours;
  const days = Math.floor(total / 24);
  return { ...addDays(reading, days), hour: positiveModulo(total, 24) };
}

/**
 * The label of the clock bucket holding `epochMs`: the wall-clock reading
 * its unit starts at (the hour, the day, the first day of the week, month,
 * quarter, or year).
 */
function bucketLabel(
  epochMs: number,
  unit: Exclude<TimeUnit, "minute">,
  timeZone: string,
  weekStart: WeekStart,
): WallClockReading {
  const parts = zonedParts(epochMs, timeZone);
  const day = { year: parts.year, month: parts.month, day: parts.day };
  switch (unit) {
    case "hour":
      return { ...day, hour: parts.hour };
    case "day":
      return day;
    case "week":
      return addDays(day, -positiveModulo(parts.weekday - weekStart, 7));
    case "month":
      return { ...day, day: 1 };
    case "quarter":
      return { ...day, month: Math.floor((parts.month - 1) / 3) * 3 + 1, day: 1 };
    case "year":
      return { year: parts.year, month: 1, day: 1 };
  }
}

/** A bucket's label moved by whole units of its own. */
function moveLabel(
  label: WallClockReading,
  amount: number,
  unit: Exclude<TimeUnit, "minute">,
): WallClockReading {
  switch (unit) {
    case "hour":
      return addHours(label, amount);
    case "day":
      return addDays(label, amount);
    case "week":
      return addDays(label, amount * 7);
    case "month":
      return addMonths(label, amount);
    case "quarter":
      return addMonths(label, amount * 3);
    case "year":
      return addMonths(label, amount * 12);
  }
}

const MINUTE = 60_000;

/**
 * The start of the bucket of `unit` that holds `epochMs`, on `timeZone`'s
 * clock. Buckets of an hour or longer are clock buckets: the bucket is
 * named by the instant of its first moment (a reading the clock shows twice
 * is its first occurrence; one it skips is the instant after the change),
 * and it holds every instant up to the first moment of the next. So the two
 * 01:00 hours of the day clocks go back are one bucket. Minutes are exact
 * spans of sixty seconds.
 */
export function startOf(
  epochMs: number,
  unit: TimeUnit,
  timeZone: string,
  weekStart: WeekStart = 1,
): number {
  if (unit === "minute") return Math.floor(epochMs / MINUTE) * MINUTE;
  return zonedToEpoch(bucketLabel(epochMs, unit, timeZone, weekStart), timeZone);
}

/**
 * The start of the bucket `amount` buckets after (or, negative, before) the
 * one holding `epochMs`; with 1, where the bucket holding `epochMs` ends.
 * Buckets are those of `startOf`, counted on the clock's face, so stepping
 * through them never skips or repeats one, across clock changes too. A
 * bucket the clock skips whole (02:00 the night New York springs forward)
 * holds no instant: stepping forward onto it gives the start of the bucket
 * after it, and stepping back onto it goes on to the bucket before it.
 */
export function shiftBucket(
  epochMs: number,
  amount: number,
  unit: TimeUnit,
  timeZone: string,
  weekStart: WeekStart = 1,
): number {
  if (unit === "minute") return startOf(epochMs, unit, timeZone) + amount * MINUTE;
  let label = moveLabel(bucketLabel(epochMs, unit, timeZone, weekStart), amount, unit);
  let start = zonedToEpoch(label, timeZone);
  // A skipped bucket's label reads as the next bucket's start. A clock skips
  // at most a day at once, so a couple of steps back always find a bucket.
  for (let step = 0; amount < 0 && step < 3; step++) {
    if (sameLabel(bucketLabel(start, unit, timeZone, weekStart), label)) break;
    label = moveLabel(label, -1, unit);
    start = zonedToEpoch(label, timeZone);
  }
  return start;
}

/**
 * Where the bucket that starts at `bucketStart` ends: the next bucket's
 * start, as `shiftBucket` steps. For a caller that holds bucket starts but
 * not the week start they were made with: a week's bucket starts on its
 * week's first day, which gives it.
 */
export function bucketEnd(bucketStart: number, unit: TimeUnit, timeZone: string): number {
  const weekStart = zonedParts(bucketStart, timeZone).weekday as WeekStart;
  return shiftBucket(bucketStart, 1, unit, timeZone, weekStart);
}

/** The shortest a bucket of each unit lasts, in milliseconds, on any clock. */
const SHORTEST: Record<TimeUnit, number> = {
  minute: MINUTE,
  hour: 60 * MINUTE,
  day: 23 * 60 * MINUTE,
  week: 7 * 23 * 60 * MINUTE,
  month: 28 * 23 * 60 * MINUTE,
  quarter: 3 * 28 * 23 * 60 * MINUTE,
  year: 365 * 23 * 60 * MINUTE,
};

/**
 * Whether each bucket of `unit` within two days of `epochMs` holds one
 * span of instants, from its start up to the next bucket's (R3). Not where
 * `timeZone`'s clock goes back by more than a bucket lasts: on the night
 * Troll's clocks go back two hours, the readings 01:00 and 02:00 each come
 * twice, one hour of each in turn, so the bucket of 01:00 is two spans with
 * an hour of the bucket of 02:00 between them.
 */
export function bucketsAreSpans(epochMs: number, unit: TimeUnit, timeZone: string): boolean {
  if (unit === "minute") return true;
  const step = 30 * MINUTE;
  let previous = zoneOffset(epochMs - 2 * 86_400_000, timeZone);
  for (let at = epochMs - 2 * 86_400_000 + step; at <= epochMs + 2 * 86_400_000; at += step) {
    const offset = zoneOffset(at, timeZone);
    if (previous - offset > SHORTEST[unit]) return false;
    previous = offset;
  }
  return true;
}

const sameLabel = (a: WallClockReading, b: WallClockReading): boolean =>
  a.year === b.year && a.month === b.month && a.day === b.day && (a.hour ?? 0) === (b.hour ?? 0);

/**
 * `epochMs` moved by `amount` units. Minutes and hours are exact spans of
 * the instant; days and longer move the wall-clock reading on `timeZone`'s
 * clock and keep the rest of it (a day later is the same time of day; a
 * day of the month the target month lacks becomes its last day), and the
 * reading is then an instant as `zonedToEpoch` reads it, so a reading the
 * clock skips is never kept. A bucket's start moved by whole days or longer
 * lands in the bucket that many later; `shiftBucket` gives that bucket's
 * start.
 */
export function addUnits(
  epochMs: number,
  amount: number,
  unit: TimeUnit,
  timeZone: string,
): number {
  if (unit === "minute") return epochMs + amount * MINUTE;
  if (unit === "hour") return epochMs + amount * 60 * MINUTE;
  const parts = zonedParts(epochMs, timeZone);
  const reading: WallClockReading = {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
    millisecond: parts.millisecond,
  };
  return zonedToEpoch(moveLabel(reading, amount, unit), timeZone);
}

/** Whether `text` is a calendar day, `YYYY-MM-DD`. */
export const isDateOnly = (text: string): boolean => clock.isDateOnly(text);

/**
 * The instant a piece of text names, or null when it names none:
 *
 * - a day, `YYYY-MM-DD`: its midnight on `timeZone`'s clock;
 * - a date and time, `YYYY-MM-DDTHH:MM[:SS[.fraction]]` (or with a space for
 *   `T`): a reading of `timeZone`'s clock;
 * - the same followed by `Z` or an offset (`+05`, `+0530`, `+05:30`): that
 *   instant, whatever the zone.
 *
 * Years have four to six digits and may be signed; space around the text
 * is ignored. A day or time the calendar does not have (February 30th, 25
 * o'clock) is no instant. A reading the clock shows twice is its first
 * occurrence, and one it skips is read with the offset before the change.
 */
export function parseTime(text: string, timeZone: string): number | null {
  return clock.parseTime(text, timeZone);
}

/**
 * The instant a value of an `iso-text` column names: `parseTime`'s grammar,
 * with four-digit years from 0001 and nothing before or after the text.
 * Text with `Z` or an offset is that instant; text without one is a reading
 * of `timeZone`'s clock (the data source's zone).
 */
export function parseIsoText(text: string, timeZone: string): number | null {
  return clock.parseIsoText(text, timeZone);
}

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

/** The calendar day `epochMs` falls on in `timeZone`, as `YYYY-MM-DD`. */
export function formatDay(epochMs: number, timeZone: string): string {
  const parts = zonedParts(epochMs, timeZone);
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** The wall-clock reading of `epochMs` in `timeZone`, as `YYYY-MM-DDTHH:MM:SS.sss`. */
export function formatLocal(epochMs: number, timeZone: string): string {
  return clock.formatLocal(epochMs, timeZone);
}

/**
 * The instants a date range covers, as a half-open span: from `from`
 * (included) up to `to` (not included). Either end is null when open.
 *
 * Relative ranges count whole units on `timeZone`'s calendar from the unit
 * `now` is in, so "the last 7 days" is the seven whole days before today
 * (and today as well with `includeCurrent`).
 */
export function resolveDateRange(
  range: DateRange,
  now: number,
  timeZone: string,
  weekStart: WeekStart = 1,
): { from: number | null; to: number | null } {
  if (range.type === "absolute") {
    const from = range.from === null ? null : parseTime(range.from, timeZone);
    let to: number | null = null;
    if (range.to !== null) {
      const end = parseTime(range.to, timeZone);
      // A day named as the end is included whole; an instant is where the range stops.
      to =
        end !== null && isDateOnly(range.to.trim())
          ? shiftBucket(end, 1, "day", timeZone, weekStart)
          : end;
    }
    return { from, to };
  }
  const current = startOf(now, range.unit, timeZone, weekStart);
  const step = (amount: number) => shiftBucket(current, amount, range.unit, timeZone, weekStart);
  switch (range.direction) {
    case "current":
      return { from: current, to: step(1) };
    case "last":
      return { from: step(-range.amount), to: range.includeCurrent ? step(1) : current };
    case "next":
      return {
        from: range.includeCurrent ? current : step(1),
        to: step(range.amount + 1),
      };
  }
}
