/**
 * A zone's wall clock: the primitives `time.ts` builds its calendar
 * arithmetic on, and the two functions SQLite needs to compute in a zone.
 *
 * They are made by one factory, `zoneClock`, whose code uses nothing from
 * outside its own body but JavaScript's built-ins (`Date`, `Intl`, `Map`).
 * That lets a SQLite driver run the very same code in a worker thread, which
 * cannot import modules: it sends `zoneClockSource()` as text and registers
 * the `sqlite` functions it evaluates to on each connection. Keep it so:
 * no imports, helpers, or module-level values inside the factory.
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
  formatLocal(epochMs: number, timeZone: string): string;
  /** The functions SQLite calls; see `SQLITE_ZONE_FUNCTIONS`. */
  sqlite: {
    novi_to_zone(epochMs: unknown, zone: unknown): string | null;
    novi_from_zone(text: unknown, zone: unknown): number | null;
  };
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
      weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    };
  };

  /** The wall clock's reading as if it were UTC: an instant that many milliseconds from 1970. */
  const wallClock = (parts: WallClockReading): number =>
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour ?? 0,
      parts.minute ?? 0,
      parts.second ?? 0,
      parts.millisecond ?? 0,
    );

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

  const DATE_ONLY = /^(-?\d{4,6})-(\d{2})-(\d{2})$/;
  const LOCAL_DATE_TIME =
    /^(-?\d{4,6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

  const isDateOnly = (text: string): boolean => DATE_ONLY.test(text);

  const parseTime = (text: string, timeZone: string): number | null => {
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
    formatLocal,
    sqlite: {
      novi_to_zone(epochMs: unknown, zone: unknown): string | null {
        if (typeof epochMs !== "number" && typeof epochMs !== "bigint") return null;
        if (typeof zone !== "string") return null;
        return formatLocal(Number(epochMs), zone).replace("T", " ");
      },
      novi_from_zone(text: unknown, zone: unknown): number | null {
        if (typeof text !== "string" || typeof zone !== "string") return null;
        return parseTime(text, zone);
      },
    },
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

/**
 * The functions a SQLite connection needs when a report or source zone is
 * not UTC; `@novi/sql`'s SQLite dialect calls them in such zones. A driver
 * registers each with `database.function(name, { deterministic: true }, fn)`.
 *
 * - `novi_to_zone(epochMs, zone)`: the wall-clock time in `zone` at an
 *   instant, as `YYYY-MM-DD HH:MM:SS.sss` (`formatLocal`).
 * - `novi_from_zone(text, zone)`: the instant (epoch milliseconds) at which
 *   `zone`'s clock reads `text`; text with an offset is read as that
 *   instant (`parseTime`).
 *
 * Arguments of the wrong kind give null.
 */
export const SQLITE_ZONE_FUNCTIONS: ZoneClock["sqlite"] = zoneClock().sqlite;
