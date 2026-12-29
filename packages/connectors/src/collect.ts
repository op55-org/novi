import { setImmediate as nextTurn } from "node:timers/promises";
import {
  type BaseType,
  type ColumnDecoding,
  type ColumnEncoding,
  clockStart,
  NoviError,
  plainDecimal,
  RESULT_READERS,
  valueKind,
  zonedParts,
  zonedToEpoch,
} from "@novi/core";
import { binaryText, isOversize, valueBytes } from "./batch-bytes.ts";
import { type HeldData, ValuePacker } from "./held.ts";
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
  data: HeldData;
  /**
   * Set when a value could not be held exactly: a number with more digits
   * than a double holds, or a value that did not fit the column's type (text
   * in a numeric column, which then reads as missing).
   */
  lossy?: true;
  /**
   * Set beside `lossy` when a value could not be read as the column's type
   * and became null.
   */
  unread?: true;
  /**
   * Set when a value that is not finite became null: a number that is not one, is infinite, or is
   * past the largest double, an engine's infinite date, and a date or time outside the epoch
   * milliseconds a result holds.
   */
  nonFinite?: true;
  /**
   * Set where the kind was read from the values (`RunColumn.inferFromValues`):
   * how many there were, missing ones aside. From none, `baseType` says nothing.
   */
  inferredFrom?: number;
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
  const words: Words = { count: 0 };
  const builders = columns.map((column, index) =>
    makeBuilder(column, decodings?.[index], zones, options.maxRows, words),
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
        // Let go as it is taken: beside the next batch, only what the columns hold is in memory.
        rows[r] = NO_ROW;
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

const NO_ROW: DriverValue[] = [];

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
  words: Words,
): Builder {
  const baseType = decoding?.baseType ?? column.baseType;
  const head = { name: column.name, databaseType: column.databaseType, baseType };
  if (column.inferFromValues && !decoding) return new InferredBuilder(head, maxRows, words);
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
      return new TextBuilder(head, maxRows, words);
  }
}

type Head = Pick<CollectedColumn, "name" | "databaseType" | "baseType">;

function flags(
  lossy: boolean,
  unread: boolean,
  nonFinite: boolean,
): Pick<CollectedColumn, "lossy" | "unread" | "nonFinite"> {
  const out: Pick<CollectedColumn, "lossy" | "unread" | "nonFinite"> = {};
  if (lossy || unread) out.lossy = true;
  if (unread) out.unread = true;
  if (nonFinite) out.nonFinite = true;
  return out;
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** 2^53: integers up to this size are held exactly by a double. */
const EXACT_LIMIT = 2 ** 53;
const EXACT_LIMIT_BIG = 2n ** 53n;

// Start with the result's own number array. A column can switch to
// text only once. In particular, no earlier digit string is ever parsed
// as a number, even if every later value is numeric.
class InferredBuilder implements Builder {
  #head: Head;
  #maxRows: number;
  #words: Words;
  #kind: BaseType | null = null;
  #numbers: (number | null)[] = [];
  #text: TextBuilder | undefined;
  #nonFinite = false;
  #present = 0;

  constructor(head: Head, maxRows: number, words: Words) {
    this.#head = head;
    this.#maxRows = maxRows;
    this.#words = words;
  }

  add(value: DriverValue): void {
    if (value === null) {
      if (this.#text) this.#text.add(null);
      else this.#numbers.push(null);
      return;
    }
    this.#present++;
    const wide = typeof value === "bigint" && (value > EXACT_LIMIT_BIG || value < -EXACT_LIMIT_BIG);
    const kind = valueKind(value);
    if (this.#kind === null) this.#kind = kind;
    else if (this.#kind !== kind) {
      const numeric =
        (this.#kind === "integer" && kind === "float") ||
        (this.#kind === "float" && kind === "integer");
      // A wide integer and a fraction have no common exact numeric encoding.
      this.#kind = numeric && !this.#text && !wide ? "float" : "unknown";
    }
    if (!this.#text && (wide || (this.#kind !== "integer" && this.#kind !== "float"))) {
      this.#text = new TextBuilder(this.#head, wide ? 0 : this.#maxRows, this.#words);
      for (const prior of this.#numbers) this.#text.add(prior);
      this.#numbers = [];
    }
    if (this.#text) this.#text.add(value);
    else {
      const number = Number(value);
      if (!Number.isFinite(number)) this.#nonFinite = true;
      this.#numbers.push(number);
    }
  }

  finish(rowCount: number): CollectedColumn {
    this.#head.baseType = this.#kind ?? "unknown";
    const inferredFrom = this.#present;
    if (this.#text) return { ...this.#text.finish(rowCount), inferredFrom };
    if (this.#nonFinite) {
      for (const [index, n] of this.#numbers.entries())
        if (!Number.isFinite(n)) this.#numbers[index] = null;
    }
    return {
      ...this.#head,
      encoding: this.#kind ? "f64" : "string",
      data: this.#numbers,
      inferredFrom,
      ...flags(false, false, this.#nonFinite),
    };
  }
}

const { INTEGER_TEXT, NUMBER_TEXT, numberText } = RESULT_READERS;
const NON_FINITE_TEXT = /^[+-]?(nan|inf|infinity)$/i;

/**
 * An integer column. Values go out as doubles, unless one is past 2^53: then
 * the whole column goes out as digits (`string`), because such columns hold
 * identifiers, which must not change.
 */
class IntegerBuilder implements Builder {
  #numbers: (number | null)[] | null = [];
  #digits: ValuePacker<string | null> | null = null;
  #lossy = false;
  #unread = false;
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
      if (value !== null) this.#unread = true;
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
      this.#digits = new ValuePacker();
      for (const prior of this.#numbers ?? []) this.#digits.add(digitsOf(prior));
      this.#numbers = null;
    }
    if (this.#digits !== null) this.#digits.add(digitsOf(value));
    else if (typeof value !== "string") this.#numbers?.push(value);
  }

  finish(): CollectedColumn {
    if (this.#digits !== null) {
      return {
        ...this.#head,
        encoding: "string",
        data: this.#digits.finish(),
        ...flags(this.#lossy, this.#unread, this.#nonFinite),
      };
    }
    return {
      ...this.#head,
      encoding: "f64",
      data: this.#numbers ?? [],
      ...flags(this.#lossy, this.#unread, this.#nonFinite),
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
  #unread = false;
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
      this.#unread = true;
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
      ...flags(this.#lossy, this.#unread, this.#nonFinite),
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

class BooleanBuilder implements Builder {
  #values: (boolean | null)[] = [];
  #unread = false;
  #head: Head;

  constructor(head: Head) {
    this.#head = head;
  }

  add(value: DriverValue): void {
    const read = value === null ? null : RESULT_READERS.flag(value);
    if (read === undefined) this.#unread = true;
    this.#values.push(read ?? null);
  }

  finish(): CollectedColumn {
    return {
      ...this.#head,
      encoding: "bool",
      data: this.#values,
      ...flags(false, this.#unread, false),
    };
  }
}

// ---------------------------------------------------------------------------
// Dates and times
// ---------------------------------------------------------------------------

type TimeMode = NonNullable<ColumnDecoding["time"]> | "auto";
const resultClock = { clockStart, zonedParts, zonedToEpoch };

class TimeBuilder implements Builder {
  #values: (number | null)[] = [];
  #unread = false;
  #nonFinite = false;
  #head: Head;
  #mode: TimeMode;
  #zone: string;

  constructor(head: Head, mode: TimeMode, zones: Zones) {
    this.#head = head;
    this.#mode = mode;
    this.#zone = mode === "date" || mode === "report-local" ? zones.report : zones.source;
  }

  add(value: DriverValue): void {
    if (value === null) {
      this.#values.push(null);
      return;
    }
    const epoch = RESULT_READERS.readTime(value, this.#mode, this.#zone, resultClock);
    if (epoch === "bad") {
      this.#unread = true;
      this.#values.push(null);
    } else if (epoch === "non-finite") {
      // An engine's "infinity" (a row valid for ever) must not cost a person the whole answer.
      this.#nonFinite = true;
      this.#values.push(null);
    } else {
      this.#values.push(epoch);
    }
  }

  finish(): CollectedColumn {
    return {
      ...this.#head,
      encoding: "epoch-ms",
      data: this.#values,
      ...flags(false, this.#unread, this.#nonFinite),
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

/** The words in the dictionaries of an answer's columns together. */
interface Words {
  count: number;
}

/** Past this many words together, a column with more than `FEW_WORDS` makes its dictionary at the end. */
const MANY_WORDS = 50_000;
const FEW_WORDS = 64;

/**
 * Text, as a dictionary while the distinct values are few (each repeated four
 * times on average, or more), else as text (`ValuePacker`). Once the distinct
 * values can no longer be few enough within `maxRows`, it stops building the
 * dictionary. Dictionaries being built take far more memory than their
 * words, so in an answer of very many columns the larger ones are made once
 * the rows have ended, a column at a time.
 */
class TextBuilder implements Builder {
  #codes: ValuePacker<number> | null = new ValuePacker();
  #dictionary: string[] = [];
  #index = new Map<string, number>();
  #text: ValuePacker<string | null> | null = null;
  /** Whether the text may turn out to have few distinct values. */
  #undecided = false;
  #head: Head;
  #maxRows: number;
  #words: Words;

  constructor(head: Head, maxRows: number, words: Words) {
    this.#head = head;
    this.#maxRows = maxRows;
    this.#words = words;
  }

  add(value: DriverValue): void {
    const text = value === null ? null : textOf(value);
    if (this.#text !== null) {
      this.#text.add(text);
      return;
    }
    this.#codes?.add(text === null ? -1 : this.#codeOf(text));
    if (this.#dictionary.length * 4 > this.#maxRows) this.#toText();
    else if (this.#words.count > MANY_WORDS && this.#dictionary.length > FEW_WORDS) {
      this.#toText();
      this.#undecided = true;
    }
  }

  #codeOf(text: string): number {
    const known = this.#index.get(text);
    if (known !== undefined) return known;
    const code = this.#dictionary.length;
    this.#dictionary.push(text);
    this.#index.set(text, code);
    this.#words.count++;
    return code;
  }

  #toText(): void {
    const dictionary = this.#dictionary;
    this.#text = new ValuePacker();
    for (const codes of this.#codes?.each() ?? []) {
      for (const code of codes) this.#text.add(code < 0 ? null : (dictionary[code] ?? null));
    }
    this.#words.count -= dictionary.length;
    this.#codes = null;
    this.#dictionary = [];
    this.#index = new Map();
  }

  finish(rowCount: number): CollectedColumn {
    const isText = rowCount === 0 || this.#dictionary.length * 4 > rowCount;
    if (this.#text === null && isText) this.#toText();
    const dict =
      this.#codes !== null
        ? { codes: this.#codes.finish(), dictionary: this.#dictionary }
        : this.#undecided && this.#text !== null
          ? dictionaryOf(this.#text, rowCount)
          : null;
    if (dict !== null) return { ...this.#head, encoding: "dict", data: dict };
    return { ...this.#head, encoding: "string", data: this.#text?.finish() ?? [] };
  }
}

/** Text as a dictionary; null where its distinct values are not few among `rowCount`. */
function dictionaryOf(text: ValuePacker<string | null>, rowCount: number): HeldData | null {
  const codes = new ValuePacker<number>();
  const index = new Map<string, number>();
  for (const values of text.each()) {
    for (const value of values) {
      if (value !== null && !index.has(value)) {
        if ((index.size + 1) * 4 > rowCount) return null;
        index.set(value, index.size);
      }
      codes.add(value === null ? -1 : (index.get(value) ?? -1));
    }
  }
  return { codes: codes.finish(), dictionary: [...index.keys()] };
}
