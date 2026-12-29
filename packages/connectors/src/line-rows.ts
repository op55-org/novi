import { type ByteMeter, droppedRow } from "./batch-bytes.ts";
import { NO_ROOM, TOO_LONG } from "./lines.ts";
import { type BatchSource, COMPLETE, cutBy, type RunControl } from "./run-control.ts";
import type { DriverValue, RunEnd } from "./types.ts";

const ROWS_PER_BATCH = 2000;

/** What a server's answer of a line per row holds next, for `lineRows`. */
export interface LineRowSource {
  /**
   * The next line's row; undefined for a line without one; null once the
   * answer has ended; `TOO_LONG` or `NO_ROOM` as `Lines.line` gives them.
   */
  next(): Promise<DriverValue[] | undefined | null | typeof TOO_LONG | typeof NO_ROOM>;
  /** The next line's row where it has arrived whole; null for `next` to say. */
  arrived?(): DriverValue[] | null;
  /** How many values a row has. */
  columns: number;
  /** Bytes of the line `NO_ROOM` was given for. */
  dropped(): number;
  /** Called once `next` gives null: how the rows ended. */
  ended(): RunEnd;
}

/**
 * The batches of a run whose server answers with a line per row
 * (`BatchSource.read`): each at most `ROWS_PER_BATCH` rows, and as many as
 * `meter` allows, which counts each in the run's room. The rows end where
 * the answer does, at a line past what the run may still read, which is
 * not taken in, and at one its room could not take, which is handed over
 * as dropped.
 */
export function lineRows(
  source: LineRowSource,
  meter: ByteMeter,
  control: RunControl,
): BatchSource["read"] {
  let end: RunEnd | null = null;
  return async () => {
    if (end !== null) return end;
    const batch: DriverValue[][] = [];
    meter.begin();
    while (batch.length < ROWS_PER_BATCH) {
      const row = source.arrived?.() ?? (await source.next());
      if (row === undefined) continue;
      if (row === null) {
        end = source.ended();
        break;
      }
      if (row === TOO_LONG) {
        end = cutBy("bytes");
        break;
      }
      if (row === NO_ROOM) {
        const dropped = new Array<DriverValue>(source.columns).fill(null);
        droppedRow(dropped, source.dropped());
        batch.push(dropped);
        break;
      }
      batch.push(row);
      if (!meter.add(row)) break;
    }
    return batch.length > 0 ? control.counted(batch, meter.batchBytes) : (end ?? COMPLETE);
  };
}
