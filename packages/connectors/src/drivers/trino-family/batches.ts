import { type ByteMeter, droppedRow } from "../../batch-bytes.ts";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
import { COMPLETE, cutBy, type RunControl } from "../../run-control.ts";
import type { DriverValue, RunEnd } from "../../types.ts";

const ROWS_PER_BATCH = 2000;

/** Rows as a service's pages give them, each its JSON text (`JsonRows`), across its pages. */
export interface PagedRows {
  /** The next row, null once there are no more, or why one was not taken in. */
  row(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM>;
  /** Bytes of the row `NO_ROOM` was given for, as far as it had arrived. */
  readonly dropped: number;
}

/**
 * Reads batches from a service's rows, as `BatchSource.read` asks: rows of
 * `width` columns, each parsed by `valuesOf` and counted by `meter`. A row
 * past what the run may still read is not taken in and ends the rows; one
 * its room could not take ends them as a row of dropped values.
 */
export function batchesOf(
  rows: PagedRows,
  width: number,
  valuesOf: (row: string) => DriverValue[],
  { meter, control }: { meter: ByteMeter; control: RunControl },
): () => Promise<DriverValue[][] | RunEnd> {
  let end: RunEnd | null = null;
  return async () => {
    if (end !== null) return end;
    const batch: DriverValue[][] = [];
    meter.begin();
    while (batch.length < ROWS_PER_BATCH) {
      const row = await rows.row(meter.rowLimit);
      if (row === null) {
        end = COMPLETE;
        break;
      }
      if (row === TOO_LONG) {
        end = cutBy("bytes");
        break;
      }
      if (row === NO_ROOM) {
        const dropped = Array.from({ length: width }, (): DriverValue => null);
        droppedRow(dropped, rows.dropped);
        batch.push(dropped);
        break;
      }
      const values = valuesOf(row);
      batch.push(values);
      if (!meter.add(values)) break;
    }
    return batch.length > 0 ? control.counted(batch, meter.batchBytes) : (end ?? COMPLETE);
  };
}
