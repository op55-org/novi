import type { EventEmitter } from "node:events";
import { type ByteMeter, droppedRow, READ_SLACK, rowBytes } from "../../batch-bytes.ts";
import type { RunRoom } from "../../room.ts";
import type { DriverValue } from "../../types.ts";

/**
 * The most rows read ahead, whatever their bytes: a row costs the reader
 * more than its values' bytes, and small rows would otherwise pile up by
 * the hundred thousand within `READ_SLACK`.
 */
export const READ_AHEAD_ROWS = 8192;

/** What `RowQueue` stops and lets go on: the gate a statement's packets pass (`PacketGate`). */
export interface Pausable {
  pause(): void;
  resume(): void;
  /** Gives back what the packet passing was counted, before its row is. */
  settle(): void;
  /** Whether the next packet waits for room the run asked for. */
  readonly wantsRoom: boolean;
}

/**
 * A statement's rows as they arrive, converted and measured (`valueBytes`),
 * and counted in the run's room as they are (`RunRoom.take`). They are read
 * ahead of the driver by at most `READ_SLACK` bytes and `READ_AHEAD_ROWS`
 * rows, past either of which the gate stops the socket until the driver
 * takes rows; and only as far as the room has space, where a packet waits
 * at the server (`PacketGate`). A row the room cannot take at once is
 * dropped (`droppedRow`), its size kept, and the rows end with it: what
 * arrives after it is let go as it arrives.
 */
export class RowQueue {
  /** Rows read ahead, from `#head` on: taking one does not move the others. */
  #rows: ({ row: DriverValue[]; bytes: number } | undefined)[] = [];
  #head = 0;
  #bytes = 0;
  #ended = false;
  #error: unknown = null;
  #wake: (() => void) | null = null;
  readonly #gate: Pausable;
  readonly #room: RunRoom;
  #paused = false;
  /** Whether the rows ended before the server's answer did; nothing after is kept. */
  #cut = false;
  /** Whether a statement's answer is on the connection, not yet ended by the server. */
  #open = false;
  readonly #convert: (row: unknown) => DriverValue[];

  constructor(gate: Pausable, room: RunRoom, convert: (row: unknown) => DriverValue[]) {
    this.#gate = gate;
    this.#room = room;
    this.#convert = convert;
  }

  /** Takes the rows of `command`, a statement sent on the connection. */
  listen(command: EventEmitter): void {
    const gate = this.#gate;
    const room = this.#room;
    this.#open = true;
    command.on("result", (raw: unknown) => {
      // The packet it came in is counted until the row is.
      gate.settle();
      if (this.#cut) return;
      const row = this.#convert(raw);
      const bytes = rowBytes(row);
      if (!room.take(bytes)) {
        droppedRow(row, bytes);
        this.#end(row);
        return;
      }
      this.#rows.push({ row, bytes });
      this.#bytes += bytes;
      if (!this.#paused && (this.#bytes > READ_SLACK || this.length > READ_AHEAD_ROWS)) {
        this.#paused = true;
        gate.pause();
      }
      this.#notify();
    });
    command.on("end", () => {
      this.#open = false;
      this.#ended = true;
      this.#notify();
    });
    command.on("error", (error: unknown) => {
      this.#open = false;
      this.fail(error);
    });
  }

  /**
   * Whether the statement's answer is still on the connection: one read
   * only in part cannot be left there, so the connection is ended.
   */
  get open(): boolean {
    return this.#open;
  }

  /**
   * Ends the rows with `last`, a row not taken in (a dropped row, or one
   * standing for a row too long to read): the reader stops at it.
   */
  cut(last: DriverValue[]): void {
    if (!this.#cut) this.#end(last);
  }

  #end(last: DriverValue[]): void {
    this.#cut = true;
    this.#rows.push({ row: last, bytes: 0 });
    this.#ended = true;
    this.#notify();
  }

  /** Whether the next row waits for room, with none read ahead to take meanwhile. */
  get stalled(): boolean {
    return this.length === 0 && !this.#ended && this.#gate.wantsRoom;
  }

  /** Ends the rows with `error`: the next read rejects with it, and nothing after is kept. */
  fail(error: unknown): void {
    this.#cut = true;
    this.#error ??= error;
    this.#notify();
  }

  /** The next row; null once the statement's rows have ended. */
  async next(): Promise<DriverValue[] | null> {
    for (;;) {
      if (this.#error !== null) throw this.#error;
      const first = this.#rows[this.#head];
      if (first !== undefined) {
        this.#rows[this.#head++] = undefined;
        if (this.#head === this.#rows.length) {
          this.#rows = [];
          this.#head = 0;
        } else if (this.#head >= READ_AHEAD_ROWS) {
          this.#rows = this.#rows.slice(this.#head);
          this.#head = 0;
        }
        this.#bytes -= first.bytes;
        if (this.#paused && this.#bytes <= READ_SLACK && this.length <= READ_AHEAD_ROWS) {
          this.#paused = false;
          this.#gate.resume();
        }
        return first.row;
      }
      if (this.#ended) return null;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }

  /** Bytes of rows read ahead and not yet taken, as counted in the room. */
  get bytes(): number {
    return this.#bytes;
  }

  /** Rows read ahead and not yet taken. */
  get length(): number {
    return this.#rows.length - this.#head;
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }
}

/**
 * Up to `size` rows from the queue, and whether they ended. The batch also
 * ends at about `BATCH_BYTES`, or after a value too large for what the run
 * may still read (`ByteMeter`).
 */
export async function readRows(
  rows: RowQueue,
  size: number,
  meter: ByteMeter,
): Promise<{ rows: DriverValue[][]; done: boolean }> {
  const batch: DriverValue[][] = [];
  meter.begin();
  while (batch.length < size) {
    // The rows taken so far go on, so the room they hold can be given back while the next waits.
    if (batch.length > 0 && rows.stalled) break;
    const row = await rows.next();
    if (row === null) return { rows: batch, done: true };
    batch.push(row);
    if (!meter.add(row)) break;
  }
  return { rows: batch, done: false };
}
