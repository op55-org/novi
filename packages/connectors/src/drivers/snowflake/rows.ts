import { deserialize, serialize } from "node:v8";
import { NoviError } from "@novi/core";
import { BATCH_BYTES, type ByteMeter, droppedRow } from "../../batch-bytes.ts";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
import type { RunRoom } from "../../room.ts";
import type { DriverValue, ReadAhead, RunColumn, RunEnd } from "../../types.ts";
import type { Result } from "./result.ts";
import { resultTypeName, snowflakeBaseType, valueReader } from "./types.ts";

const ROWS_PER_BATCH = 2000;

/**
 * The most bytes of one partition's rows that are held, as `valueBytes`
 * counts them, for a run whose room does not bound them (a download). Many
 * times the partition asked for (`client_result_chunk_size`), since what
 * that size is measured in is not documented.
 */
const PARTITION_BYTES = 128 * 1024 * 1024;

interface Held {
  /** The rows in one buffer, of about the bytes counted for them: small values apart take several times theirs. */
  rows: Buffer;
  count: number;
  bytes: number;
}

/**
 * The rows of a run in batches, held a partition at a time: Snowflake says
 * after a partition's rows whose they are and how their statement ended, so
 * none of them is handed on before they were all read, or read past. What is
 * held is counted in the run's room as it is read, and given back as it is
 * handed on.
 */
export class PartitionRows {
  readonly columns: RunColumn[];
  readonly #result: Result;
  readonly #meter: ByteMeter;
  readonly #room: RunRoom;
  readonly #readers: ((value: unknown) => DriverValue)[];
  #batches: Held[] = [];
  /** Whether a partition was read: the first is open from the start. */
  #begun = false;

  constructor(result: Result, meter: ByteMeter, room: RunRoom) {
    this.#result = result;
    this.#meter = meter;
    this.#room = room;
    this.columns = result.description.columns.map((column) => {
      const databaseType = resultTypeName(column);
      return { name: column.name, databaseType, baseType: snowflakeBaseType(databaseType) };
    });
    this.#readers = this.columns.map((column) => valueReader(column.databaseType));
  }

  /** The rows read and not handed on, and the bytes counted for them. */
  get held(): ReadAhead {
    return this.#batches.reduce(
      (sum, batch) => ({ rows: sum.rows + batch.count, bytes: sum.bytes + batch.bytes }),
      { rows: 0, bytes: this.#result.held },
    );
  }

  /** Reads partitions, where no batch is left, until there is one or the rows have ended. */
  async load(): Promise<void> {
    while (this.#batches.length === 0 && this.#result.end === null) {
      try {
        if (this.#begun) await this.#result.next();
        this.#begun = true;
        await this.#partition();
      } catch (error) {
        // The batch that was being filled, which is not among those held.
        this.#room.take(-this.#meter.batchBytes);
        this.#meter.begin();
        this.destroy();
        throw error;
      }
    }
  }

  /** The next batch, once `load` has read it, and what it was counted as; how the rows ended after the last. */
  next(): { batch: DriverValue[][]; bytes: number } | RunEnd {
    const batch = this.#batches.shift();
    if (batch !== undefined) return { batch: deserialize(batch.rows), bytes: batch.bytes };
    if (this.#result.end === null) throw new Error("No partition was read.");
    return this.#result.end;
  }

  /** Reads one partition to its end, which holds it to what it says of itself. */
  async #partition(): Promise<void> {
    const meter = this.#meter;
    let rows: DriverValue[][] = [];
    let held = 0;
    const keep = () => {
      const bytes = meter.batchBytes;
      if (rows.length > 0) {
        // Copied to its own size: a serializer's buffer has room to spare behind it.
        this.#batches.push({ rows: Buffer.from(serialize(rows)), count: rows.length, bytes });
      }
      held += bytes;
      rows = [];
      meter.begin();
    };
    meter.begin();
    for (;;) {
      const row = await this.#result.row(meter.rowLimit);
      // The rows have ended before one the run may not read whole.
      if (row === null || row === TOO_LONG) break;
      // One its room could not take was dropped: the rows end with it.
      if (row === NO_ROOM) {
        const dropped: DriverValue[] = this.columns.map(() => null);
        droppedRow(dropped, this.#result.dropped);
        rows.push(dropped);
        break;
      }
      const values = this.#readers.map((read, index) => read(row[index]));
      rows.push(values);
      const more = meter.add(values);
      // A value was too large to hand over: the reader takes nothing after it.
      if (values.some(isOversize)) {
        await this.#result.cut("bytes");
        break;
      }
      if (!more || rows.length >= ROWS_PER_BATCH) keep();
      if (held > PARTITION_BYTES) throw tooMuchAtOnce();
      // Asked for between batches, as for a batch that is waited for: a row in hand is never kept through a wait.
      if (!more) await this.#room.ask(BATCH_BYTES);
    }
    keep();
  }

  /** Drops what is held, given back in the room, and reads no further. */
  destroy(): void {
    this.#result.destroy();
    this.#room.take(-this.#batches.reduce((sum, batch) => sum + batch.bytes, 0));
    this.#batches = [];
  }
}

const isOversize = (value: DriverValue): boolean =>
  typeof value === "object" && value !== null && "oversize" in value;

const tooMuchAtOnce = (): NoviError =>
  new NoviError(
    "query-failed",
    "Snowflake sent more rows of this result at once than Novi holds. Choose fewer columns, or fewer rows.",
  );
