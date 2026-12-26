import type { ByteMeter } from "../../batch-bytes.ts";
import type { RunRoom } from "../../room.ts";
import { COMPLETE, cutBy } from "../../run-control.ts";
import type { DriverValue, RunEnd } from "../../types.ts";

/** What gives a statement's rows, and stops before the next one when it is asked to. */
export interface RowSource {
  pause(): void;
  resume(): void;
}

/**
 * A statement's rows, a batch at a time. `tedious` hands each over whole,
 * and stops before the next as soon as it is paused: the rest waits in the
 * few reads it buffers, and past them at the server. So rows are taken only
 * while a batch is being read, each counted in the run's room as it is
 * (`ByteMeter`), and none are read ahead of their reader. Past the rows the
 * run may have (`most`) one more is looked at and not taken in: whether
 * there is one says whether the rows were cut.
 */
export class RowBatches {
  readonly #source: RowSource;
  readonly #meter: ByteMeter;
  readonly #room: RunRoom;
  readonly #size: number;
  /** The rows the run may still have. */
  #left: number;
  readonly #convert: (row: readonly unknown[]) => DriverValue[];
  #batch: DriverValue[][] = [];
  /** Whether the batch may take no more, so the source is paused. */
  #full = false;
  /** Whether the batch was handed over, so the next one's count begins with its read. */
  #handed = false;
  /** Whether a row was not taken in, so nothing after it is. */
  #cut = false;
  /** How the rows ended, once they have. */
  #end: RunEnd | null = null;
  #error: unknown = null;
  #wake: (() => void) | null = null;

  /**
   * `meter` counts in `room`, which it was made with. `size` is the most
   * rows of a batch, and `most` of the run.
   */
  constructor(
    source: RowSource,
    meter: ByteMeter,
    room: RunRoom,
    size: number,
    most: number,
    convert: (row: readonly unknown[]) => DriverValue[],
  ) {
    this.#source = source;
    this.#meter = meter;
    this.#room = room;
    this.#size = size;
    this.#left = most;
    this.#convert = convert;
    meter.begin();
  }

  /** Takes one row as it arrives. */
  add(values: readonly unknown[]): void {
    if (this.#cut || this.#end !== null || this.#error !== null) return;
    if (this.#left === 0) {
      this.#end = cutBy("rows");
      this.#source.pause();
      this.#notify();
      return;
    }
    let row: DriverValue[];
    try {
      row = this.#convert(values);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.#batch.push(row);
    this.#left--;
    if (this.#meter.add(row) && this.#batch.length < this.#size && this.#left > 0) return;
    this.#full = true;
    this.#source.pause();
    this.#notify();
  }

  /**
   * Ends the rows at one too long to take in, of `bytes` so far: `columns`
   * values stand for it, and the reader stops there.
   */
  cut(bytes: number, columns: number): void {
    if (this.#cut || this.#end !== null || this.#error !== null) return;
    this.#cut = true;
    this.#batch.push(
      Array.from({ length: Math.max(1, columns) }, (_, index) => ({
        oversize: index === 0 ? bytes : 0,
      })),
    );
    this.#full = true;
    this.#source.pause();
    this.#notify();
  }

  /** The server said there are no more rows. */
  end(): void {
    this.#end ??= COMPLETE;
    this.#notify();
  }

  /** The statement failed: the next read rejects with `error`, and the rows of the batch it ended are given back. */
  fail(error: unknown): void {
    if (this.#error !== null) return;
    this.#error = error;
    this.#notify();
  }

  /**
   * The next batch, and how the rows ended with it, or null where there may
   * be more. Its count is the meter's (`ByteMeter.batchBytes`) until the
   * read after it.
   */
  async read(): Promise<{ rows: DriverValue[][]; end: RunEnd | null }> {
    if (this.#handed) {
      this.#handed = false;
      this.#meter.begin();
    }
    for (;;) {
      if (this.#error !== null) {
        this.release();
        throw this.#error;
      }
      if (this.#full || this.#end !== null) break;
      // Paused between reads, once a batch has been handed over.
      this.#source.resume();
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
    const rows = this.#batch;
    this.#batch = [];
    this.#full = false;
    this.#handed = true;
    return { rows, end: this.#end };
  }

  /** Gives back the room of rows taken in and not handed over. */
  release(): void {
    if (this.#batch.length === 0) return;
    this.#room.take(-this.#meter.batchBytes);
    this.#batch = [];
    this.#meter.begin();
  }

  /** Rows taken in and not handed over. */
  get length(): number {
    return this.#batch.length;
  }

  /** What they are counted as in the room. */
  get bytes(): number {
    return this.#batch.length === 0 ? 0 : this.#meter.batchBytes;
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }
}
