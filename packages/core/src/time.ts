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

const daysInMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The start of the `unit` that holds `epochMs`, on `timeZone`'s calendar. */
export function startOf(
  epochMs: number,
  unit: TimeUnit,
  timeZone: string,
  weekStart: WeekStart = 1,
): number {
  const parts = zonedParts(epochMs, timeZone);
  switch (unit) {
    case "minute":
      return epochMs - parts.second * 1000 - parts.millisecond;
    case "hour":
      return epochMs - parts.minute * 60_000 - parts.second * 1000 - parts.millisecond;
    case "day":
      return zonedToEpoch({ year: parts.year, month: parts.month, day: parts.day }, timeZone);
    case "week": {
      const back = positiveModulo(parts.weekday - weekStart, 7);
      const day = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - back));
      return zonedToEpoch(
        { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate() },
        timeZone,
      );
    }
    case "month":
      return zonedToEpoch({ year: parts.year, month: parts.month, day: 1 }, timeZone);
    case "quarter":
      return zonedToEpoch(
        { year: parts.year, month: Math.floor((parts.month - 1) / 3) * 3 + 1, day: 1 },
        timeZone,
      );
    case "year":
      return zonedToEpoch({ year: parts.year, month: 1, day: 1 }, timeZone);
  }
}

/**
 * `epochMs` moved by `amount` units on `timeZone`'s calendar. Minutes and
 * hours are exact spans; days and longer keep the wall-clock time, and a day
 * of the month that the target month lacks becomes its last day.
 */
export function addUnits(
  epochMs: number,
  amount: number,
  unit: TimeUnit,
  timeZone: string,
): number {
  if (unit === "minute") return epochMs + amount * 60_000;
  if (unit === "hour") return epochMs + amount * 3_600_000;
  const parts = zonedParts(epochMs, timeZone);
  if (unit === "day" || unit === "week") {
    const days = unit === "week" ? amount * 7 : amount;
    const day = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
    return zonedToEpoch(
      {
        ...parts,
        year: day.getUTCFullYear(),
        month: day.getUTCMonth() + 1,
        day: day.getUTCDate(),
      },
      timeZone,
    );
  }
  const months = unit === "month" ? amount : unit === "quarter" ? amount * 3 : amount * 12;
  const index = parts.year * 12 + (parts.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = positiveModulo(index, 12) + 1;
  return zonedToEpoch(
    { ...parts, year, month, day: Math.min(parts.day, daysInMonth(year, month)) },
    timeZone,
  );
}

/** Whether `text` is a calendar day, `YYYY-MM-DD`. */
export const isDateOnly = (text: string): boolean => clock.isDateOnly(text);

/**
 * The instant a piece of text names: a day (`YYYY-MM-DD`, its midnight in
 * `timeZone`), a date and time without a zone (read on `timeZone`'s clock),
 * or an ISO 8601 instant with `Z` or an offset. Null when it is none of these.
 */
export function parseTime(text: string, timeZone: string): number | null {
  return clock.parseTime(text, timeZone);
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
      to = end !== null && isDateOnly(range.to.trim()) ? addUnits(end, 1, "day", timeZone) : end;
    }
    return { from, to };
  }
  const current = startOf(now, range.unit, timeZone, weekStart);
  const next = addUnits(current, 1, range.unit, timeZone);
  switch (range.direction) {
    case "current":
      return { from: current, to: next };
    case "last":
      return {
        from: addUnits(current, -range.amount, range.unit, timeZone),
        to: range.includeCurrent ? next : current,
      };
    case "next":
      return {
        from: range.includeCurrent ? current : next,
        to: addUnits(next, range.amount, range.unit, timeZone),
      };
  }
}
