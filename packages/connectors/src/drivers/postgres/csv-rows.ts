import { isUtf8 } from "node:buffer";
import { BATCH_BYTES, type ByteMeter, READ_SLACK, rowBytes } from "../../batch-bytes.ts";
import { csvRow, type FileColumn } from "../../file-text.ts";
import type { DriverValue } from "../../types.ts";
import { unreadable } from "./report.ts";

/**
 * What the text PostgreSQL sends for a type is in a CSV: a number the driver
 * reads as a JavaScript number, digits it keeps as text, a `t` or an `f`, or
 * text.
 */
export type CsvKind = "number" | "digits" | "boolean" | "text";

/** A column as it is written, and how its values are read where they cannot be copied. */
export interface CsvColumn {
  file: FileColumn;
  kind: CsvKind;
  parse: (value: string) => unknown;
}

/** A part's rows as a file's text, and the bytes they count as (`rowBytes`). */
export interface WrittenRows {
  text: string;
  rows: number;
  bytes: number;
}

/** The most bytes a row's values may take, their lengths included, for it to be written here. */
const ROW_BYTES = READ_SLACK / 8;
/** Written bytes are made text once there are this many, in one string: far fewer than a string a value. */
const FLUSH_BYTES = READ_SLACK / 2;
/**
 * Room for what is not yet text and one more row, written in less than three
 * times its bytes (`1e20`, eight with its length, takes 21 digits). With a
 * row that has not arrived whole (`RowGate`), it is `READ_SLACK`.
 */
const PIECE_BYTES = FLUSH_BYTES + 3 * ROW_BYTES;
/** Rows read as values before it is said whether most are. */
const TRIED_ROWS = 32;
/** The most digits a number may have for JavaScript to write them back as they are. */
const EXACT_DIGITS = 15;

/**
 * Writes the rows of a part of a read as a CSV's text from the bytes PostgreSQL sent, the
 * same text `csvRow` writes of their values. What needs no more than copying
 * is never made a value; a row with anything else (a quote, a formula, no
 * number where one belongs) is read as values and given to `csvRow`. The
 * bytes alone say which: servers that only speak as PostgreSQL send others.
 * What it writes counts in the run's `meter`, as its values would.
 */
export class CsvRows {
  readonly #columns: readonly CsvColumn[];
  readonly #meter: ByteMeter;
  #left: number;
  /** Where rows are written, made for the first, which many small files never come to: its first `#at` bytes are not yet text. */
  #piece: Buffer | null = null;
  #at = 0;
  /** Rows that could not be copied. */
  #read = 0;
  readonly #written: WrittenRows = { text: "", rows: 0, bytes: 0 };

  /** `maxRows`: how many rows the file still takes. */
  constructor(columns: readonly CsvColumn[], meter: ByteMeter, maxRows: number) {
    this.#columns = columns;
    this.#meter = meter;
    this.#left = maxRows;
  }

  /**
   * Whether it writes a row of `size` bytes, its values with their lengths:
   * not a long one, nor one that may pass a limit of the run's, which is for
   * the reader of the rows to say. Nor any more once they are a batch, whose
   * text is held whole, nor where it is of no use.
   */
  takes(size: number): boolean {
    // A byte of a value counts for six at most (a control character's escape), a value for 24 more.
    const most = 6 * size + 24 * this.#columns.length;
    return (
      this.#left > 0 &&
      size <= ROW_BYTES &&
      !this.useless &&
      this.#written.bytes < BATCH_BYTES &&
      this.#meter.fits(most)
    );
  }

  /** Whether most rows cannot be copied: tried first, they cost more than a reader of rows takes for them. */
  get useless(): boolean {
    return this.#read > TRIED_ROWS && 2 * this.#read > this.#written.rows;
  }

  /**
   * Writes a row it takes, whose values start at `from` and are `size` bytes.
   * Throws (`unreadable`) where they are not a value a column, to the byte:
   * no server sends that, and past the row are another's.
   */
  add(bytes: Buffer, from: number, size: number): void {
    let counted = this.#copy(bytes, from, size);
    if (counted === null) {
      const values = this.#values(bytes, from, size);
      counted = rowBytes(values);
      this.#read++;
      this.#flush();
      this.#written.text += csvRow(
        values,
        this.#columns.map(({ file }) => file),
      );
    }
    this.#left--;
    this.#meter.countWritten(counted);
    this.#written.rows++;
    this.#written.bytes += counted;
    if (this.#at >= FLUSH_BYTES) this.#flush();
  }

  /** The row's values, as the client would read them. */
  #values(bytes: Buffer, from: number, size: number): DriverValue[] {
    let at = from;
    let left = after(size, 4 * this.#columns.length);
    const values = this.#columns.map(({ parse }) => {
      const length = bytes.readInt32BE(at);
      left = after(left, length);
      at += 4 + Math.max(0, length);
      return length < 0 ? null : (parse(bytes.toString("utf8", at - length, at)) as DriverValue);
    });
    if (left > 0) throw unreadable();
    return values;
  }

  /** Copies a row's values, and returns what they count as; null, with nothing written, where one cannot be copied. */
  #copy(bytes: Buffer, from: number, size: number): number | null {
    this.#piece ??= Buffer.allocUnsafeSlow(PIECE_BYTES);
    const out = this.#piece;
    let at = this.#at;
    let i = from;
    let counted = 0;
    /** Bytes of the row the values from here on may be, their lengths apart. */
    let left = after(size, 4 * this.#columns.length);
    /** Every byte of text, one over another: past 0x7f where one is not ASCII. */
    let seen = 0;
    for (const { kind } of this.#columns) {
      if (i > from) out[at++] = 0x2c;
      const length = bytes.readInt32BE(i);
      left = after(left, length);
      i += 4;
      if (length < 0) {
        counted += 5;
        continue;
      }
      const end = i + length;
      const first = bytes[i] as number;
      if (kind === "boolean") {
        at += out.write(length === 1 && first === 0x74 ? "true" : "false", at, "latin1");
        i = end;
        counted += 6;
        continue;
      }
      counted += kind === "number" ? 24 : length + 3;
      if (kind === "text") {
        if (length > 0 && (first === 0x3d || first === 0x2b || first === 0x2d || first === 0x40))
          return null;
        for (; i < end; i++) {
          const byte = bytes[i] as number;
          // A quote or a comma is quoted; a backslash and a control character count for more than a byte.
          if (byte < 0x20 || byte === 0x22 || byte === 0x2c || byte === 0x5c) return null;
          seen |= byte;
          out[at++] = byte;
        }
        continue;
      }
      // A minus, digits, and a point at most: the rest is for `Number` or `csvRow` to read.
      const start = at;
      const digits = first === 0x2d ? i + 1 : i;
      let point = -1;
      if (digits > i) out[at++] = first;
      for (i = digits; i < end; i++) {
        const byte = bytes[i] as number;
        if (byte === 0x2e && point < 0) point = i;
        else if (byte < 0x30 || byte > 0x39) break;
        out[at++] = byte;
      }
      const plain = i === end && end > digits && point !== end - 1;
      if (kind === "digits") {
        if (!plain) return null;
      } else if (!plain || !isExact(bytes, digits, point, end)) {
        const value = Number(bytes.toString("latin1", end - length, end));
        if (!Number.isFinite(value)) return null;
        at = start + out.write(String(value), start, "latin1");
        i = end;
      }
    }
    if (left > 0) throw unreadable();
    // What is not UTF-8 is read as other characters, which count for more bytes than were sent.
    if (seen > 0x7f && !isUtf8(out.subarray(this.#at, at))) return null;
    out[at++] = 0x0d;
    out[at++] = 0x0a;
    this.#at = at;
    return counted;
  }

  #flush(): void {
    if (this.#piece !== null) this.#written.text += this.#piece.toString("utf8", 0, this.#at);
    this.#at = 0;
  }

  /** What was written, once the part has ended: it writes no more. */
  end(): WrittenRows {
    this.#flush();
    this.#left = 0;
    this.#piece = null;
    return this.#written;
  }
}

/** What is left of a row's `left` bytes after `length` of them, -1 for a missing value's none. */
function after(left: number, length: number): number {
  if (length > left || length < -1) throw unreadable();
  return length < 0 ? left : left - length;
}

/**
 * Whether JavaScript writes the digits from `from` to `end`, their point at
 * `point` (-1 for none), as they are: few enough, with no nought it would
 * leave out, and not so small that it writes an exponent.
 */
function isExact(bytes: Buffer, from: number, point: number, end: number): boolean {
  const whole = point < 0 ? end - from : point - from;
  if (end - from > (point < 0 ? EXACT_DIGITS : EXACT_DIGITS + 1) || whole === 0) return false;
  if (whole > 1 && bytes[from] === 0x30) return false;
  if (point < 0) return bytes[from] !== 0x30;
  if (bytes[end - 1] === 0x30) return false;
  if (bytes[from] !== 0x30) return true;
  let i = point + 1;
  while (bytes[i] === 0x30) i++;
  return i <= point + 6;
}
