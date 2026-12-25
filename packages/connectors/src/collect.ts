import { setImmediate as nextTurn } from "node:timers/promises";
import {
  type BaseType,
  type ColumnData,
  type ColumnDecoding,
  type ColumnEncoding,
  clockStart,
  NoviError,
  zonedParts,
  zonedToEpoch,
} from "@novi/core";
import { binaryText, valueBytes } from "./batch-bytes.ts";
import { plainDecimal } from "./keep.ts";
import type { RunRoom } from "./room.ts";
import { stoppedError } from "./run-control.ts";
import type { DriverValue, RunColumn, RunHandle } from "./types.ts";

/**
 * `collect` turns what a driver hands over into the columnar parts of a
 * result. It is the one place that does arithmetic on times and large
 * numbers, so every engine's values arrive alike.
 */

export interface CollectOptions {
  /** Stop after this many rows and mark the result truncated. */
  maxRows: number;
  /**
   * Stop before the values would pass this many bytes, and mark the result
   * truncated. Bytes of the result as sent, each value counted in full as
   * JSON in UTF-8 (`valueBytes`, and `Builder.grow` for one written longer
   * than it was handed over); what is held in memory meanwhile is at most
   * about twice that.
   */
  maxBytes: number;
  /** The report time zone: dates become its midnights, and truncated buckets are read on its clock. */
  timeZone: string;
  /** The data source's zone, which dates and times stored without one are read in. */
  sourceTimeZone: string;
  /**
   * What the compiler promises about each column, for statements Novi wrote,
   * in the columns' order. Without them, the driver's reported types decide.
   */
  decodings?: readonly ColumnDecoding[] | undefined;
  /** Aborted when the run is cancelled: reading stops with `query-cancelled`. */
  signal?: AbortSignal | undefined;
  /** When the run's time is up, as `Date.now()` milliseconds: reading stops with `query-timeout`. */
  deadline?: number | undefined;
  /**
   * The run's room (`RunRoom`, the one its driver was given): each batch's
   * rows are counted in it as they are taken in, in place of what the
   * driver counted for them. Nothing is counted without it.
   */
  room?: RunRoom | undefined;
}

/**
 * Counts `bytes` of rows in hand in `room`, where there is one: at once,
 * or not at all, and then the rows end there, as at a value too large
 * (the room keeps why, for whoever ran the statement).
 */
export function takeIn(room: RunRoom | undefined, bytes: number): boolean {
  return room === undefined || bytes === 0 || room.take(bytes);
}

/** One column of a collected result: what it is, and its values in their encoding. */
export interface CollectedColumn {
  /** As the engine reported it. */
  name: string;
  databaseType: string;
  /** The compiler's base type when a decoding was given, else the driver's. */
  baseType: BaseType;
  encoding: ColumnEncoding;
  data: ColumnData;
  /**
   * Set when a value could not be held exactly: a number with more digits
   * than a double holds, or a value that did not fit the column's type (text
   * in a numeric column, which then reads as missing).
   */
  lossy?: true;
  /**
   * Set when a value that is not finite became null: a number that is not one, is infinite, or is
   * past the largest double, an engine's infinite date, and a date or time outside the epoch
   * milliseconds a result holds.
   */
  nonFinite?: true;
}

/** The columnar parts of a result, ready for a `ResultSet`. */
export interface Collected {
  columns: CollectedColumn[];
  rowCount: number;
  /**
   * Whether the rows were cut short: by `maxRows` or `maxBytes`, or by the
   * driver, which ended them without the engine saying it reached the end.
   */
  truncated: boolean;
  /** The bytes of its values, as `maxBytes` counts them. */
  bytes: number;
}

/**
 * Reads a run's rows into columns. It stops at `maxRows` or `maxBytes` and
 * marks the result truncated, as it does when the driver says the rows were
 * cut (`RunEnd`), and always releases the handle: when the rows run out,
 * when it stops early, and when reading fails. Between batches it
 * checks the run's signal and deadline, and lets the event loop turn, so a
 * large result read from a fast source starves neither heartbeats nor
 * cancellation. Each batch's rows are counted in the run's room as they
 * are taken in (`room`).
 */
export async function collect(handle: RunHandle, options: CollectOptions): Promise<Collected> {
  const { columns } = handle;
  const decodings = options.decodings;
  if (decodings !== undefined && decodings.length !== columns.length) {
    const iterator = handle.batches[Symbol.asyncIterator]();
    await iterator.return?.().catch(() => undefined);
    throw new NoviError(
      "internal",
      `The statement returned ${columns.length} columns where ${decodings.length} were expected.`,
    );
  }
  const zones: Zones = { report: options.timeZone, source: options.sourceTimeZone };
  const builders = columns.map((column, index) =>
    makeBuilder(column, decodings?.[index], zones, options.maxRows),
  );
  let rowCount = 0;
  let bytes = 0;
  let truncated = false;
  let finished = false;
  const iterator = handle.batches[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        finished = true;
        // Only an end the driver says is complete is one.
        if (next.value?.complete !== true) truncated = true;
        break;
      }
      const rows = next.value;
      // The rows of the batch that are taken in, and their bytes; past them the rows end.
      let taken = 0;
      let batchBytes = 0;
      let ends = false;
      for (const row of rows) {
        if (rowCount + taken >= options.maxRows) {
          ends = true;
          break;
        }
        // Counted as collected: binary as its placeholder; a value the driver
        // did not hand over because it was too large ends the rows here.
        let rowBytes = 0;
        let oversize = false;
        for (let c = 0; c < builders.length; c++) {
          const value = row[c] ?? null;
          if (isOversize(value)) oversize = true;
          const size = valueBytes(value);
          rowBytes += size + (builders[c]?.grow?.(value, size) ?? 0);
        }
        if (oversize || bytes + batchBytes + rowBytes > options.maxBytes) {
          ends = true;
          break;
        }
        batchBytes += rowBytes;
        taken++;
      }
      // Counted before the turn below, in which the driver may read ahead into the room.
      if (!takeIn(options.room, batchBytes)) {
        taken = 0;
        batchBytes = 0;
        ends = true;
      }
      await nextTurn();
      if (options.signal?.aborted) throw stoppedError("cancelled");
      if (options.deadline !== undefined && Date.now() >= options.deadline) {
        throw stoppedError("timeout");
      }
      for (let r = 0; r < taken; r++) {
        const row = rows[r] as DriverValue[];
        for (let c = 0; c < builders.length; c++) builders[c]?.add(row[c] ?? null);
      }
      rowCount += taken;
      bytes += batchBytes;
      if (ends) {
        truncated = true;
        break;
      }
    }
  } finally {
    if (!finished) await iterator.return?.().catch(() => undefined);
  }
  return {
    columns: builders.map((builder) => builder.finish(rowCount)),
    rowCount,
    truncated,
    bytes,
  };
}

const isOversize = (value: DriverValue): boolean =>
  typeof value === "object" && value !== null && "oversize" in value;

interface Zones {
  report: string;
  source: string;
}

interface Builder {
  /**
   * The bytes `value` brings to the column as it goes out beyond the `counted` ones it was
   * handed over as (`valueBytes`), for a column that may write its values longer. Called once
   * for each value, in the rows' order, before its row is added; no row follows one not added.
   */
  grow?(value: DriverValue, counted: number): number;
  add(value: DriverValue): void;
  finish(rowCount: number): CollectedColumn;
}

function makeBuilder(
  column: RunColumn,
  decoding: ColumnDecoding | undefined,
  zones: Zones,
  maxRows: number,
): Builder {
  const baseType = decoding?.baseType ?? column.baseType;
  const head = { name: column.name, databaseType: column.databaseType, baseType };
  const time = decoding?.time;
  if (time !== undefined) return new TimeBuilder(head, time, zones);
  switch (baseType) {
    case "integer":
      return new IntegerBuilder(head);
    case "float":
    case "decimal":
      return new NumberBuilder(head, baseType);
    case "boolean":
      return new BooleanBuilder(head);
    case "date":
      return new TimeBuilder(head, "date", zones);
    case "datetime":
      return new TimeBuilder(head, "auto", zones);
    default:
      return new TextBuilder(head, maxRows);
  }
}

type Head = Pick<CollectedColumn, "name" | "databaseType" | "baseType">;

function flags(lossy: boolean, nonFinite: boolean): Pick<CollectedColumn, "lossy" | "nonFinite"> {
  const out: Pick<CollectedColumn, "lossy" | "nonFinite"> = {};
  if (lossy) out.lossy = true;
  if (nonFinite) out.nonFinite = true;
  return out;
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** 2^53: integers up to this size are held exactly by a double. */
const EXACT_LIMIT = 2 ** 53;
const EXACT_LIMIT_BIG = 2n ** 53n;
/**
 * Text longer than this is not read as a number at all: no engine writes a
 * number that long, and reading one would cost time in proportion to its
 * length for nothing.
 */
const MAX_NUMBER_TEXT = 400;
// Each pattern can match a given text in one way only, so a long string of
// digits that does not match fails in time in proportion to its length.
const INTEGER_TEXT = /^[+-]?\d+$/;
const NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const NON_FINITE_TEXT = /^[+-]?(nan|inf|infinity)$/i;

/** The trimmed text of a number, or null when it is too long to be one. */
function numberText(value: string): string | null {
  if (value.length > MAX_NUMBER_TEXT + 64) return null;
  const text = value.trim();
  return text.length > MAX_NUMBER_TEXT ? null : text;
}

/**
 * An integer column. Values go out as doubles, unless one is past 2^53: then
 * the whole column goes out as digits (`string`), because such columns hold
 * identifiers, which must not change.
 */
class IntegerBuilder implements Builder {
  #numbers: (number | null)[] | null = [];
  #digits: (string | null)[] | null = null;
  #lossy = false;
  #nonFinite = false;
  #head: Head;
  /** Whether one of the values counted (`grow`) makes the column digits. */
  #countedDigits = false;
  /** What the values counted before that one would grow by as digits. */
  #growth = 0;

  constructor(head: Head) {
    this.#head = head;
  }

  /**
   * A double can take hundreds of digits (`1e308`, `1e-300`), which count
   * once the column is digits: those before the value that makes it so
   * count with it.
   */
  grow(value: DriverValue, counted: number): number {
    const read = value === null ? null : readWhole(value);
    // A whole number handed over as one is counted as no less than its digits.
    const growth =
      typeof value !== "string" && Number.isInteger(read)
        ? 0
        : Math.max(0, valueBytes(digitsOf(read)) - counted);
    if (this.#countedDigits) return growth;
    this.#growth += growth;
    if (typeof read !== "string") return 0;
    this.#countedDigits = true;
    return this.#growth;
  }

  add(value: DriverValue): void {
    let read = value === null ? null : readWhole(value);
    if (read === null) {
      if (value !== null) this.#lossy = true;
    } else if (typeof read === "string") {
      // Past 2^53 a double may already have lost digits on its way here.
      if (typeof value === "number") this.#lossy = true;
    } else if (!Number.isFinite(read)) {
      this.#nonFinite = true;
      read = null;
    }
    this.#push(read);
  }

  #push(value: number | string | null): void {
    if (typeof value === "string" && this.#digits === null) {
      this.#digits = (this.#numbers ?? []).map(digitsOf);
      this.#numbers = null;
    }
    if (this.#digits !== null) this.#digits.push(digitsOf(value));
    else if (typeof value !== "string") this.#numbers?.push(value);
  }

  finish(): CollectedColumn {
    if (this.#digits !== null) {
      return {
        ...this.#head,
        encoding: "string",
        data: this.#digits,
        ...flags(this.#lossy, this.#nonFinite),
      };
    }
    return {
      ...this.#head,
      encoding: "f64",
      data: this.#numbers ?? [],
      ...flags(this.#lossy, this.#nonFinite),
    };
  }
}

/**
 * A value of an integer column: a double, or the digits of a whole number
 * past 2^53. One that is not finite stands for a number no double holds
 * and for what an engine writes as not a number; null for a value that
 * cannot be read as a number.
 */
function readWhole(value: Exclude<DriverValue, null>): number | string | null {
  if (typeof value === "bigint") return wholeOf(value);
  if (typeof value === "number") {
    return Math.abs(value) <= EXACT_LIMIT || !Number.isFinite(value)
      ? value
      : BigInt(value).toString();
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "string") return null;
  const text = numberText(value);
  if (text === null) return namesPastRange(value) ? Number.POSITIVE_INFINITY : null;
  if (INTEGER_TEXT.test(text)) return wholeOf(BigInt(text));
  // With a point or an exponent it is a double as written, past 2^53 too.
  if (NUMBER_TEXT.test(text)) return Number(text);
  return NON_FINITE_TEXT.test(text) ? Number.NaN : null;
}

/** A whole number as a double up to 2^53, and as its digits past it; past the largest double, infinite. */
function wholeOf(value: bigint): number | string {
  const number = Number(value);
  if (value <= EXACT_LIMIT_BIG && value >= -EXACT_LIMIT_BIG) return number;
  return Number.isFinite(number) ? value.toString() : number;
}

/**
 * A value of an integer column as the digits a column of them holds:
 * without an exponent, which nothing that reads such a column takes.
 */
function digitsOf(value: number | string | null): string | null {
  if (typeof value !== "number") return value;
  if (Number.isInteger(value)) return BigInt(value).toString();
  return plainDecimal(String(value)) ?? null;
}

/**
 * Whether text too long to be read (`numberText`) names a number past the
 * largest double: PostgreSQL writes each of the thousand digits of `1e999`.
 * Takes time in proportion to the text's length, as counting its bytes does.
 */
function namesPastRange(value: string): boolean {
  const text = value.trim();
  return NUMBER_TEXT.test(text) && !Number.isFinite(Number(text));
}

/** A float or decimal column, as doubles; `lossy` when a decimal had more digits than a double holds. */
class NumberBuilder implements Builder {
  #values: (number | null)[] = [];
  #lossy = false;
  #nonFinite = false;
  #head: Head;
  #decimal: boolean;

  constructor(head: Head, type: "float" | "decimal") {
    this.#head = head;
    this.#decimal = type === "decimal";
  }

  add(value: DriverValue): void {
    if (value === null) {
      this.#values.push(null);
      return;
    }
    let number: number | null = null;
    if (typeof value === "number") {
      number = value;
    } else if (typeof value === "bigint") {
      number = Number(value);
      if (value > EXACT_LIMIT_BIG || value < -EXACT_LIMIT_BIG) {
        // Past the largest double it is an infinity, which `BigInt` refuses.
        if (Number.isFinite(number) && BigInt(number) !== value) this.#lossy = true;
      }
    } else if (typeof value === "boolean") {
      number = value ? 1 : 0;
    } else if (typeof value === "string") {
      const text = numberText(value);
      if (text === null) {
        if (namesPastRange(value)) number = Number.POSITIVE_INFINITY;
      } else if (NUMBER_TEXT.test(text)) {
        number = Number(text);
        if (this.#decimal || INTEGER_TEXT.test(text)) {
          if (Number.isFinite(number) && losesDigits(text, number)) this.#lossy = true;
        }
      } else if (NON_FINITE_TEXT.test(text)) {
        number = Number.NaN;
      }
    }
    if (number === null) {
      this.#lossy = true;
      this.#values.push(null);
    } else if (!Number.isFinite(number)) {
      this.#nonFinite = true;
      this.#values.push(null);
    } else {
      this.#values.push(number);
    }
  }

  finish(): CollectedColumn {
    return {
      ...this.#head,
      encoding: "f64",
      data: this.#values,
      ...flags(this.#lossy, this.#nonFinite),
    };
  }
}

/** A decimal's significant digits and the power of ten after them: `value = 0.digits × 10^exponent`. */
interface Decimal {
  negative: boolean;
  digits: string;
  exponent: number;
}

/** Reads decimal text (`-12.50`, `1.5e-7`) into its significant digits, without trailing or leading zeros. */
function readDecimal(text: string): Decimal {
  let body = text.trim();
  const negative = body.startsWith("-");
  if (body.startsWith("-") || body.startsWith("+")) body = body.slice(1);
  let exponent = 0;
  const e = body.search(/e/i);
  if (e >= 0) {
    exponent = Number(body.slice(e + 1));
    body = body.slice(0, e);
  }
  const point = body.indexOf(".");
  const whole = point < 0 ? body : body.slice(0, point);
  const fraction = point < 0 ? "" : body.slice(point + 1);
  let digits = whole + fraction;
  exponent += whole.length;
  let leading = 0;
  while (digits[leading] === "0") leading++;
  digits = digits.slice(leading);
  exponent -= leading;
  // Trailing zeros, found from the end: a pattern for them would retry from every zero.
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  digits = digits.slice(0, end);
  if (digits === "") return { negative: false, digits: "", exponent: 0 };
  return { negative, digits, exponent };
}

/**
 * Whether the double `value` read from `text` lost digits: true when the
 * shortest text that reads back as the same double names a different number.
 * Up to 15 significant digits always survive, so those skip the comparison.
 */
function losesDigits(text: string, value: number): boolean {
  const written = readDecimal(text);
  if (written.digits.length <= 15) return false;
  const held = readDecimal(String(value));
  return (
    written.digits !== held.digits ||
    written.exponent !== held.exponent ||
    (written.negative !== held.negative && written.digits !== "")
  );
}

// ---------------------------------------------------------------------------
// Booleans
// ---------------------------------------------------------------------------

const TRUE_TEXT = new Set(["true", "t", "1", "yes", "y", "on"]);
const FALSE_TEXT = new Set(["false", "f", "0", "no", "n", "off"]);

class BooleanBuilder implements Builder {
  #values: (boolean | null)[] = [];
  #lossy = false;
  #head: Head;

  constructor(head: Head) {
    this.#head = head;
  }

  add(value: DriverValue): void {
    if (value === null) {
      this.#values.push(null);
    } else if (typeof value === "boolean") {
      this.#values.push(value);
    } else if (typeof value === "number" || typeof value === "bigint") {
      this.#values.push(value !== 0 && value !== 0n);
    } else if (typeof value === "string" && TRUE_TEXT.has(value.trim().toLowerCase())) {
      this.#values.push(true);
    } else if (typeof value === "string" && FALSE_TEXT.has(value.trim().toLowerCase())) {
      this.#values.push(false);
    } else {
      this.#lossy = true;
      this.#values.push(null);
    }
  }

  finish(): CollectedColumn {
    return { ...this.#head, encoding: "bool", data: this.#values, ...flags(this.#lossy, false) };
  }
}

// ---------------------------------------------------------------------------
// Dates and times
// ---------------------------------------------------------------------------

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

/** Epoch milliseconds a `Date` can hold. */
const EPOCH_LIMIT = 8.64e15;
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

/** The instant a wall clock reads in UTC, valid for every year (unlike `Date.UTC` for years 0 to 99). */
function utcEpoch(clock: WallClock): number {
  const date = new Date(0);
  date.setUTCFullYear(clock.year, clock.month - 1, clock.day);
  date.setUTCHours(clock.hour, clock.minute, clock.second, clock.millisecond);
  return date.getTime();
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

class TimeBuilder implements Builder {
  #values: (number | null)[] = [];
  #lossy = false;
  #nonFinite = false;
  #head: Head;
  #mode: TimeMode;
  #zones: Zones;

  constructor(head: Head, mode: TimeMode, zones: Zones) {
    this.#head = head;
    this.#mode = mode;
    this.#zones = zones;
  }

  add(value: DriverValue): void {
    if (value === null) {
      this.#values.push(null);
      return;
    }
    const epoch = this.#read(value);
    if (epoch === "bad") {
      this.#lossy = true;
      this.#values.push(null);
    } else if (epoch === "non-finite" || !Number.isFinite(epoch) || Math.abs(epoch) > EPOCH_LIMIT) {
      // An engine's "infinity" (a row valid for ever) must not cost a person the whole answer.
      this.#nonFinite = true;
      this.#values.push(null);
    } else {
      this.#values.push(epoch);
    }
  }

  #read(value: DriverValue): number | Unreadable {
    if (typeof value === "bigint") return this.#readNumber(Number(value));
    if (typeof value === "number") return this.#readNumber(value);
    if (typeof value !== "string") return "bad";
    // No engine writes a time this long; it is not read as one.
    if (value.length > MAX_TIME_TEXT) return "bad";
    // DuckDB places the era next to the day and PostgreSQL after the time.
    const text = value.trim().replace(/ \(BC\) (\d{2}:.*)$/i, " $1 BC");
    if (INFINITE_TEXT.test(text)) return "non-finite";
    const withOffset = WITH_OFFSET.exec(text);
    if (withOffset) {
      const clock = wallClockOf(withOffset, 9);
      if (this.#mode === "date") return this.#midnight(clock);
      return utcEpoch(clock) - offsetMs(withOffset[8] ?? "z");
    }
    const local = LOCAL.exec(text);
    if (local) {
      const clock = wallClockOf(local, 8);
      if (this.#mode === "date") return this.#midnight(clock);
      return this.#onClock(clock);
    }
    return "bad";
  }

  #readNumber(epoch: number): number | Unreadable {
    if (!Number.isFinite(epoch)) return "non-finite";
    if (Math.abs(epoch) > EPOCH_LIMIT) return "non-finite";
    if (this.#mode === "instant" || this.#mode === "auto") return epoch;
    const parts = zonedParts(epoch, "UTC");
    if (this.#mode === "date")
      return this.#midnight({ ...parts, hour: 0, minute: 0, second: 0, millisecond: 0 });
    return this.#onClock(parts);
  }

  /** The instant the wall clock reads in the zone the mode names. */
  #onClock(clock: WallClock): number {
    switch (this.#mode) {
      case "instant":
        return utcEpoch(clock);
      case "report-local":
        // A reading Novi computed; a bucket's first reading stands for the
        // bucket's first moment, which `clockStart` gives for any reading.
        return clockStart(clock, this.#zones.report);
      default:
        return zonedToEpoch(clock, this.#zones.source);
    }
  }

  #midnight(clock: WallClock): number {
    return clockStart({ year: clock.year, month: clock.month, day: clock.day }, this.#zones.report);
  }

  finish(): CollectedColumn {
    return {
      ...this.#head,
      encoding: "epoch-ms",
      data: this.#values,
      ...flags(this.#lossy, this.#nonFinite),
    };
  }
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** Text, and everything else that travels as text: times of day, JSON, binary placeholders. */
function textOf(value: Exclude<DriverValue, null>): string {
  if (typeof value === "string") return value;
  if (typeof value === "object") return "byteLength" in value ? binaryText(value.byteLength) : "";
  return String(value);
}

/**
 * Text, as a dictionary while the distinct values are few (each repeated four
 * times on average, or more), else as plain strings. Once the distinct
 * values can no longer be few enough within `maxRows`, it stops building the
 * dictionary.
 */
class TextBuilder implements Builder {
  #codes: number[] | null = [];
  #dictionary: string[] = [];
  #index = new Map<string, number>();
  #strings: (string | null)[] | null = null;
  #head: Head;
  #maxRows: number;

  constructor(head: Head, maxRows: number) {
    this.#head = head;
    this.#maxRows = maxRows;
  }

  add(value: DriverValue): void {
    const text = value === null ? null : textOf(value);
    if (this.#strings !== null) {
      this.#strings.push(text);
      return;
    }
    if (text === null) {
      this.#codes?.push(-1);
      return;
    }
    let code = this.#index.get(text);
    if (code === undefined) {
      code = this.#dictionary.length;
      this.#dictionary.push(text);
      this.#index.set(text, code);
      if (this.#dictionary.length * 4 > this.#maxRows) {
        this.#codes?.push(code);
        this.#toStrings();
        return;
      }
    }
    this.#codes?.push(code);
  }

  #toStrings(): void {
    const dictionary = this.#dictionary;
    this.#strings = (this.#codes ?? []).map((code) =>
      code < 0 ? null : (dictionary[code] ?? null),
    );
    this.#codes = null;
    this.#dictionary = [];
    this.#index.clear();
  }

  finish(rowCount: number): CollectedColumn {
    if (this.#strings === null && (rowCount === 0 || this.#dictionary.length * 4 > rowCount)) {
      this.#toStrings();
    }
    if (this.#strings !== null) return { ...this.#head, encoding: "string", data: this.#strings };
    return {
      ...this.#head,
      encoding: "dict",
      data: { codes: this.#codes ?? [], dictionary: this.#dictionary },
    };
  }
}
