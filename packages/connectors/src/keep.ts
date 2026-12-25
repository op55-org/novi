import { setImmediate as nextTurn } from "node:timers/promises";
import {
  type BaseType,
  type ColumnDecoding,
  NoviError,
  RESULT_READERS,
  type TransferCheck,
  withoutEndZeroes,
  zonedParts,
  zonedToEpoch,
} from "@novi/core";
import { binaryText, valueBytes } from "./batch-bytes.ts";
import { takeIn } from "./collect.ts";
import type { RunRoom } from "./room.ts";
import { stoppedError } from "./run-control.ts";
import type { DriverValue, RunHandle } from "./types.ts";

/**
 * Keeping an input of a question over several data sources: its rows as
 * the driver handed them over, made exact text (or a double, or true or
 * false) column by column, never through a result's encodings, which cut
 * times to the millisecond and numbers to a double. The rules for reading
 * a value are `collect`'s, so what a person sees of a value passed through
 * is what a question of one source shows; only what is kept is finer.
 *
 * | Column | Kept as |
 * | --- | --- |
 * | Whole number | Its digits |
 * | Decimal | Its digits in decimal notation, without an exponent |
 * | Double | The double; one that is not finite is missing, as everywhere |
 * | True or false | `true` or `false` |
 * | Date | `YYYY-MM-DD` |
 * | Date and time, an instant | `YYYY-MM-DD HH:MM:SS.ffffff+00`, in UTC |
 * | Date and time on a clock | `YYYY-MM-DD HH:MM:SS.ffffff`, as the clock reads |
 * | Time of day | `HH:MM:SS.ffffff` |
 * | Anything else | Its text |
 *
 * A time is floored to the microsecond, and the column says whether any of
 * its values had a digit finer than that (`finer`). A value that cannot
 * be read as its column's type is missing, and the column says so
 * (`lossy`), as `collect` does. A date, a date and time, or a time of day
 * written in the type's form but off the calendar (a 13th month, 30
 * February, an hour of 25, a 60th second; a time of day may be 24:00:00
 * exactly) is refused: the type cannot hold it, and an engine given it
 * would refuse it quoting the value, or move it to another day. The
 * refusal names the column (`KeepOptions.labels`), never the value.
 */

/** A value kept for combining. */
export type KeptValue = string | number | boolean | null;

/** A column of an input, kept. */
export interface KeptColumn {
  /** As the engine reported it. */
  name: string;
  databaseType: string;
  baseType: BaseType;
  /** How a date or a date and time reads, as the statement promised (`ColumnDecoding.time`). */
  time?: ColumnDecoding["time"] | undefined;
  values: KeptValue[];
  /** Whether some time had a digit finer than a microsecond, floored away. */
  finer: boolean;
  /** Whether some value could not be read as the column's type, and is missing. */
  lossy: boolean;
  /** Only present if all values passed this check before their conversion. */
  transferCheck?: string;
  /** The stored form all present values share, when the check names one. */
  spelling?: string;
  /** No row had a value, readable or not: the column shows nothing of the form its values take. */
  empty?: true;
}

/**
 * Why reading an input ended. Only `all` is an input to combine: the others
 * say the input is over a limit, and the question is refused, never
 * answered from part of an input.
 *
 * | Value | Means |
 * | --- | --- |
 * | `all` | Every row the statement returns was read. |
 * | `rows` | A row past `maxRows` arrived, or the driver ended them as cut by rows. |
 * | `bytes` | `maxBytes` ran out, a value was larger than what remained, or the driver ended them as cut by bytes. |
 * | `cap` | `take` refused a batch: the run's inputs together passed the cap. |
 */
export type KeptEnd = "all" | "rows" | "bytes" | "cap";

/** An input's rows, kept. */
export interface Kept {
  columns: KeptColumn[];
  rowCount: number;
  ended: KeptEnd;
  /**
   * The bytes of its values: each counted at the larger of its bytes as
   * sent, as `collect` counts a result's (`valueBytes`), and what it costs
   * held (`heldBytes`). What the values hold in memory is about this, and
   * at most twice it.
   */
  bytes: number;
}

/**
 * What a kept value costs held, in bytes, as V8 holds it on a 64-bit heap:
 * its place in its column's array (8), and for a string its header (16)
 * and its characters at one byte each, rounded up to 8. A string with a
 * character past Latin-1 holds two bytes a character, so at most twice
 * this; a double held apart from its array costs 16 more, as many as
 * `valueBytes` counts for one. Measured against what the process gains
 * for a million kept values: digits 32 counted against 35 held, text of 20
 * characters 48 against 55, of 200 characters 224 against 227.
 */
export function heldBytes(value: KeptValue): number {
  if (typeof value === "string") return 24 + Math.ceil(value.length / 8) * 8;
  return typeof value === "number" ? 24 : 8;
}

export interface KeepOptions {
  /**
   * The most rows an input may have (⌊cap ÷ its columns⌋); one more ends
   * reading as `rows`. Run the statement with a row limit one more than
   * this, so the engine stops there.
   */
  maxRows: number;
  /**
   * The most bytes to keep; past them reading stops, as at `maxRows`. Run
   * the statement with `transportBytes` of these options, so its driver
   * does not end the rows short of them.
   */
  maxBytes: number;
  /** What the compiler promises of each column, in order. */
  decodings: readonly ColumnDecoding[];
  transferChecks?: Readonly<Record<string, TransferCheck>> | undefined;
  /** Each column as a person reads it, in order, for a refusal; the engine's name where absent. */
  labels?: readonly string[] | undefined;
  /** The zones the statement ran in: readings on a clock are on these. */
  zones: { report: string; source: string };
  /**
   * Told of each batch's rows before they are kept; false stops reading
   * (the run's inputs together passed the cap).
   */
  take?: ((rows: number) => boolean) | undefined;
  signal?: AbortSignal | undefined;
  /** As `Date.now()` milliseconds. */
  deadline?: number | undefined;
  /** As `HoldOptions.room`. */
  room?: RunRoom | undefined;
}

/** The check a decoding names, where the source's dialect has it. */
function checkOf(
  checks: KeepOptions["transferChecks"],
  name: string | undefined,
): TransferCheck | undefined {
  return name && checks && Object.hasOwn(checks, name) ? checks[name] : undefined;
}

/**
 * The most a driver may read for an input kept under `options`
 * (`RunOptions.maxBytes`): the person's limit, and apart from it what the
 * checks' own markers can add (`TransferCheck.marker`) in the rows the
 * statement may return. A driver counts what arrives, markers and all, so
 * it is the bound on memory; `keep` charges each text without its marker,
 * so it is what holds the input to the person's limit. Rows a driver cuts
 * at this bound are past the person's limit without their markers too.
 */
export function transportBytes(
  options: Pick<KeepOptions, "maxRows" | "maxBytes" | "decodings" | "transferChecks">,
): number {
  let marked = 0;
  for (const { transferCheck } of options.decodings) {
    marked += checkOf(options.transferChecks, transferCheck)?.marker?.bytes ?? 0;
  }
  // The statement is asked for one row more than is kept.
  return options.maxBytes + marked * (options.maxRows + 1);
}

/** Reads a run's rows into kept columns, and always releases the handle. */
export async function keep(handle: RunHandle, options: KeepOptions): Promise<Kept> {
  const { columns } = handle;
  if (options.decodings.length !== columns.length) {
    await handle.batches[Symbol.asyncIterator]()
      .return?.()
      .catch(() => undefined);
    throw new NoviError(
      "internal",
      `The statement returned ${columns.length} columns where ${options.decodings.length} were expected.`,
    );
  }
  const keepers = columns.map(
    (column, index) =>
      new Keeper(
        column.name,
        column.databaseType,
        options.decodings[index],
        options.zones,
        options.labels?.[index] ?? column.name,
        options.transferChecks,
      ),
  );
  return readColumns(handle, keepers, options);
}

/** What `holdRows` is held to. */
export interface HoldOptions {
  /** The most rows to hold; one more ends reading as `rows`. */
  maxRows: number;
  /** The most bytes to hold, counted as `Kept.bytes` is; past them reading ends as `bytes`. */
  maxBytes: number;
  signal?: AbortSignal | undefined;
  /** As `Date.now()` milliseconds. */
  deadline?: number | undefined;
  /**
   * The run's room, where rows are counted as they are taken in, as
   * `collect` counts them (`CollectOptions.room`), by what `Kept.bytes`
   * counts for them; a batch it cannot take ends reading as `bytes`.
   */
  room?: RunRoom | undefined;
}

/**
 * Holds a run's rows as `keep` holds an input, a column at a time and
 * counted alike (`Kept.bytes`), each value as the driver handed it over
 * and not read as its column's type: a whole number handed over as a
 * `bigint` is held as its digits, and binary as the text that stands for
 * it (`binaryText`), so a value costs held what `heldBytes` counts. For an
 * answer written as it was sent: a combined download's file, held whole
 * before its first byte. Always releases the handle.
 */
export async function holdRows(handle: RunHandle, options: HoldOptions): Promise<Kept> {
  const readers = handle.columns.map((column) => new AsSent(column));
  return readColumns(handle, readers, options);
}

/** One column's reader for `readColumns`. */
interface ColumnReader {
  /** Its texts arrive with a marker of Novi's (`TransferCheck.marker`), and are kept without it. */
  readonly marked?: boolean;
  /** A value as it is kept; undefined where it cannot be read as the column's type. */
  read(value: DriverValue): KeptValue | undefined;
  add(kept: KeptValue | undefined): void;
  finish(): KeptColumn;
}

/** A column held as the driver handed its values over (`holdRows`). */
class AsSent implements ColumnReader {
  readonly #column: { name: string; databaseType: string; baseType: BaseType };
  readonly #values: KeptValue[] = [];

  constructor(column: { name: string; databaseType: string; baseType: BaseType }) {
    this.#column = column;
  }

  read(value: DriverValue): KeptValue {
    if (value === null || typeof value === "string" || typeof value === "number") return value;
    if (typeof value === "boolean") return value;
    if (typeof value === "bigint") return value.toString();
    return "byteLength" in value ? binaryText(value.byteLength) : null;
  }

  add(kept: KeptValue | undefined): void {
    this.#values.push(kept ?? null);
  }

  finish(): KeptColumn {
    const { name, databaseType, baseType } = this.#column;
    return { name, databaseType, baseType, values: this.#values, finer: false, lossy: false };
  }
}

/**
 * Reads a run's rows a column at a time through `readers`, within the rows,
 * bytes, time, and cap `options` set, and always releases the handle.
 */
async function readColumns(
  handle: RunHandle,
  readers: readonly ColumnReader[],
  options: HoldOptions & Pick<KeepOptions, "take">,
): Promise<Kept> {
  const iterator = handle.batches[Symbol.asyncIterator]();
  const keepers = readers;
  let rowCount = 0;
  let bytes = 0;
  let ended: KeptEnd | undefined;
  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        const end = next.value;
        ended = end === undefined || end.complete ? "all" : end.cut === "bytes" ? "bytes" : "rows";
        break;
      }
      const rows = next.value;
      if (rows.length === 0) continue;
      if (options.take !== undefined && !options.take(rows.length)) {
        ended = "cap";
        break;
      }
      // The batch's rows as kept, and their bytes, up to where the rows end.
      const taken: (KeptValue | undefined)[][] = [];
      let batchBytes = 0;
      batch: for (const row of rows) {
        if (rowCount + taken.length >= options.maxRows) {
          ended = "rows";
          break;
        }
        let rowBytes = 0;
        const values: (KeptValue | undefined)[] = [];
        for (let c = 0; c < keepers.length; c++) {
          const value = row[c] ?? null;
          if (value !== null && typeof value === "object" && "oversize" in value) {
            ended = "bytes";
            break batch;
          }
          const reader = keepers[c] as ColumnReader;
          const kept = reader.read(value);
          values.push(kept);
          const charged = reader.marked && typeof kept === "string" ? kept : value;
          rowBytes += Math.max(valueBytes(charged), heldBytes(kept ?? null));
        }
        if (bytes + batchBytes + rowBytes > options.maxBytes) {
          ended = "bytes";
          break;
        }
        batchBytes += rowBytes;
        taken.push(values);
      }
      // Counted before the turn below, in which the driver may read ahead into the room.
      if (!takeIn(options.room, batchBytes)) {
        taken.length = 0;
        batchBytes = 0;
        ended = "bytes";
      }
      await nextTurn();
      if (options.signal?.aborted) throw stoppedError("cancelled");
      if (options.deadline !== undefined && Date.now() >= options.deadline) {
        throw stoppedError("timeout");
      }
      for (const values of taken) {
        for (let c = 0; c < keepers.length; c++) keepers[c]?.add(values[c]);
      }
      rowCount += taken.length;
      bytes += batchBytes;
      if (ended !== undefined) break;
    }
  } finally {
    if (ended !== "all") await iterator.return?.().catch(() => undefined);
  }
  return { columns: keepers.map((keeper) => keeper.finish()), rowCount, ended, bytes };
}

/** Text longer than this is not read as a time or a number. */
const MAX_VALUE_TEXT = 1000;
/** Epoch milliseconds a `Date` holds; anything further is an engine's infinity. */
const { EPOCH_LIMIT } = RESULT_READERS;
const WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)$/i;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?$/;
const TIME_OF_DAY = /^(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?$/;
const INTEGER = /^[+-]?\d+$/;
const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

/** A reading of a clock, to the microsecond. */
interface Reading {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Microseconds into the second. */
  micros: number;
}

const pad = (value: number, width: number) => String(value).padStart(width, "0");

/** Whether a reading is on the calendar: a real day of its month, an hour of 0 to 23, a second of 0 to 59. */
function onCalendar(reading: Reading): boolean {
  if (reading.month < 1 || reading.month > 12 || reading.day < 1) return false;
  // The day before the first of the next month is the last of this one, in any year.
  const last = new Date(0);
  last.setUTCFullYear(reading.year, reading.month, 0);
  return (
    reading.day <= last.getUTCDate() &&
    reading.hour <= 23 &&
    reading.minute <= 59 &&
    reading.second <= 59
  );
}

/** The refusal of a value off the calendar, naming its column and never the value. */
function offCalendar(label: string, kind: string): NoviError {
  return new NoviError(
    "query-failed",
    `${label} holds a value that is no ${kind}: a month, a day, or an hour past its last. Correct it at its data source, or filter it out, to combine it with other data.`,
  );
}

/** `YYYY-MM-DD HH:MM:SS.ffffff`: years 1 to 9999 only. */
function readingText(reading: Reading): string {
  return `${pad(reading.year, 4)}-${pad(reading.month, 2)}-${pad(reading.day, 2)} ${pad(reading.hour, 2)}:${pad(reading.minute, 2)}:${pad(reading.second, 2)}.${pad(reading.micros, 6)}`;
}

/** The reading of `epochMs` (plus `micros` past its millisecond) on a zone's clock. */
function readingAt(epochMs: number, micros: number, zone: string): Reading {
  const parts = zonedParts(epochMs, zone);
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
    micros: parts.millisecond * 1000 + micros,
  };
}

/** The instant a UTC reading stands for, in epoch milliseconds, for any year. */
function utcEpoch(reading: Reading): number {
  const date = new Date(0);
  date.setUTCFullYear(reading.year, reading.month - 1, reading.day);
  date.setUTCHours(reading.hour, reading.minute, reading.second, Math.floor(reading.micros / 1000));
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

/** Microseconds of a fraction's digits, floored, and whether a finer digit was dropped. */
function fraction(digits: string | undefined): { micros: number; finer: boolean } {
  const text = digits ?? "";
  return {
    micros: Number(text.padEnd(6, "0").slice(0, 6)),
    finer: /[1-9]/.test(text.slice(6)),
  };
}

/** A number's digits in plain decimal notation, without an exponent; undefined where it is none. */
export function plainDecimal(text: string): string | undefined {
  const match = DECIMAL.exec(text.trim());
  if (match === null) return undefined;
  const [, sign = "", whole = "", part = "", power = "0"] = match;
  if (whole === "" && part === "") return undefined;
  const shift = Number(power);
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > 400) return undefined;
  const all = `${whole}${part}`;
  // Where the point falls in `all`, its digits padded with zeros to reach it.
  const at = whole.length + shift;
  const padded = at <= 0 ? `${"0".repeat(1 - at)}${all}` : all.padEnd(at, "0");
  const cut = Math.max(at, 1);
  const head = padded.slice(0, cut).replace(/^0+(?=\d)/, "") || "0";
  const tail = withoutEndZeroes(padded.slice(cut));
  const body = tail === "" ? head : `${head}.${tail}`;
  return sign === "-" && /[1-9]/.test(body) ? `-${body}` : body;
}

/** One column's values, read as its type and kept. */
class Keeper implements ColumnReader {
  readonly #name: string;
  readonly #databaseType: string;
  readonly #baseType: BaseType;
  readonly #time: ColumnDecoding["time"];
  readonly #zones: { report: string; source: string };
  readonly #label: string;
  readonly #values: KeptValue[] = [];
  #finer = false;
  #lossy = false;
  #empty = true;
  #spelling: string | undefined;
  readonly marked: boolean;
  readonly #check: TransferCheck | undefined;
  readonly #checkName: string | undefined;

  constructor(
    name: string,
    databaseType: string,
    decoding: ColumnDecoding | undefined,
    zones: { report: string; source: string },
    label: string,
    checks: Readonly<Record<string, TransferCheck>> | undefined,
  ) {
    this.#checkName = decoding?.transferCheck;
    this.#check = checkOf(checks, this.#checkName);
    this.marked = this.#check?.marker !== undefined;
    this.#name = name;
    this.#label = label;
    this.#databaseType = databaseType;
    this.#baseType = decoding?.baseType ?? "unknown";
    this.#time =
      decoding?.time ??
      (this.#baseType === "date" ? "date" : this.#baseType === "datetime" ? "instant" : undefined);
    this.#zones = zones;
  }

  /** A value as it is kept; undefined where it cannot be read as the column's type. */
  read(value: DriverValue): KeptValue | undefined {
    if (value === null) return null;
    this.#empty = false;
    if (this.#check) {
      const checked = this.#check.accepts(value, this.#zones.source);
      if (!checked) return;
      if (checked !== true) {
        if (this.#spelling !== undefined && this.#spelling !== checked.spelling) return;
        this.#spelling = checked.spelling;
        value = checked.value;
      }
      if (typeof value === "string" && this.#check.marker) {
        value = this.#check.marker.remove(value);
      }
    }
    const kept = this.#read(value);
    // A non-null key can still be lost in conversion, for instance a
    // reading outside the calendar supported by the combining engine.
    return kept === null && this.#check ? undefined : kept;
  }

  /** Adds a value `read` gave; one it could not read is missing, and the column says so. */
  add(kept: KeptValue | undefined): void {
    if (kept === undefined) {
      this.#lossy = true;
      this.#values.push(null);
    } else {
      this.#values.push(kept);
    }
  }

  /** The value kept; undefined where it cannot be read as the column's type; null where it is no value. */
  #read(value: Exclude<DriverValue, null>): KeptValue | undefined {
    // Binary travels as its placeholder text, as `collect` shows it; in any other type it is unreadable.
    if (typeof value === "object") {
      return "byteLength" in value &&
        (this.#baseType === "binary" || this.#baseType === "string" || this.#baseType === "unknown")
        ? binaryText(value.byteLength)
        : undefined;
    }
    switch (this.#baseType) {
      case "integer": {
        if (typeof value === "bigint") return value.toString();
        if (typeof value === "number") {
          return Number.isInteger(value) ? BigInt(value).toString() : undefined;
        }
        const text = typeof value === "string" ? value.trim() : "";
        return INTEGER.test(text) && text.length <= MAX_VALUE_TEXT
          ? text.replace(/^\+/, "")
          : undefined;
      }
      case "decimal": {
        if (typeof value === "number")
          return Number.isFinite(value) ? plainDecimal(String(value)) : null;
        if (typeof value === "bigint") return value.toString();
        if (typeof value !== "string" || value.length > MAX_VALUE_TEXT) return undefined;
        if (/^[+-]?(inf|infinity|nan)$/i.test(value.trim())) return null;
        return plainDecimal(value);
      }
      case "float": {
        if (typeof value === "number") return Number.isFinite(value) ? value : null;
        if (typeof value !== "string") return undefined;
        const text = value.trim();
        if (/^[+-]?(inf|infinity|nan)$/i.test(text)) return null;
        const number = Number(text);
        return text !== "" && Number.isFinite(number) ? number : undefined;
      }
      case "boolean":
        return RESULT_READERS.flag(value);
      case "date":
      case "datetime":
        return this.#readTime(value);
      case "time": {
        const text = String(value).trim();
        const match = TIME_OF_DAY.exec(text);
        if (match === null) return undefined;
        const [hour, minute, second] = [match[1], match[2], match[3]].map(Number) as [
          number,
          number,
          number,
        ];
        const midnight =
          hour === 24 && minute === 0 && second === 0 && !/[1-9]/.test(match[4] ?? "");
        if (!midnight && (hour > 23 || minute > 59 || second > 59)) {
          throw offCalendar(this.#label, "time of day");
        }
        const { micros, finer } = fraction(match[4]);
        if (finer) this.#finer = true;
        return `${match[1]}:${match[2]}:${match[3]}.${pad(micros, 6)}`;
      }
      default:
        return typeof value === "string" ? value : String(value);
    }
  }

  #readTime(value: string | number | bigint | boolean): KeptValue | undefined {
    const mode = this.#time ?? "instant";
    const zone = mode === "report-local" ? this.#zones.report : this.#zones.source;
    if (typeof value === "boolean") return undefined;
    if (typeof value === "number" || typeof value === "bigint") {
      const epoch = Number(value);
      if (!Number.isFinite(epoch) || Math.abs(epoch) > EPOCH_LIMIT) return null;
      // A number is an instant, or a reading on the column's clock as milliseconds (`collect`).
      const reading = readingAt(Math.floor(epoch), 0, "UTC");
      return this.#written(reading, mode === "instant" || mode === "date" ? "utc" : "clock");
    }
    const text = value.trim();
    if (text.length > MAX_VALUE_TEXT) return undefined;
    if (/^[+-]?infinity$/i.test(text)) return null;
    const zoned = WITH_OFFSET.exec(text);
    if (zoned !== null) {
      const reading = this.#readingOf(zoned);
      const epoch = utcEpoch(reading) - offsetMs(zoned[8] ?? "z");
      if (!Number.isFinite(epoch) || Math.abs(epoch) > EPOCH_LIMIT) return null;
      const micros = reading.micros % 1000;
      if (mode === "date") return this.#written({ ...reading }, "date");
      // An instant: in UTC; on a clock: as the column's zone reads it.
      return mode === "instant"
        ? this.#written(readingAt(epoch, micros, "UTC"), "utc")
        : this.#written(readingAt(epoch, micros, zone), "clock");
    }
    const local = LOCAL.exec(text);
    if (local !== null) {
      const reading = this.#readingOf(local);
      if (mode === "date") return this.#written(reading, "date");
      // Text without an offset is UTC for an instant (`collect`), a reading on a clock otherwise.
      return this.#written(reading, mode === "instant" ? "utc" : "clock");
    }
    return undefined;
  }

  /** The reading a matched text writes; refused where it is off the calendar. */
  #readingOf(match: RegExpExecArray): Reading {
    const { micros, finer } = fraction(match[7]);
    const reading = {
      year: Number(match[1]),
      month: Number(match[2]),
      day: Number(match[3]),
      hour: Number(match[4] ?? 0),
      minute: Number(match[5] ?? 0),
      second: Number(match[6] ?? 0),
      micros,
    };
    if (!onCalendar(reading)) {
      throw offCalendar(this.#label, this.#baseType === "date" ? "date" : "date and time");
    }
    if (finer) this.#finer = true;
    return reading;
  }

  /** A reading as the kept text for the column; missing outside years 1 to 9999. */
  #written(reading: Reading, as: "utc" | "clock" | "date"): KeptValue | undefined {
    if (reading.year < 1 || reading.year > 9999) return undefined;
    if (as === "date") return readingText(reading).slice(0, 10);
    const text = readingText(reading);
    return as === "utc" ? `${text}+00` : text;
  }

  finish(): KeptColumn {
    return {
      name: this.#name,
      databaseType: this.#databaseType,
      baseType: this.#baseType,
      ...(this.#time !== undefined ? { time: this.#time } : {}),
      values: this.#values,
      finer: this.#finer,
      lossy: this.#lossy,
      ...(this.#spelling !== undefined && !this.#lossy ? { spelling: this.#spelling } : {}),
      ...(this.#empty ? { empty: true as const } : {}),
      ...(this.#check && this.#checkName && !this.#lossy ? { transferCheck: this.#checkName } : {}),
    };
  }
}

/** The instant a kept reading on a zone's clock stands for, as collect reads one: for a column only passed on. */
export function keptInstant(reading: string, zone: string): string | null {
  const match = LOCAL.exec(reading);
  if (match === null) return null;
  const { micros } = fraction(match[7]);
  const epoch = zonedToEpoch(
    {
      year: Number(match[1]),
      month: Number(match[2]),
      day: Number(match[3]),
      hour: Number(match[4] ?? 0),
      minute: Number(match[5] ?? 0),
      second: Number(match[6] ?? 0),
      millisecond: Math.floor(micros / 1000),
    },
    zone,
  );
  if (!Number.isFinite(epoch) || Math.abs(epoch) > EPOCH_LIMIT) return null;
  const at = readingAt(epoch, micros % 1000, "UTC");
  return at.year < 1 || at.year > 9999 ? null : `${readingText(at)}+00`;
}
