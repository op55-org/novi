import {
  ByteMeter,
  COMPLETE,
  cutBy,
  type DriverValue,
  type RunEnd,
  type RunOptions,
  TOO_LONG,
} from "../../src/index.ts";

/**
 * A client's cursor over a statement's rows, as a driver for an engine
 * whose client streams them reads it: the next row, taking in no more than
 * `limit` bytes of it; `TOO_LONG` for a longer row, which it did not take
 * in; null once the engine said there are no more.
 */
export interface RowCursor {
  next(limit: number): Promise<DriverValue[] | null | typeof TOO_LONG>;
}

/**
 * The `read` of a `BatchSource` over such a cursor (`docs/extending.md`,
 * "One run, from request to last batch"): batches framed by bytes, and how
 * the rows ended once they have. `batches.test.ts` runs it.
 */
export function cursorReader(
  cursor: RowCursor,
  options: Pick<RunOptions, "maxBytes" | "maxRowBytes">,
): () => Promise<DriverValue[][] | RunEnd> {
  const meter = new ByteMeter(options.maxBytes, options.maxRowBytes);
  let end: RunEnd | null = null;
  async function read(): Promise<DriverValue[][] | RunEnd> {
    if (end !== null) return end;
    meter.begin();
    const rows: DriverValue[][] = [];
    for (;;) {
      // The client takes in no row longer than the run may still read, or than a row may be.
      const row = await cursor.next(meter.rowLimit);
      if (row === null || row === TOO_LONG) {
        // Null: the engine said there are no more.
        end = row === null ? COMPLETE : cutBy("bytes");
        return rows.length > 0 ? rows : end;
      }
      rows.push(row);
      // False once the batch holds about BATCH_BYTES, or a value was replaced
      // by an OversizeValue: the stream then ends cut by bytes.
      if (!meter.add(row)) return rows;
    }
  }
  return read;
}
