import type { DriverValue } from "./types.ts";

/**
 * Bytes a run's batches hold. Every driver ends a batch at about
 * `BATCH_BYTES` as well as at its row count, and does not hand over a value
 * larger than the bytes the run may still read (`RunOptions.maxBytes`), so
 * one row of large values cannot fill memory before a limit is checked.
 * `collect` counts values the same way.
 */

/** About how many bytes one batch holds before a driver ends it. */
export const BATCH_BYTES = 4 * 1024 * 1024;

/**
 * How far past what a run may still read a driver may take in one row
 * before it knows the row's size: a read off the wire, a frame's header.
 * A row larger than the run's remaining budget plus this is not taken in.
 * So a driver holds at most `BATCH_BYTES` (the batch it builds), plus the
 * run's budget (`RunOptions.maxBytes`), plus this, plus a constant of its
 * own (a socket's read); the conformance suite measures it.
 */
export const READ_SLACK = 64 * 1024;

/**
 * The most bytes a value can take in a result as sent: its JSON text in
 * UTF-8, with the comma after it. Text is measured exactly (escapes and
 * multi-byte characters included); a number counts as the longest a double
 * is written (24); binary as the placeholder that stands in for it
 * (`binaryText`). This is the one measure of the byte limits: of a result as
 * encoded, each value counted in full. Held in memory, text takes two bytes
 * per UTF-16 unit, which is never more than twice this.
 *
 * Self-contained, so the SQLite worker thread runs the same code from its
 * source text: it refers to nothing outside its own body.
 */
export function valueBytes(value: DriverValue): number {
  if (value === null) return 5;
  switch (typeof value) {
    case "boolean":
      return 6;
    case "number":
      return 24;
    case "bigint":
      // Written as its digits, in quotes.
      return value.toString().length + 3;
    case "object":
      if ("oversize" in value) return value.oversize;
      // `<N bytes>` in quotes.
      return String(value.byteLength).length + 10;
    default:
      break;
  }
  const text = value;
  let bytes = 3;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x20) {
      // \n, \r, \t, \b, \f are two bytes; other control characters are \u00XX.
      bytes +=
        unit === 0x0a || unit === 0x0d || unit === 0x09 || unit === 0x08 || unit === 0x0c ? 2 : 6;
    } else if (unit === 0x22 || unit === 0x5c) {
      bytes += 2;
    } else if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // A pair is one character of four bytes.
        bytes += 4;
        i++;
      } else {
        // A lone surrogate is written as \uXXXX.
        bytes += 6;
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** The text a binary value is shown as. */
export function binaryText(byteLength: number): string {
  return `<${byteLength} bytes>`;
}

/**
 * Counts what a run hands over against its budget and the batch size. A
 * driver calls `begin` for each batch and `add` for each row.
 */
export class ByteMeter {
  #remaining: number;
  readonly #row: number;
  #batch = 0;

  /**
   * `maxBytes`: what the run may read in all; `maxRowBytes`: what one row
   * may hold (`RunOptions.maxRowBytes`). Each is unlimited when undefined.
   */
  constructor(maxBytes: number | undefined, maxRowBytes?: number | undefined) {
    this.#remaining = maxBytes ?? Number.POSITIVE_INFINITY;
    this.#row = maxRowBytes ?? Number.POSITIVE_INFINITY;
  }

  /** Starts a new batch. */
  begin(): void {
    this.#batch = 0;
  }

  /**
   * Counts a row, putting an `OversizeValue` in place of each value larger
   * than what remains of the run's bytes or of the row's. Returns whether the batch may take another row after
   * it: false once it is full, or once a value was too large (the reader
   * stops there, so nothing after it is needed).
   */
  add(row: DriverValue[]): boolean {
    let more = true;
    // What this row may still hold.
    let left = Math.min(this.#remaining, this.#row);
    for (let c = 0; c < row.length; c++) {
      const bytes = valueBytes(row[c] ?? null);
      if (bytes > left) {
        row[c] = { oversize: bytes };
        more = false;
        continue;
      }
      left -= bytes;
      this.#remaining -= bytes;
      this.#batch += bytes;
    }
    return more && this.#batch < BATCH_BYTES;
  }

  /** Whether a value of `bytes` would fit what remains, in a row of its own. */
  fits(bytes: number): boolean {
    return bytes <= Math.min(this.#remaining, this.#row);
  }

  /**
   * The most bytes of one row a reader may take in now, as the engine
   * sends it: what remains, or what one row may hold if that is less, plus
   * `READ_SLACK`. A row past it is not read.
   */
  get rowLimit(): number {
    return Math.min(this.#remaining, this.#row) + READ_SLACK;
  }

  /** About how many bytes the batch holds so far. */
  get batchBytes(): number {
    return this.#batch;
  }
}
