import type { RunRoom } from "./room.ts";
import type { DriverValue } from "./types.ts";

/**
 * Bytes a run's batches hold. Every driver ends a batch at about
 * `BATCH_BYTES` as well as at its row count, and does not hand over a value
 * larger than the bytes the run may still read (`RunOptions.maxBytes`), so
 * one row of large values cannot fill memory before a limit is checked.
 * `collect` counts values the same way. What a driver takes in is counted
 * in its run's room (`room.ts`) in the same bytes.
 */

/** About how many bytes one batch holds before a driver ends it. */
export const BATCH_BYTES = 4 * 1024 * 1024;

/**
 * What a driver may hold of its own beyond what its run's room counts
 * (`RunRoom`): a read off the wire it has not decided on yet, a frame's
 * header. Past it, a driver holds only the head of a message that is not a
 * row (`MESSAGE_BYTES`) and one row its engine's library hands over whole
 * before it can be measured, until it is measured; what its client library
 * buffers beneath it is that library's. A row larger than what the run may
 * still read (`RunOptions.maxBytes`) plus this is not taken in. The
 * conformance suite checks both against a room that records what it was
 * asked.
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

/** Whether `value` is one not taken in (`OversizeValue`). */
export const isOversize = (value: DriverValue): boolean =>
  value !== null && typeof value === "object" && "oversize" in value;

/**
 * The bytes of `row` a driver counts for it, as `valueBytes` counts them:
 * a value it did not take in (an `OversizeValue`) counts nothing.
 */
export function rowBytes(row: readonly DriverValue[]): number {
  let bytes = 0;
  for (const value of row) {
    if (value !== null && typeof value === "object" && "oversize" in value) continue;
    bytes += valueBytes(value);
  }
  return bytes;
}

/** `rowBytes` of every row of a batch. */
export function batchBytes(rows: readonly (readonly DriverValue[])[]): number {
  let bytes = 0;
  for (const row of rows) bytes += rowBytes(row);
  return bytes;
}

/**
 * A row dropped for want of room, as it is handed over: an `OversizeValue`
 * of its size in its first value and of nothing in the rest, so the row
 * counts nothing (`rowBytes`). The rows end there.
 */
export function droppedRow(row: DriverValue[], bytes: number): void {
  for (let c = 0; c < row.length; c++) row[c] = { oversize: c === 0 ? bytes : 0 };
}

/**
 * Counts what a run hands over against its budget and the batch size. A
 * driver calls `begin` for each batch and `add` for each row. Given the
 * run's room, `add` also counts each row in it as it is taken in (a row in
 * hand: room at once, or the row is dropped), and a batch ends early where
 * the room has too little left for a row as large as the largest so far,
 * so the next waits for room before it is read.
 */
export class ByteMeter {
  #remaining: number;
  readonly #row: number;
  #batch = 0;
  readonly #room: RunRoom | null;
  /** The largest row taken in so far, in bytes. */
  #largest = 0;

  /**
   * `maxBytes`: what the run may read in all; `maxRowBytes`: what one row
   * may hold (`RunOptions.maxRowBytes`). Each is unlimited when undefined.
   * `room`: where rows are counted as they are added; none where the
   * driver counts them as it reads them in.
   */
  constructor(maxBytes: number | undefined, maxRowBytes?: number | undefined, room?: RunRoom) {
    this.#remaining = maxBytes ?? Number.POSITIVE_INFINITY;
    this.#row = maxRowBytes ?? Number.POSITIVE_INFINITY;
    this.#room = room ?? null;
  }

  /** Counts `bytes` of a row written as a file's text, which is handed over with a batch and not added to it. */
  countWritten(bytes: number): void {
    this.#remaining -= bytes;
  }

  /** Starts a new batch. */
  begin(): void {
    this.#batch = 0;
  }

  /**
   * Counts a row, putting an `OversizeValue` in place of each value larger
   * than what remains of the run's bytes or of the row's; with a room,
   * counts the row in it, or drops the row (`droppedRow`) where the room
   * cannot take it. Returns whether the batch may take another row after
   * it: false once it is full, once a value was too large or the row was
   * dropped (the reader stops there, so nothing after it is needed), or
   * once the room is too short for another row as large as the largest so
   * far.
   */
  add(row: DriverValue[], measured?: number): boolean {
    // Measured already (`rowBytes`), with nothing kept out, and within what remains and what a
    // row may hold whole: no value of it can pass either, so it is not measured again.
    if (
      measured !== undefined &&
      measured <= Math.min(this.#remaining, this.#row) &&
      !row.some(isOversize)
    ) {
      this.#remaining -= measured;
      return this.#counted(row, measured, true);
    }
    let more = true;
    let bytes = 0;
    // What this row may still hold.
    let left = Math.min(this.#remaining, this.#row);
    for (let c = 0; c < row.length; c++) {
      const value = row[c] ?? null;
      // One not taken in already (a row dropped, a value kept out) ends the batch.
      if (value !== null && typeof value === "object" && "oversize" in value) {
        more = false;
        continue;
      }
      const size = valueBytes(value);
      if (size > left) {
        row[c] = { oversize: size };
        more = false;
        continue;
      }
      left -= size;
      this.#remaining -= size;
      bytes += size;
    }
    return this.#counted(row, bytes, more);
  }

  /** Counts `bytes` of `row`, taken from what remains, in the batch and the room. */
  #counted(row: DriverValue[], bytes: number, more: boolean): boolean {
    if (this.#room !== null && bytes > 0 && !this.#room.take(bytes)) {
      this.#remaining += bytes;
      droppedRow(row, bytes);
      return false;
    }
    this.#batch += bytes;
    this.#largest = Math.max(this.#largest, bytes);
    return more && this.#batch < BATCH_BYTES && this.roomFor(this.#largest);
  }

  /** Whether the room has `bytes` left beyond what is taken; always without a room. */
  roomFor(bytes: number): boolean {
    return this.#room === null || this.#room.held - this.#room.taken >= bytes;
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
