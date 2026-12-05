import type { DateRange } from "./query.ts";
import type { TimeUnit, WeekStart } from "./types.ts";

/**
 * Calendar arithmetic in a time zone. Every place that needs "midnight",
 * "the start of this month", or "30 days ago" in a zone uses these: the
 * server when it turns relative dates into instants, drivers when they turn
 * calendar days into instants, and the web app's date pickers.
 *
 * Instants are epoch milliseconds. Zones are IANA names or `UTC`.
 */

/** What a zone's wall clock reads at an instant. */
export interface ZonedParts {
  year: number;
  /** 1 to 12. */
  month: number;
  /** 1 to 31. */
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  /** 0 for Sunday to 6 for Saturday. */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, format);
  }
  return format;
}

const positiveModulo = (value: number, by: number): number => ((value % by) + by) % by;

/**
 * What `timeZone`'s wall clock reads at `epochMs`. An instant outside the
 * range a Date holds reads as NaN in every part, so arithmetic on it gives
 * NaN rather than throwing.
 */
export function zonedParts(epochMs: number, timeZone: string): ZonedParts {
  if (timeZone === "UTC" || Number.isNaN(new Date(epochMs).getTime())) {
    const date = new Date(epochMs);
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
      millisecond: date.getUTCMilliseconds(),
      weekday: date.getUTCDay(),
    };
  }
  const fields: Record<string, string> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(epochMs))) {
    fields[part.type] = part.value;
  }
  const year = Number(fields.year) * (fields.era === "BC" ? -1 : 1) + (fields.era === "BC" ? 1 : 0);
  const month = Number(fields.month);
  const day = Number(fields.day);
  return {
    year,
    month,
    day,
    hour: Number(fields.hour),
    minute: Number(fields.minute),
    second: Number(fields.second),
    millisecond: positiveModulo(epochMs, 1000),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/** The wall clock's reading as if it were UTC: an instant that many milliseconds from 1970. */
function wallClock(parts: Partial<ZonedParts> & { year: number; month: number; day: number }) {
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
    parts.millisecond ?? 0,
  );
}

/** How far `timeZone`'s wall clock is ahead of UTC at `epochMs`, in milliseconds. */
export function zoneOffset(epochMs: number, timeZone: string): number {
  if (timeZone === "UTC") return 0;
  return wallClock(zonedParts(epochMs, timeZone)) - epochMs;
}

/**
 * The instant at which `timeZone`'s wall clock reads the given date and
 * time. A reading the clock skips (when clocks go forward) gives the instant
 * the same span after the change; one it shows twice (when they go back)
 * gives the first.
 */
export function zonedToEpoch(
  parts: {
    year: number;
    month: number;
    day: number;
    hour?: number;
    minute?: number;
    second?: number;
    millisecond?: number;
  },
  timeZone: string,
): number {
  const wall = wallClock(parts);
  if (timeZone === "UTC") return wall;
  // The offset just before and just after any change near this reading.
  const before = zoneOffset(wall - 86_400_000, timeZone);
  const after = zoneOffset(wall + 86_400_000, timeZone);
  if (before === after) return wall - before;
  const early = wall - Math.max(before, after);
  const late = wall - Math.min(before, after);
  // A reading that exists once resolves at exactly one of the two; one shown
  // twice at both (take the first); one skipped at neither (take the later).
  if (zoneOffset(early, timeZone) === wall - early) return early;
  return late;
}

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

const DATE_ONLY = /^(-?\d{4,6})-(\d{2})-(\d{2})$/;
const LOCAL_DATE_TIME =
  /^(-?\d{4,6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

/** Whether `text` is a calendar day, `YYYY-MM-DD`. */
export const isDateOnly = (text: string): boolean => DATE_ONLY.test(text);

/**
 * The instant a piece of text names: a day (`YYYY-MM-DD`, its midnight in
 * `timeZone`), a date and time without a zone (read on `timeZone`'s clock),
 * or an ISO 8601 instant with `Z` or an offset. Null when it is none of these.
 */
export function parseTime(text: string, timeZone: string): number | null {
  const trimmed = text.trim();
  const day = DATE_ONLY.exec(trimmed);
  if (day) {
    const epoch = zonedToEpoch(
      { year: Number(day[1]), month: Number(day[2]), day: Number(day[3]) },
      timeZone,
    );
    return Number.isFinite(epoch) ? epoch : null;
  }
  const local = LOCAL_DATE_TIME.exec(trimmed);
  if (local) {
    const epoch = zonedToEpoch(
      {
        year: Number(local[1]),
        month: Number(local[2]),
        day: Number(local[3]),
        hour: Number(local[4]),
        minute: Number(local[5]),
        second: Number(local[6] ?? 0),
        millisecond: Number((local[7] ?? "0").padEnd(3, "0").slice(0, 3)),
      },
      timeZone,
    );
    return Number.isFinite(epoch) ? epoch : null;
  }
  const epoch = Date.parse(trimmed);
  return Number.isFinite(epoch) ? epoch : null;
}

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

/** The calendar day `epochMs` falls on in `timeZone`, as `YYYY-MM-DD`. */
export function formatDay(epochMs: number, timeZone: string): string {
  const parts = zonedParts(epochMs, timeZone);
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** The wall-clock reading of `epochMs` in `timeZone`, as `YYYY-MM-DDTHH:MM:SS.sss`. */
export function formatLocal(epochMs: number, timeZone: string): string {
  const parts = zonedParts(epochMs, timeZone);
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}.${pad(parts.millisecond, 3)}`;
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
