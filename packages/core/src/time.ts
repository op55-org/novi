import type { DateRange } from "./query.ts";
import { RESULT_READERS } from "./result-readers.ts";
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

const calendarLimits = new Map<string, readonly [number, number]>();
/**
 * First and last wall-clock milliseconds the result reader can turn
 * into instants. Near either edge of Date's calendar even a valid
 * reading can be missing because the zone needs the offsets on nearby
 * days. Ask the same clock once per zone, independent of database tzdata.
 */
export function readableCalendar(timeZone: string): readonly [number, number] {
  const known = calendarLimits.get(timeZone);
  if (known) return known;
  const edge = (sign: 1 | -1) => {
    let low = 0,
      high = RESULT_READERS.EPOCH_LIMIT;
    if (timeZone === "UTC") return sign * high;
    while (low < high) {
      const mid = low + Math.ceil((high - low) / 2);
      const at = clock.fromWall(mid * sign, timeZone);
      if (Math.abs(at) <= RESULT_READERS.EPOCH_LIMIT) low = mid;
      else high = mid - 1;
    }
    return sign * low;
  };
  const pair = [edge(-1), edge(1)] as const;
  calendarLimits.set(timeZone, pair);
  return pair;
}

const positiveModulo = (value: number, by: number): number => ((value % by) + by) % by;

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** A reading as milliseconds on a clock that never changes: the instant it would be in UTC. */
function wallMs(reading: WallClockReading): number {
  const date = new Date(0);
  date.setUTCFullYear(reading.year, reading.month - 1, reading.day);
  date.setUTCHours(
    reading.hour ?? 0,
    reading.minute ?? 0,
    reading.second ?? 0,
    reading.millisecond ?? 0,
  );
  return date.getTime();
}

/**
 * The first instant at which `timeZone`'s clock reads `reading` or later.
 * Where the clock shows the reading, that is its first occurrence (as
 * `zonedToEpoch` reads it). Where a change skips it, that is the instant of
 * the change: in Chatham the clock goes from 02:45 to 03:45, so the first
 * instant at or after 03:00 that night is the change, which reads 03:45.
 * A bucket starts here (R3): its first moment.
 */
export function clockStart(reading: WallClockReading, timeZone: string): number {
  return clock.clockStart(reading, timeZone);
}

/** A change of a zone's clock: from `at` on, it is `after` ahead of UTC instead of `before` (milliseconds). */
export interface ClockChange {
  at: number;
  before: number;
  after: number;
}

/** Changes found per zone and UTC day, so repeated questions about one stretch of time look once. */
const changesByDay = new Map<string, ClockChange[]>();
const CHANGE_CACHE_LIMIT = 4096;

/**
 * The changes of `timeZone`'s clock during the UTC day `day` (days since
 * 1970), each to the millisecond: its offset read every hour, and a change
 * between two readings found by halving. Two changes within one hour that
 * undo each other are not seen; the zone database has none.
 */
function changesOnDay(day: number, timeZone: string): ClockChange[] {
  const key = `${timeZone}\u0000${day}`;
  const known = changesByDay.get(key);
  if (known !== undefined) return known;
  const changes: ClockChange[] = [];
  let from = day * DAY;
  let before = zoneOffset(from, timeZone);
  for (let step = 1; step <= 24; step++) {
    const to = day * DAY + step * HOUR;
    const after = zoneOffset(to, timeZone);
    if (after !== before && Number.isFinite(after) && Number.isFinite(before)) {
      let low = from;
      let high = to;
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (zoneOffset(middle, timeZone) === before) low = middle;
        else high = middle;
      }
      changes.push({ at: high, before, after });
    }
    from = to;
    before = after;
  }
  if (changesByDay.size >= CHANGE_CACHE_LIMIT) changesByDay.clear();
  changesByDay.set(key, changes);
  return changes;
}

/** The changes of `timeZone`'s clock within two days of `epochMs`, in time order. */
export function clockChangesNear(epochMs: number, timeZone: string): ClockChange[] {
  if (timeZone === "UTC" || !Number.isFinite(epochMs)) return [];
  const day = Math.floor(epochMs / DAY);
  const changes: ClockChange[] = [];
  for (let offset = -2; offset <= 2; offset++)
    changes.push(...changesOnDay(day + offset, timeZone));
  return changes;
}

/**
 * Whether `timeZone`'s clock shows the reading it has at `epochMs` at
 * another instant too, since it goes back near then: 01:30 on the night
 * New York's clocks go back comes half an hour before the change, and again
 * half an hour after it. The reading alone does not say which instant is
 * meant; its offset (`zoneOffset`) does.
 */
export function readsTwice(epochMs: number, timeZone: string): boolean {
  return clockChangesNear(epochMs, timeZone).some(({ at, before, after }) => {
    // What the clock goes back by: the readings of that long before the change come again after it.
    const back = before - after;
    return back > 0 && epochMs >= at - back && epochMs < at + back;
  });
}

/**
 * Whether a change of `timeZone`'s clock sends its readings back across
 * `reading`: from it or later to before it. Then the instants whose
 * reading is `reading` or later are not one stretch from its first moment
 * on. A change back from 03:45 to 02:45 crosses 03:00, and one from 02:00
 * to 01:00 crosses nothing: the readings it repeats, 01:00 to 01:59, lie
 * below 02:00 before and after.
 */
function crossedBack(reading: WallClockReading, timeZone: string): boolean {
  const wall = wallMs(reading);
  for (const change of clockChangesNear(wall, timeZone)) {
    if (change.after >= change.before) continue;
    const last = change.at - 1 + change.before;
    const first = change.at + change.after;
    if (first < wall && wall <= last) return true;
  }
  return false;
}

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
 * clock. Buckets of an hour or longer are clock buckets: a bucket holds the
 * instants whose reading falls in it, and is named by its first moment
 * (`clockStart` of its first reading: a reading the clock shows twice is its
 * first occurrence; where the clock skips the bucket's first reading, the
 * change that skips it). So the two 01:00 hours of the day clocks go back
 * are one bucket. Minutes are exact spans of sixty seconds.
 */
export function startOf(
  epochMs: number,
  unit: TimeUnit,
  timeZone: string,
  weekStart: WeekStart = 1,
): number {
  if (unit === "minute") return Math.floor(epochMs / MINUTE) * MINUTE;
  return clockStart(bucketLabel(epochMs, unit, timeZone, weekStart), timeZone);
}

/**
 * The first reading of the bucket of `unit` that holds `epochMs` on
 * `timeZone`'s clock, as `YYYY-MM-DDTHH:MM:SS.sss`: what SQL truncation
 * gives for it. Minutes are read on UTC's clock, as they are truncated.
 */
export function bucketReading(
  epochMs: number,
  unit: TimeUnit,
  timeZone: string,
  weekStart: WeekStart = 1,
): string {
  if (unit === "minute") return formatLocal(Math.floor(epochMs / MINUTE) * MINUTE, "UTC");
  const label = bucketLabel(epochMs, unit, timeZone, weekStart);
  return formatLocal(wallMs(label), "UTC");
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
  const label = moveLabel(bucketLabel(epochMs, unit, timeZone, weekStart), amount, unit);
  const start = clockStart(label, timeZone);
  // A bucket skipped whole starts where the next one does: at the change
  // that skips it. Stepping back, the bucket before it is the one holding
  // the instant before that change, however many buckets the clock skipped
  // (Apia skipped a day of hours).
  if (amount >= 0 || sameLabel(bucketLabel(start, unit, timeZone, weekStart), label)) return start;
  return clockStart(bucketLabel(start - 1, unit, timeZone, weekStart), timeZone);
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

/**
 * Whether the instants of the buckets of `unit` from the one starting at
 * `bucketStart` on are exactly the instants from `bucketStart` on: no change
 * of `timeZone`'s clock sends its readings back across that bucket's first
 * reading. A filter "from this bucket on" (or "before it") is then a range
 * of instants. On the night Chatham's clocks go back from 03:45 to 02:45,
 * the readings 02:45 to 03:44 come twice, so the 03:00 hour starts, then the
 * 02:00 hour comes again: neither 03:00's edge nor, for the 02:00 hour, its
 * end is one. A week's first reading is read from `bucketStart`'s day.
 */
export function bucketEdgeIsExact(bucketStart: number, unit: TimeUnit, timeZone: string): boolean {
  if (unit === "minute" || timeZone === "UTC") return true;
  const weekStart = zonedParts(bucketStart, timeZone).weekday as WeekStart;
  return !crossedBack(bucketLabel(bucketStart, unit, timeZone, weekStart), timeZone);
}

/**
 * Whether the bucket of `unit` starting at `bucketStart` is one span of
 * instants, from its start up to the next bucket's (R3): no change of
 * `timeZone`'s clock sends readings back across either of its edges, so the
 * readings a change repeats lie within one bucket. On the night New York's
 * clocks go back an hour at 02:00, the 01:00 hour is one span holding both
 * of its occurrences; on the night Troll's go back two hours at 03:00, the
 * 01:00 hour is two spans with an hour of 02:00 between them.
 */
export function bucketIsSpan(bucketStart: number, unit: TimeUnit, timeZone: string): boolean {
  if (unit === "minute" || timeZone === "UTC") return true;
  const weekStart = zonedParts(bucketStart, timeZone).weekday as WeekStart;
  const label = bucketLabel(bucketStart, unit, timeZone, weekStart);
  return !crossedBack(label, timeZone) && !crossedBack(moveLabel(label, 1, unit), timeZone);
}

/**
 * The span `clockChanges` finds a zone's changes over (epoch
 * milliseconds, the end not included). Before it the zone database holds
 * none. The changes it lists one by one end by 2087 (Morocco's and Gaza's),
 * and after them a zone's clock follows one rule a year or none, so the 28
 * years from 2101 to 2128, which have a year of every length and every day
 * of the week to begin on, show each year there can be after them.
 */
export const CLOCK_CHANGES_SPAN: readonly [number, number] = [
  Date.UTC(1800, 0, 1),
  Date.UTC(2129, 0, 1),
];
/**
 * The step the scan reads the offset at. Two changes of a zone's clock in
 * the zone database are at least seven days apart (Recife's summer time of
 * 2000), so none is undone within a step.
 */
const SCAN_STEP = 3 * DAY;

/** The changes of `timeZone`'s clock from `start` until `end`, in time order, to the millisecond. */
function changesBetween(start: number, end: number, timeZone: string): ClockChange[] {
  const changes: ClockChange[] = [];
  let from = start;
  let before = zoneOffset(from, timeZone);
  while (from < end && Number.isFinite(before)) {
    const to = from + SCAN_STEP;
    const after = zoneOffset(to, timeZone);
    if (after === before || !Number.isFinite(after)) {
      from = to;
      before = after;
      continue;
    }
    // The first change in the step; the scan goes on from it, so a second is found too.
    let low = from;
    let high = to;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (zoneOffset(middle, timeZone) === before) low = middle;
      else high = middle;
    }
    const next = zoneOffset(high, timeZone);
    // The last step may reach past the end.
    if (high < end) changes.push({ at: high, before, after: next });
    from = high;
    before = next;
  }
  return changes;
}

/** The changes of each zone's clock over the span of the scan, found once per zone. */
const zoneChanges = new Map<string, readonly ClockChange[]>();

/**
 * The changes of `timeZone`'s clock over `CLOCK_CHANGES_SPAN`, in order, to
 * the millisecond: what a dialect needs to read a zone where its engine
 * has no zone data, or has other data than the zone database's.
 */
export function clockChanges(timeZone: string): readonly ClockChange[] {
  let changes = zoneChanges.get(timeZone);
  if (changes === undefined) {
    changes = changesBetween(...CLOCK_CHANGES_SPAN, timeZone);
    zoneChanges.set(timeZone, changes);
  }
  return changes;
}

/** The changes of `timeZone`'s clock that skip readings, over `CLOCK_CHANGES_SPAN`. */
const changesForward = (timeZone: string): ClockChange[] =>
  clockChanges(timeZone).filter((change) => change.after > change.before);

/** How far a zone's clock goes forward and back at once, in milliseconds: 0 where it does not. */
export interface ClockShifts {
  ahead: number;
  back: number;
}

/** The years a zone's rules are read over for `clockShifts`: those it keeps now, whatever today is. */
const RULES_FROM = Date.UTC(2020, 0, 1);
const RULES_TO = Date.UTC(2040, 0, 1);

const shiftsByZone = new Map<string, ClockShifts>();

/**
 * The most `timeZone`'s clock goes forward, and back, at one change under
 * the rules it keeps now: an hour each in New York, half of one on Lord
 * Howe Island, none in Kolkata. For what must hold of a period near the
 * present without saying when it is.
 */
export function clockShifts(timeZone: string): ClockShifts {
  if (timeZone === "UTC") return { ahead: 0, back: 0 };
  let shifts = shiftsByZone.get(timeZone);
  if (shifts === undefined) {
    const by = changesBetween(RULES_FROM, RULES_TO, timeZone).map(
      (each) => each.after - each.before,
    );
    shifts = { ahead: Math.max(0, ...by), back: Math.max(0, ...by.map((each) => -each)) };
    shiftsByZone.set(timeZone, shifts);
  }
  return shifts;
}

/** `skippedLabelDistances` by zone and week start. */
const labelDistances = new Map<string, number[]>();

const CLOCK_UNITS: readonly Exclude<TimeUnit, "minute">[] = [
  "hour",
  "day",
  "week",
  "month",
  "quarter",
  "year",
];

/**
 * How far past the start of a change that skips readings a bucket's first
 * reading can lie, where the bucket still holds readings after the change:
 * in Chatham the clock goes from 02:45 to 03:45, so the 03:00 hour's first
 * reading lies 15 minutes into the change, and its first moment is the
 * change (`clockStart`). Distinct distances in milliseconds, largest first,
 * over every unit of an hour or longer; empty for most zones (a change that
 * starts on an hour skips no hour's first reading but its own).
 *
 * A reading `r` the clock skips, read with the offset before the change
 * (as `zonedToEpoch` and R2 read it), is `d` past the change, where `d` is
 * how far `r` lies past the change's first skipped reading; so the first
 * moment of a bucket whose first reading is skipped is that instant less
 * the largest of these distances at which the clock reads `r` or later.
 * SQL computes it so, since no engine names a zone's changes.
 */
export function skippedLabelDistances(timeZone: string, weekStart: WeekStart = 1): number[] {
  if (timeZone === "UTC") return [];
  const key = `${timeZone}\u0000${weekStart}`;
  const known = labelDistances.get(key);
  if (known !== undefined) return known;
  const distances = new Set<number>();
  for (const change of changesForward(timeZone)) {
    const first = change.at + change.before;
    const after = change.at + change.after;
    for (const unit of CLOCK_UNITS) {
      const label = wallMs(bucketLabel(change.at, unit, timeZone, weekStart));
      if (label > first && label < after) distances.add(label - first);
    }
  }
  const sorted = [...distances].sort((a, b) => b - a);
  labelDistances.set(key, sorted);
  return sorted;
}

/**
 * The instants every engine reads on a zone's clock, both ends included.
 * MySQL and MariaDB convert with a zone other than UTC only within a range
 * (at least this one: the 32-bit `TIMESTAMP`'s), and read a time outside it
 * as missing there, so its bucket is missing too (`TimeDialect.zoneRange`).
 */
export const ZONED_EVERYWHERE: readonly [number, number] = [
  Date.parse("1970-01-01T00:00:01Z"),
  Date.parse("2038-01-19T03:14:07.999Z"),
];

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
