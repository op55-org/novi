import type pg from "pg";
import { MESSAGE_BYTES } from "../../message.ts";
import { Report, unreadable } from "./report.ts";

/**
 * Keeps a client of PostgreSQL's protocol from taking in a row larger than a
 * run may still read. `pg` reads a whole message before it parses it, so a
 * row of one 1 GB value would be held whole before the driver could measure
 * it. The gate sits between the client's connection and its parser, sees
 * each message the server sends by its header (a type byte and a length),
 * and checks it before passing it on. Errors and notices are bounded
 * separately (`Report`). A row message (`DataRow`) larger than what the
 * read in progress may still take in is passed on as a row of missing
 * values instead, and its bytes are dropped as they arrive; its place and
 * size are kept, for the driver to hand that row over as an
 * `OversizeValue`. The protocol stays whole, so the connection is reused.
 *
 * A watch lasts as long as the read it was begun for: a run can be stopped
 * while the rows of its last read are still on their way, and those are
 * kept out like any others. The gate knows a read has ended by the message
 * the server ends its answer with, so `unwatch` asked for earlier takes
 * effect then.
 *
 * A row is counted by its values' bytes, without the protocol's framing
 * (seven bytes a row, four a value), which is never more than `valueBytes`
 * counts for text, numbers, or missing values; binary is sent as hex text,
 * twice its length, and counted so.
 */

/** A row the gate kept from the client: its place among the read's rows, from 0, and its size. */
export interface OversizeRow {
  row: number;
  bytes: number;
}

const DATA_ROW = 0x44;
/**
 * The messages that end the server's answer to a read: `PortalSuspended`,
 * `CommandComplete`, `EmptyQueryResponse`, and `ErrorResponse`.
 */
const ENDS_READ: ReadonlySet<number> = new Set([0x73, 0x43, 0x49, 0x45]);

export class RowGate {
  /** Bytes of rows the read in progress may still take in; unlimited when not watching. */
  #left = Number.POSITIVE_INFINITY;
  /** Rows seen since `watch`. */
  #rows = 0;
  #oversize: OversizeRow[] = [];
  /** Whether the answer to the read last watched is still arriving. */
  #reading = false;
  /** Whether to stop watching once it has arrived. */
  #unwatching = false;
  /** The message being read: its type, its length, and for a row its field count. */
  readonly #header = Buffer.alloc(7);
  #have = 0;
  /** How many of the header's bytes arrived in earlier pieces and wait to be passed on. */
  #carried = 0;
  /** Whether the header is a row's, whose field count is read before it is decided. */
  #row = false;
  /** Bytes of the current message still to pass on, or to drop. */
  #pass = 0;
  #drop = 0;
  #report: Report | null = null;
  readonly #password: string | undefined;

  constructor(password?: string) {
    this.#password = password;
  }

  /** Starts a read that may take in `limit` bytes of rows. Call it before the read is asked for. */
  watch(limit: number): void {
    this.#left = limit;
    this.#rows = 0;
    this.#oversize = [];
    this.#reading = true;
    this.#unwatching = false;
  }

  /**
   * Ends watching, so everything passes: at once when no read's answer is
   * arriving, and otherwise when the one that is has ended.
   */
  unwatch(): void {
    if (this.#reading) this.#unwatching = true;
    else this.#left = Number.POSITIVE_INFINITY;
  }

  /** The rows kept out since `watch`, and forgets them. */
  take(): OversizeRow[] {
    const taken = this.#oversize;
    this.#oversize = [];
    return taken;
  }

  /** Reads one piece of what the server sent, and hands `deliver` what the client may see. */
  feed(chunk: Buffer, deliver: (bytes: Buffer) => void): void {
    let from = 0;
    let i = 0;
    while (i < chunk.length) {
      const report = this.#report;
      if (report !== null) {
        const n = Math.min(report.left, chunk.length - i);
        report.add(chunk.subarray(i, i + n));
        i += n;
        from = i;
        if (report.left === 0) {
          this.#report = null;
          deliver(report.frame(this.#password));
        }
        continue;
      }
      if (this.#drop > 0) {
        const n = Math.min(this.#drop, chunk.length - i);
        i += n;
        this.#drop -= n;
        from = i;
        continue;
      }
      if (this.#pass > 0) {
        const n = Math.min(this.#pass, chunk.length - i);
        i += n;
        this.#pass -= n;
        continue;
      }
      // A header: its bytes in this piece start here, unless some were carried.
      const start = i - (this.#have - this.#carried);
      const want = this.#row ? 7 : 5;
      while (this.#have < want && i < chunk.length) {
        this.#header[this.#have++] = chunk[i] as number;
        i++;
      }
      if (this.#have < want) break;
      const length = this.#header.readInt32BE(1);
      const kind = this.#header[0] as number;
      if (length < 4 || (kind === DATA_ROW && length < 6)) throw unreadable();
      if (!this.#row && kind === DATA_ROW && Number.isFinite(this.#left)) {
        // A row while watching: its field count is read before it is decided.
        this.#row = true;
        continue;
      }
      let read = 5;
      if (this.#row) {
        read = 7;
        this.#rows++;
        const fields = this.#header.readInt16BE(5);
        const values = length - 6 - 4 * fields;
        if (fields < 0 || values < 0) throw unreadable();
        if (values > this.#left) {
          // Kept out: a row of as many missing values passes in its place.
          if (start > from) deliver(chunk.subarray(from, start));
          deliver(missingRow(fields));
          this.#oversize.push({ row: this.#rows - 1, bytes: values });
          this.#reset();
          this.#drop = length + 1 - read;
          from = i;
          continue;
        }
        this.#left -= values;
      } else if (ENDS_READ.has(this.#header[0] as number)) {
        // The read's answer ends with this message; what follows it belongs to other work.
        this.#reading = false;
        if (this.#unwatching) {
          this.#unwatching = false;
          this.#left = Number.POSITIVE_INFINITY;
        }
      }
      if (kind === 0x45 || kind === 0x4e) {
        if (length < 5) throw unreadable();
        if (start > from) deliver(chunk.subarray(from, start));
        this.#report = new Report(kind, length - 4);
        this.#reset();
        from = i;
        continue;
      }
      // A wide RowDescription (T) carries every name and type. A DataRow
      // outside a watch belongs to a catalog read or a connection test.
      if (
        !this.#row &&
        length - 4 >
          (kind === DATA_ROW ? 64 * 1024 * 1024 : kind === 0x54 ? 1024 * 1024 : MESSAGE_BYTES)
      )
        throw unreadable();
      if (this.#carried > 0) {
        if (start > from) deliver(chunk.subarray(from, start));
        deliver(Buffer.from(this.#header.subarray(0, this.#carried)));
        from = start;
      }
      this.#reset();
      this.#pass = length + 1 - read;
    }
    // A header the piece ends inside is held, and passed on once it is decided.
    const end = chunk.length - (this.#have - this.#carried);
    if (end > from) deliver(chunk.subarray(from, end));
    this.#carried = this.#have;
  }

  #reset(): void {
    this.#have = 0;
    this.#carried = 0;
    this.#row = false;
  }
}

/** A `DataRow` of `fields` missing values. */
function missingRow(fields: number): Buffer {
  const row = Buffer.alloc(1 + 4 + 2 + 4 * fields);
  row[0] = DATA_ROW;
  row.writeInt32BE(4 + 2 + 4 * fields, 1);
  row.writeInt16BE(fields, 5);
  for (let field = 0; field < fields; field++) row.writeInt32BE(-1, 7 + 4 * field);
  return row;
}

const gates = new WeakMap<pg.Client, RowGate>();

/**
 * The gate between `client`'s connection and its parser, put there the
 * first time it is asked for. The parser reads the connection's stream
 * through its `data` events (`pg-protocol`'s `parse`); the gate takes those
 * listeners' place and hands them what it lets through.
 */
export function rowGate(client: pg.Client, password?: string): RowGate {
  const existing = gates.get(client);
  if (existing !== undefined) return existing;
  const gate = new RowGate(password);
  const stream = client.connection.stream;
  const listeners = stream.listeners("data") as ((chunk: Buffer) => void)[];
  stream.removeAllListeners("data");
  const deliver = (bytes: Buffer) => {
    for (const listener of listeners) listener.call(stream, bytes);
  };
  // pg handles a socket error by failing every outstanding request and
  // removing the client from its pool. A parser throw inside the data
  // listener would otherwise escape both the query and the pool.
  stream.on("data", (chunk: Buffer) => {
    try {
      gate.feed(chunk, deliver);
    } catch {
      stream.destroy(unreadable());
    }
  });
  gates.set(client, gate);
  return gate;
}
