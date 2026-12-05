/**
 * A zone's wall clock: the primitives `time.ts` builds its calendar
 * arithmetic on, which the functions SQLite needs to compute in a zone are
 * made from (`sqlite-functions.ts`).
 *
 * They are made by one factory, `zoneClock`, whose code uses nothing from
 * outside its own body but JavaScript's built-ins (`Date`, `Intl`, `Map`).
 * That lets a SQLite driver run the very same code in a worker thread, which
 * cannot import modules: it sends the source text of the functions it
 * registers on each connection, this factory's included. Keep it so: no
 * imports, helpers, or module-level values inside the factory.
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

/** The date and time parts `zonedToEpoch` reads; those missing are zero. */
export interface WallClockReading {
  year: number;
  month: number;
  day: number;
  hour?: number;
  minute?: number;
  second?: number;
  millisecond?: number;
}

/** What `zoneClock` makes. See the functions of the same names in `time.ts`. */
export interface ZoneClock {
  zonedParts(epochMs: number, timeZone: string): ZonedParts;
  zoneOffset(epochMs: number, timeZone: string): number;
  zonedToEpoch(parts: WallClockReading, timeZone: string): number;
  isDateOnly(text: string): boolean;
  parseTime(text: string, timeZone: string): number | null;
  parseIsoText(text: string, timeZone: string): number | null;
  formatLocal(epochMs: number, timeZone: string): string;
}

/** Makes a zone clock. Self-contained: see the module comment. */
export function zoneClock(): ZoneClock {
  const formatters = new Map<string, Intl.DateTimeFormat>();

  const formatter = (timeZone: string): Intl.DateTimeFormat => {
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
  };

  const positiveModulo = (value: number, by: number): number => ((value % by) + by) % by;

  const zonedParts = (epochMs: number, timeZone: string): ZonedParts => {
    // An instant outside the range a Date holds reads as NaN in every part
    // (Intl refuses to format it), so arithmetic on it gives NaN.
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
    const year =
      Number(fields.year) * (fields.era === "BC" ? -1 : 1) + (fields.era === "BC" ? 1 : 0);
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
      weekday: new Date(wallClock({ year, month, day })).getUTCDay(),
    };
  };

  /**
   * The wall clock's reading as if it were UTC: an instant that many
   * milliseconds from 1970. `setUTCFullYear` rather than `Date.UTC`, which
   * reads years 0 to 99 as 1900 to 1999. Parts out of range carry over
   * (a 13th month is January of the next year).
   */
  const wallClock = (parts: WallClockReading): number => {
    const date = new Date(0);
    date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
    date.setUTCHours(parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0, parts.millisecond ?? 0);
    return date.getTime();
  };

  const zoneOffset = (epochMs: number, timeZone: string): number => {
    if (timeZone === "UTC") return 0;
    return wallClock(zonedParts(epochMs, timeZone)) - epochMs;
  };

  const zonedToEpoch = (parts: WallClockReading, timeZone: string): number => {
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
  };

  const DATE_ONLY = /^([+-]?\d{4,6})-(\d{2})-(\d{2})$/;
  const DATE_TIME =
    /^([+-]?\d{4,6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;

  const isDateOnly = (text: string): boolean => DATE_ONLY.test(text);

  const daysIn = (year: number, month: number): number =>
    month === 2
      ? (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
        ? 29
        : 28
      : [4, 6, 9, 11].includes(month)
        ? 30
        : 31;

  /** Milliseconds an offset (`Z`, `+05`, `-0430`, `+05:30`) is ahead of UTC; null when it is not one. */
  const offsetOf = (text: string): number | null => {
    if (text === "Z" || text === "z") return 0;
    const digits = text.slice(1).replace(":", "");
    const hours = Number(digits.slice(0, 2));
    const minutes = digits.length > 2 ? Number(digits.slice(2, 4)) : 0;
    if (hours > 14 || minutes > 59) return null;
    return (text.startsWith("-") ? -1 : 1) * (hours * 60 + minutes) * 60_000;
  };

  /**
   * The instant text in the grammar of `parseTime` names, or null when it is
   * not in the grammar or names a day or time the calendar does not have.
   */
  const parseMatch = (match: RegExpExecArray, timeZone: string): number | null => {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month)) return null;
    const hour = Number(match[4] ?? 0);
    const minute = Number(match[5] ?? 0);
    const second = Number(match[6] ?? 0);
    if (hour > 23 || minute > 59 || second > 59) return null;
    const reading = {
      year,
      month,
      day,
      hour,
      minute,
      second,
      millisecond: Number((match[7] ?? "0").padEnd(3, "0").slice(0, 3)),
    };
    const zone = match[8];
    let epoch: number;
    if (zone === undefined) epoch = zonedToEpoch(reading, timeZone);
    else {
      const offset = offsetOf(zone);
      if (offset === null) return null;
      epoch = wallClock(reading) - offset;
    }
    return Number.isFinite(epoch) ? epoch : null;
  };

  const parseTime = (text: string, timeZone: string): number | null => {
    const trimmed = text.trim();
    const day = DATE_ONLY.exec(trimmed);
    if (day) return parseMatch(day, timeZone);
    const time = DATE_TIME.exec(trimmed);
    return time ? parseMatch(time, timeZone) : null;
  };

  /** Text of an `iso-text` column: `parseTime`'s grammar with four-digit years from 0001, and nothing around it. */
  const ISO_TEXT = /^[0-9]{4}-/;

  const parseIsoText = (text: string, timeZone: string): number | null => {
    if (!ISO_TEXT.test(text) || text.startsWith("0000") || text.trim() !== text) return null;
    return parseTime(text, timeZone);
  };

  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

  const formatLocal = (epochMs: number, timeZone: string): string => {
    const parts = zonedParts(epochMs, timeZone);
    return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}.${pad(parts.millisecond, 3)}`;
  };

  return {
    zonedParts,
    zoneOffset,
    zonedToEpoch,
    isDateOnly,
    parseTime,
    parseIsoText,
    formatLocal,
  };
}

/**
 * The source text of an expression whose value is a new `zoneClock()`, for
 * code that must run it where modules cannot be imported (a worker thread
 * made from source text).
 */
export function zoneClockSource(): string {
  return `(${zoneClock.toString()})()`;
}
