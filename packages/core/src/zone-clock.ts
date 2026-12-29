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
  /** First instant at or after a reading, including one the clock skips. */
  clockStart(parts: WallClockReading, timeZone: string): number;
  /**
   * The instant at which `timeZone`'s clock reads `wall`, a reading written
   * as milliseconds from 1970 as if it were UTC's, by `zonedToEpoch`'s rule.
   */
  fromWall(wall: number, timeZone: string): number;
  /**
   * A reading written as `fromWall` takes it, moved by whole days or months
   * on the calendar, the time of day kept; a month on, the day is clamped
   * to the month's last.
   */
  moveWall(wall: number, amount: number, unit: "day" | "month"): number;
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

  /** A date's parts read in UTC: the reading of a clock `epochMs` names. */
  const utcParts = (epochMs: number): ZonedParts => {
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
  };

  const zonedParts = (epochMs: number, timeZone: string): ZonedParts => {
    // An instant outside the range a Date holds reads as NaN in every part
    // (Intl refuses to format it), so arithmetic on it gives NaN.
    if (timeZone === "UTC" || Number.isNaN(new Date(epochMs).getTime())) return utcParts(epochMs);
    // The clock reads the instant moved by its offset, which is whole seconds.
    const offset = zoneOffset(epochMs, timeZone);
    const wall = epochMs + offset;
    return Math.abs(wall) <= LAST_INSTANT ? utcParts(wall) : formattedParts(epochMs, timeZone);
  };

  /** What `timeZone`'s clock reads at `epochMs`, as `Intl` formats it. */
  const formattedParts = (epochMs: number, timeZone: string): ZonedParts => {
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

  /** How far the clock is ahead of UTC at `epochMs`, as `Intl` formats it. */
  const formattedOffset = (epochMs: number, timeZone: string): number =>
    wallClock(formattedParts(epochMs, timeZone)) - epochMs;

  // For an hour asked about more than twice, the zone's offset at its two
  // ends and the instant of a change between them, found once: so an offset
  // is a lookup rather than a formatting of the instant (`Intl` takes
  // microseconds, and SQLite asks for one for each row). Finding the ends
  // costs two formattings, so an hour asked about once or twice (a scan
  // over the years asks for an offset and a reading) is formatted as it is
  // asked. A change is found between an hour's ends by halving, to the
  // millisecond; two changes within one hour that undo each other are not
  // seen, and the zone database has none.
  const HOUR = 3_600_000;
  const CACHE_LIMIT = 1_000_000;
  /** The farthest instant from 1970 a `Date` holds, either way. */
  const LAST_INSTANT = 8.64e15;
  interface Hours {
    /** How many times each hour not yet kept was asked about. */
    asked: Map<number, number>;
    /** The offset at the start of an hour. */
    starts: Map<number, number>;
    /** The instant of the change within an hour. */
    changes: Map<number, number>;
  }
  const zones = new Map<string, Hours>();
  const hoursOf = (timeZone: string): Hours => {
    let hours = zones.get(timeZone);
    if (hours === undefined || hours.starts.size + hours.asked.size >= CACHE_LIMIT) {
      hours = { asked: new Map(), starts: new Map(), changes: new Map() };
      zones.set(timeZone, hours);
    }
    return hours;
  };
  const hourStart = (hours: Hours, hour: number, timeZone: string): number => {
    let offset = hours.starts.get(hour);
    if (offset === undefined) {
      offset = formattedOffset(hour * HOUR, timeZone);
      hours.starts.set(hour, offset);
    }
    return offset;
  };
  const changeWithin = (hours: Hours, hour: number, timeZone: string, before: number): number => {
    const known = hours.changes.get(hour);
    if (known !== undefined) return known;
    let low = hour * HOUR;
    let high = low + HOUR;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (formattedOffset(middle, timeZone) === before) low = middle;
      else high = middle;
    }
    hours.changes.set(hour, high);
    return high;
  };

  const zoneOffset = (epochMs: number, timeZone: string): number => {
    if (timeZone === "UTC") return 0;
    // Past the calendar a Date holds there is no offset, and arithmetic on it gives NaN.
    if (!(Math.abs(epochMs) <= LAST_INSTANT)) return Number.NaN;
    const hour = Math.floor(epochMs / HOUR);
    // An hour whose end is past that calendar is read from the instant itself.
    if ((hour + 1) * HOUR > LAST_INSTANT || hour * HOUR < -LAST_INSTANT) {
      return formattedOffset(epochMs, timeZone);
    }
    const hours = hoursOf(timeZone);
    const asked = hours.asked.get(hour) ?? 0;
    if (asked < 2) {
      hours.asked.set(hour, asked + 1);
      return formattedOffset(epochMs, timeZone);
    }
    const before = hourStart(hours, hour, timeZone);
    const after = hourStart(hours, hour + 1, timeZone);
    if (!Number.isFinite(before) || !Number.isFinite(after)) {
      return formattedOffset(epochMs, timeZone);
    }
    if (before === after) return before;
    return epochMs < changeWithin(hours, hour, timeZone, before) ? before : after;
  };

  const zonedToEpoch = (parts: WallClockReading, timeZone: string): number =>
    fromWall(wallClock(parts), timeZone);

  function clockStart(reading: WallClockReading, timeZone: string): number {
    const at = zonedToEpoch(reading, timeZone);
    if (timeZone === "UTC" || !Number.isFinite(at)) return at;
    const wall = wallClock(reading);
    if (at + zoneOffset(at, timeZone) === wall) return at;
    // Skipped: read with the offset before the change, `at` is past it, and
    // a day earlier the clock read less. The change is the first instant
    // between whose reading is not below.
    let low = at - 86_400_000;
    let high = at;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (middle + zoneOffset(middle, timeZone) >= wall) high = middle;
      else low = middle;
    }
    return high;
  }

  const fromWall = (wall: number, timeZone: string): number => {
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

  const moveWall = (wall: number, amount: number, unit: "day" | "month"): number => {
    if (unit === "day") return wall + amount * 86_400_000;
    const date = new Date(wall);
    const months = date.getUTCFullYear() * 12 + date.getUTCMonth() + amount;
    const year = Math.floor(months / 12);
    const month = months - year * 12 + 1;
    date.setUTCFullYear(year, month - 1, Math.min(date.getUTCDate(), daysIn(year, month)));
    return date.getTime();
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

  /** Whether the calendar has a reading's day and time: no 13th month, no February 30th, no 25 o'clock. */
  const onCalendar = (reading: Required<WallClockReading>): boolean =>
    reading.month >= 1 &&
    reading.month <= 12 &&
    reading.day >= 1 &&
    reading.day <= daysIn(reading.year, reading.month) &&
    reading.hour <= 23 &&
    reading.minute <= 59 &&
    reading.second <= 59;

  /** `count` digits of `text` from `at` as a number, or NaN where one is not a digit. */
  const digitsAt = (text: string, at: number, count: number): number => {
    let value = 0;
    for (let index = at; index < at + count; index++) {
      const digit = text.charCodeAt(index) - 48;
      if (digit < 0 || digit > 9) return Number.NaN;
      value = value * 10 + digit;
    }
    return value;
  };

  /**
   * What `wallClock` gives for a reading as SQL writes one, `YYYY-MM-DD
   * HH:MM:SS.sss` (or with `T`, or without the fraction), read without the
   * general grammar and without a `Date`: it is what SQLite hands over for
   * each row. Null for a day or time the calendar does not have, undefined
   * for any other text.
   */
  const sqlWall = (text: string): number | null | undefined => {
    const fraction = text.length === 23;
    if (text.length !== 19 && !fraction) return undefined;
    const between = text.charCodeAt(10);
    if (
      text.charCodeAt(4) !== 45 ||
      text.charCodeAt(7) !== 45 ||
      (between !== 32 && between !== 84) ||
      text.charCodeAt(13) !== 58 ||
      text.charCodeAt(16) !== 58 ||
      (fraction && text.charCodeAt(19) !== 46)
    ) {
      return undefined;
    }
    const year = digitsAt(text, 0, 4);
    const month = digitsAt(text, 5, 2);
    const day = digitsAt(text, 8, 2);
    const hour = digitsAt(text, 11, 2);
    const minute = digitsAt(text, 14, 2);
    const second = digitsAt(text, 17, 2);
    const millisecond = fraction ? digitsAt(text, 20, 3) : 0;
    if (Number.isNaN(year + month + day + hour + minute + second + millisecond)) return undefined;
    if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
    if (day > 28 && day > daysIn(year, month)) return null;
    // Years are counted from March, so a leap day ends one: whole years, then the days of their
    // months. January and February of 0000 are of the year -1, whose leap day (0000-02-29) the
    // floors count, as they do any other year's: cut toward zero, they would miss it.
    const from = month > 2 ? year : year - 1;
    const years =
      from * 365 + Math.floor(from / 4) - Math.floor(from / 100) + Math.floor(from / 400);
    const months = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5);
    const days = years + months + day - 719_469;
    return days * 86_400_000 + hour * HOUR + minute * 60_000 + second * 1000 + millisecond;
  };

  /**
   * The instant text in the grammar of `parseTime` names, or null when it is
   * not in the grammar or names a day or time the calendar does not have.
   */
  const parseMatch = (match: RegExpExecArray, timeZone: string): number | null => {
    const reading = {
      year: Number(match[1]),
      month: Number(match[2]),
      day: Number(match[3]),
      hour: Number(match[4] ?? 0),
      minute: Number(match[5] ?? 0),
      second: Number(match[6] ?? 0),
      millisecond: Number((match[7] ?? "0").padEnd(3, "0").slice(0, 3)),
    };
    if (!onCalendar(reading)) return null;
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
    const wall = sqlWall(text);
    if (wall !== undefined) return wall === null ? null : fromWall(wall, timeZone);
    const trimmed = text.trim();
    const day = DATE_ONLY.exec(trimmed);
    if (day) return parseMatch(day, timeZone);
    const time = DATE_TIME.exec(trimmed);
    return time ? parseMatch(time, timeZone) : null;
  };

  /** Text of an `iso-text` column: `parseTime`'s grammar with four-digit years from 0001, and nothing around it. */
  const ISO_TEXT = /^[0-9]{4}-/;
  /** The first instant of the year 1. */
  const YEAR_ONE = -62_135_596_800_000;

  const parseIsoText = (text: string, timeZone: string): number | null => {
    const wall = sqlWall(text);
    if (wall !== undefined) {
      return wall === null || wall < YEAR_ONE ? null : fromWall(wall, timeZone);
    }
    if (!ISO_TEXT.test(text) || text.startsWith("0000") || text.trim() !== text) return null;
    return parseTime(text, timeZone);
  };

  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

  /** Two digits of each number below 100. */
  const TWO_DIGITS = Array.from({ length: 100 }, (_, value) =>
    value < 10 ? `0${value}` : `${value}`,
  );

  /**
   * A clock's reading of `wall` milliseconds from 1970 in the years 0 to
   * 9999, as `formatLocal` writes it: the day found from the count of days
   * by the proleptic Gregorian calendar's cycles (400 years, 100, 4, and 1),
   * without a `Date`, since SQLite asks for one for each row.
   */
  const writeWall = (wall: number): string => {
    const days = Math.floor(wall / 86_400_000);
    let rest = wall - days * 86_400_000;
    // Days from 0000-03-01, so a leap day ends its year.
    const shifted = days + 719_468;
    const era = Math.floor(shifted / 146_097);
    const ofEra = shifted - era * 146_097;
    const yearOfEra = Math.floor(
      (ofEra -
        Math.floor(ofEra / 1460) +
        Math.floor(ofEra / 36_524) -
        Math.floor(ofEra / 146_096)) /
        365,
    );
    const ofYear =
      ofEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
    const fromMarch = Math.floor((5 * ofYear + 2) / 153);
    const day = ofYear - Math.floor((153 * fromMarch + 2) / 5) + 1;
    const month = fromMarch < 10 ? fromMarch + 3 : fromMarch - 9;
    const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
    const hour = Math.floor(rest / 3_600_000);
    rest -= hour * 3_600_000;
    const minute = Math.floor(rest / 60_000);
    rest -= minute * 60_000;
    const second = Math.floor(rest / 1000);
    const millisecond = rest - second * 1000;
    const two = (value: number) => TWO_DIGITS[value] as string;
    return `${two(Math.floor(year / 100))}${two(year % 100)}-${two(month)}-${two(day)}T${two(hour)}:${two(minute)}:${two(second)}.${millisecond < 10 ? "00" : millisecond < 100 ? "0" : ""}${millisecond}`;
  };

  const formatLocal = (epochMs: number, timeZone: string): string => {
    const wall = epochMs + zoneOffset(epochMs, timeZone);
    if (wall >= -62_167_219_200_000 && wall < 253_402_300_800_000) return writeWall(wall);
    const parts = zonedParts(epochMs, timeZone);
    return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}.${pad(parts.millisecond, 3)}`;
  };

  return {
    zonedParts,
    zoneOffset,
    zonedToEpoch,
    clockStart,
    fromWall,
    moveWall,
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
