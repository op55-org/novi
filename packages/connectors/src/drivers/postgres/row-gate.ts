import type pg from "pg";

/**
 * Keeps a client of PostgreSQL's protocol from taking in a row larger than a
 * run may still read. `pg` reads a whole message before it parses it, so a
 * row of one 1 GB value would be held whole before the driver could measure
 * it. The gate sits between the client's connection and its parser, sees
 * each message the server sends by its header (a type byte and a length),
 * and passes every message through as it arrives, holding at most the
 * seven bytes of a header. A row message (`DataRow`) larger than what the
 * read in progress may still take in is passed on as a row of missing
 * values instead, and its bytes are dropped as they arrive; its place and
 * size are kept, for the driver to hand that row over as an
 * `OversizeValue`. The protocol stays whole, so the connection is reused.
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

export class RowGate {
  /** Bytes of rows the read in progress may still take in; unlimited when not watching. */
  #left = Number.POSITIVE_INFINITY;
  /** Rows seen since `watch`. */
  #rows = 0;
  #oversize: OversizeRow[] = [];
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

  /** Starts a read that may take in `limit` bytes of rows. */
  watch(limit: number): void {
    this.#left = limit;
    this.#rows = 0;
    this.#oversize = [];
  }

  /** Ends watching: everything passes. */
  unwatch(): void {
    this.#left = Number.POSITIVE_INFINITY;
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
      if (!this.#row && this.#header[0] === DATA_ROW && Number.isFinite(this.#left)) {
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
      }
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

const gates = new WeakMap<pg.PoolClient, RowGate>();

/**
 * The gate between `client`'s connection and its parser, put there the
 * first time it is asked for. The parser reads the connection's stream
 * through its `data` events (`pg-protocol`'s `parse`); the gate takes those
 * listeners' place and hands them what it lets through.
 */
export function rowGate(client: pg.PoolClient): RowGate {
  const existing = gates.get(client);
  if (existing !== undefined) return existing;
  const gate = new RowGate();
  const stream = client.connection.stream;
  const listeners = stream.listeners("data") as ((chunk: Buffer) => void)[];
  stream.removeAllListeners("data");
  const deliver = (bytes: Buffer) => {
    for (const listener of listeners) listener.call(stream, bytes);
  };
  stream.on("data", (chunk: Buffer) => gate.feed(chunk, deliver));
  gates.set(client, gate);
  return gate;
}
