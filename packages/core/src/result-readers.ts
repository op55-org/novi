import type { ColumnDecoding } from "./result.ts";
import type { ZoneClock } from "./zone-clock.ts";

/** Shared by the result collector and the SQL readers. The factory travels
 * as source to SQLite workers, so it depends only on built-ins. */
export function resultReaders() {
  const MAX_NUMBER_TEXT = 400;
  const EPOCH_LIMIT = 8.64e15;
  const INTEGER_TEXT = /^[+-]?\d+$/;
  const NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  const yes = new Set(["true", "t", "1", "yes", "y", "on"]);
  const no = new Set(["false", "f", "0", "no", "n", "off"]);
  function numberText(value: string): string | null {
    if (value.length > MAX_NUMBER_TEXT + 64) return null;
    const text = value.trim();
    return text.length > MAX_NUMBER_TEXT ? null : text;
  }
  function flag(value: unknown): boolean | undefined {
    if (typeof value === "boolean") return value;
    if (typeof value === "number" || typeof value === "bigint") return value !== 0 && value !== 0n;
    if (typeof value !== "string") return;
    const text = value.trim().toLowerCase();
    if (yes.has(text)) return true;
    if (no.has(text)) return false;
  }
  /**
   * How a temporal column's values are read:
   *
   * | Mode | Numbers | Text with an offset | Text without one |
   * | --- | --- | --- | --- |
   * | `instant` | epoch ms | that instant | read as UTC |
   * | `report-local` | wall-clock ms, on the report zone's clock | that instant | on the report zone's clock |
   * | `source-local` | wall-clock ms, on the source zone's clock | that instant | on the source zone's clock |
   * | `date` | the UTC calendar day of epoch ms | the day as written | the day as written |
   * | `auto` (a `datetime` column without a decoding) | epoch ms | that instant | on the source zone's clock |
   *
   * A date always becomes its midnight in the report zone.
   */
  type TimeMode = NonNullable<ColumnDecoding["time"]> | "auto";

  const WITH_OFFSET =
    /^([+-]?\d{4,7})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)(\s+\(?bc\)?)?$/i;
  const LOCAL =
    /^([+-]?\d{4,7})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(\s+\(?bc\)?)?$/i;
  const INFINITE_TEXT = /^[+-]?infinity$/i;
  /** Text longer than this is not read as a time. */
  const MAX_TIME_TEXT = 100;

  interface WallClock {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
    millisecond: number;
  }

  function wallClockOf(match: RegExpExecArray, bcGroup: number): WallClock {
    const year = Number(match[1]);
    return {
      // Engines write 1 BC as year 1 BC; on the proleptic calendar that is year 0.
      year: match[bcGroup] === undefined ? year : 1 - year,
      month: Number(match[2]),
      day: Number(match[3]),
      hour: Number(match[4] ?? 0),
      minute: Number(match[5] ?? 0),
      second: Number(match[6] ?? 0),
      millisecond: Number((match[7] ?? "0").padEnd(3, "0").slice(0, 3)),
    };
  }

  function offsetMs(text: string): number {
    if (text.toLowerCase() === "z") return 0;
    const sign = text.startsWith("-") ? -1 : 1;
    const digits = text.slice(1).replaceAll(":", "");
    const hours = Number(digits.slice(0, 2));
    const minutes = Number(digits.slice(2, 4) || 0);
    const seconds = Number(digits.slice(4, 6) || 0);
    return sign * ((hours * 60 + minutes) * 60 + seconds) * 1000;
  }

  /** A value that could not be read as a time, or an engine's infinity. */
  type Unreadable = "bad" | "non-finite";

  function readTime(
    value: unknown,
    mode: TimeMode,
    zone: string,
    clock: Pick<ZoneClock, "clockStart" | "zonedToEpoch" | "zonedParts">,
  ): number | Unreadable {
    let reading: WallClock;
    if (typeof value === "number" || typeof value === "bigint") {
      const epoch = Number(value);
      if (!Number.isFinite(epoch) || Math.abs(epoch) > EPOCH_LIMIT) return "non-finite";
      if (mode === "instant" || mode === "auto") return epoch;
      reading = clock.zonedParts(epoch, "UTC");
    } else if (typeof value === "string") {
      if (value.length > MAX_TIME_TEXT) return "bad";
      // The era can follow either the day or the time.
      const text = value.trim().replace(/ \(BC\) (\d{2}:.*)$/i, " $1 BC");
      if (INFINITE_TEXT.test(text)) return "non-finite";
      const withOffset = WITH_OFFSET.exec(text);
      const match = withOffset ?? LOCAL.exec(text);
      if (!match) return "bad";
      reading = wallClockOf(match, withOffset ? 9 : 8);
      if (withOffset && mode !== "date")
        return checkedEpoch(clock.zonedToEpoch(reading, "UTC") - offsetMs(withOffset[8] ?? "z"));
    } else return "bad";
    switch (mode) {
      case "date":
        return checkedEpoch(
          clock.clockStart({ year: reading.year, month: reading.month, day: reading.day }, zone),
        );
      case "instant":
        return checkedEpoch(clock.zonedToEpoch(reading, "UTC"));
      // A computed bucket starts at the first instant at or after its reading.
      case "report-local":
        return checkedEpoch(clock.clockStart(reading, zone));
      default:
        return checkedEpoch(clock.zonedToEpoch(reading, zone));
    }
  }
  function checkedEpoch(value: number): number | Unreadable {
    return Math.abs(value) <= EPOCH_LIMIT ? value : "non-finite";
  }
  return { MAX_NUMBER_TEXT, EPOCH_LIMIT, INTEGER_TEXT, NUMBER_TEXT, numberText, flag, readTime };
}
/** The limits and parsers used when a result column is read. */
export const RESULT_READERS = resultReaders();
