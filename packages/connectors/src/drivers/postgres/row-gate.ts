import type pg from "pg";
import { BATCH_BYTES } from "../../batch-bytes.ts";
import { MESSAGE_BYTES } from "../../message.ts";
import type { RunRoom } from "../../room.ts";
import type { CsvRows } from "./csv-rows.ts";
import { Report, unreadable } from "./report.ts";

/**
 * Keeps a client of PostgreSQL's protocol from taking in a row its run has
 * no room for. `pg` reads a whole message before it parses it, so a row of
 * one 1 GB value would be held whole before the driver could measure it.
 * The gate sits between the client's connection and its parser, sees each
 * message the server sends by its header (a type byte and a length), and
 * checks it before passing it on as it arrives, holding at most the seven
 * bytes of a header, a short row that is to be written (below), and, while
 * it waits, the rest of the socket's read.
 * Errors and notices are bounded separately (`Report`), and a message no
 * server sends (an impossible length, one far larger than its kind is)
 * ends the connection (`unreadable`).
 *
 * - **A row is counted as it passes**, in its run's room (`RunRoom.take`),
 *   by the bytes its values come to with `ROW_VALUE_BYTES` for each value,
 *   at least what `valueBytes` counts once it is parsed (escapes in text
 *   aside); the driver counts it exactly once its read has ended.
 * - **A row the room has no space for waits at the server.** The gate stops
 *   reading the socket at its header and tells the driver (`blocked`),
 *   which asks for its room; the server meanwhile waits to send. Once the
 *   room is there, the driver lets the gate go on (`resume`), and the row
 *   is taken in without being measured against the room again: a room is
 *   granted only as far as its result's limit, and past it what is taken
 *   is counted all the same. If the run cannot have it, the driver drains
 *   the gate (`drain`): every row after is passed on as a row of missing
 *   values, so the read ends and the connection is reused.
 * - **A read's rows are handed over in parts** where they are more than
 *   `PART_BYTES`, or than the run may still take in. At the header of the
 *   row that would pass either, the gate stops reading the socket and tells
 *   the driver (`parted`), which takes the rows that passed and watches the
 *   next part: that row is its first. A read is asked for by its rows, before
 *   their size is known, and what a row counts for is less than its bytes
 *   here where it is binary: so what is left for a row is known only once
 *   those before it are counted.
 * - **A row larger than what the run may take in by itself**, the first of
 *   its part, is passed on as a row of missing values instead, and its bytes
 *   are dropped as they arrive; its place and size are kept, for the driver
 *   to hand that row over as an `OversizeValue`. The protocol stays whole.
 * - **A part's rows may be written as a CSV's text** (`Watch.csv`) and
 *   never reach the client. Each is given to it whole, put together first
 *   where it arrives in pieces. One it does not take begins the next part,
 *   which is the client's: no part has rows of both.
 *
 * A watch lasts as long as the read it was begun for: a run can be stopped
 * while the rows of its last read are still on their way, and those are
 * kept out like any others. The gate knows a read has ended by the message
 * the server ends its answer with, so `unwatch` asked for earlier takes
 * effect then.
 *
 * A row is measured by its values' bytes, without the protocol's framing
 * (seven bytes a row, four a value), which is never more than `valueBytes`
 * counts for text, numbers, or missing values; binary is sent as hex text,
 * twice its length, and counted so.
 */

/** Bytes counted for each value of a row as it passes, beyond its own: what `valueBytes` adds at most for a number, quotes, or a missing value. */
export const ROW_VALUE_BYTES = 24;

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

/**
 * Bytes of rows a part of a read may hold, but for a first row of more. A
 * read asks for about a batch, so one is in parts only where its rows are
 * larger than those before it.
 */
const PART_BYTES = 2 * BATCH_BYTES;

/** What a part of a read is watched for: the run's limit, and the room its rows are counted in. */
export interface Watch {
  /** The most bytes the run may still take in: a row of more is kept out as too large. */
  limit: number;
  /** Where rows are counted as they pass; none to count nothing. */
  room: RunRoom | null;
  /**
   * Told that a row of `bytes` waits for room: the gate has stopped reading
   * the socket, and goes on once `resume` (or `drain`) is called.
   */
  blocked(bytes: number): void;
  /**
   * Told that the rows that passed are to be handed over before the next:
   * the gate has stopped reading the socket, and goes on with the next
   * `watch` (or `drain`).
   */
  parted(): void;
  /** Writes the part's rows in the client's place, where it takes the first; none unless given. */
  csv?: CsvRows | null;
}

/** How the gate reaches the socket it reads: to stop and go on reading it, and to end it. */
export interface GateSocket {
  pause(): void;
  resume(): void;
  destroy(error?: Error): unknown;
}

/** The most a row outside a watch may hold: a catalog read's, a connection test's. */
const UNWATCHED_ROW_BYTES = 64 * 1024 * 1024;
/** The most a `RowDescription` may hold: every column's name and type. */
const DESCRIPTION_BYTES = 1024 * 1024;
const ROW_DESCRIPTION = 0x54;
const ERROR_RESPONSE = 0x45;
const NOTICE_RESPONSE = 0x4e;

const ignore = (): void => undefined;

export class RowGate {
  /** Bytes of rows the part in progress may still take in; unlimited when not watching. */
  #left = Number.POSITIVE_INFINITY;
  #room: RunRoom | null = null;
  #blocked: (bytes: number) => void = ignore;
  #parted: () => void = ignore;
  /** Rows seen since `watch`. */
  #rows = 0;
  #oversize: OversizeRow[] = [];
  /** Bytes of the rows that passed since `watch`. */
  #passed = 0;
  /** Bytes counted in the room for the part's rows so far, until they are counted exactly. */
  #counted = 0;
  /** Whether the answer to the read last watched is still arriving. */
  #reading = false;
  /** Whether to stop watching once it has arrived. */
  #unwatching = false;
  /** What writes the part's rows, if anything does. */
  #csv: CsvRows | null = null;
  /** A row for `#csv` that has not arrived whole, header and all, and how much of it has. */
  #partial: { row: Buffer; have: number } | null = null;
  /** While a row waits, for room or for its part: what arrived from its header on, not yet passed on. */
  #waiting: Buffer[] | null = null;
  /** Whether the next row is the one that waited, its room granted. */
  #granted = false;
  /** Whether every row is passed on as missing values until the read ends. */
  #draining = false;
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
  /** The error or notice being read, which passes on shortened once it is whole. */
  #report: Report | null = null;
  readonly #socket: GateSocket;
  readonly #deliver: (bytes: Buffer) => void;
  readonly #password: string | undefined;

  /** `password`: the connection's, kept out of an error cut short. */
  constructor(socket: GateSocket, deliver: (bytes: Buffer) => void, password?: string) {
    this.#socket = socket;
    this.#deliver = deliver;
    this.#password = password;
  }

  /**
   * Starts a read watched as `watch` says, called before the read is asked
   * for; or the next part of one, whose first row then goes on.
   */
  watch(watch: Watch): void {
    this.#left = watch.limit;
    this.#room = watch.room;
    this.#blocked = watch.blocked;
    this.#parted = watch.parted;
    this.#csv = watch.csv ?? null;
    this.#rows = 0;
    this.#passed = 0;
    this.#oversize = [];
    this.#counted = 0;
    this.#reading = true;
    this.#unwatching = false;
    this.#draining = false;
    this.#granted = false;
    this.#release();
  }

  /**
   * Ends watching, so everything passes: at once when no read's answer is
   * arriving, and otherwise when the one that is has ended: the rest of
   * its rows are let go (`drain`), as nobody takes them.
   */
  unwatch(): void {
    if (this.#reading) {
      this.#unwatching = true;
      this.drain();
    } else this.#forget();
  }

  /**
   * Lets go of what the last watch gave: the gate lives as long as its
   * connection, and the driver's callback reaches the run's rows.
   */
  #forget(): void {
    this.#left = Number.POSITIVE_INFINITY;
    this.#room = null;
    this.#blocked = ignore;
    this.#parted = ignore;
    this.#csv = null;
    this.#oversize = [];
    this.#granted = false;
  }

  /** The rows kept out since `watch`, and forgets them. */
  take(): OversizeRow[] {
    const taken = this.#oversize;
    this.#oversize = [];
    return taken;
  }

  /** Bytes counted in the room for the rows since `watch`, and not settled. */
  get counted(): number {
    return this.#counted;
  }

  /** What was counted for them: the driver has the rows, and counts them itself. */
  settle(): number {
    const counted = this.#counted;
    this.#counted = 0;
    return counted;
  }

  /** Whether a row waits, for room or for its part. */
  get waiting(): boolean {
    return this.#waiting !== null;
  }

  /** Goes on after a row waited for room that the run now has: that row is taken in. */
  resume(): void {
    if (this.#waiting === null) return;
    this.#granted = true;
    this.#release();
  }

  /**
   * Gives up the read's rows: each row from here to the read's end is
   * passed on as a row of missing values and counts nothing, so the server
   * can finish sending and the connection is reused. A row that waits goes
   * on so.
   */
  drain(): void {
    this.#draining = true;
    this.#release();
  }

  /** Feeds on what arrived while a row waited, then reads the socket again. */
  #release(): void {
    const waiting = this.#waiting;
    if (waiting === null) return;
    this.#waiting = null;
    this.#reset();
    this.receive(waiting.length === 1 ? (waiting[0] as Buffer) : Buffer.concat(waiting));
    if (this.#waiting === null) this.#socket.resume();
  }

  /**
   * Takes one piece of what the server sent (`feed`), and ends the
   * connection where it cannot be read or the client's parser throws on
   * what was passed on: `pg` then fails what was asked of the connection
   * and drops it from its pool, where a throw out of the socket's listener
   * would escape both.
   */
  receive(chunk: Buffer): void {
    try {
      this.feed(chunk);
    } catch {
      this.#socket.destroy(unreadable());
    }
  }

  /**
   * Reads one piece of what the server sent, and passes on what the client
   * may see. Throws (`unreadable`) for a message no server sends.
   */
  feed(chunk: Buffer): void {
    const partial = this.#partial;
    if (partial !== null) {
      const taken = chunk.copy(partial.row, partial.have);
      partial.have += taken;
      if (partial.have < partial.row.length) return;
      this.#partial = null;
      this.feed(partial.row);
      if (taken < chunk.length) this.feed(chunk.subarray(taken));
      return;
    }
    if (this.#waiting !== null) {
      this.#waiting.push(chunk);
      return;
    }
    const deliver = this.#deliver;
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
      if (!this.#row && kind === DATA_ROW && (Number.isFinite(this.#left) || this.#room !== null)) {
        // A row while watching: its field count is read before it is decided.
        this.#row = true;
        continue;
      }
      let read = 5;
      if (this.#row) {
        read = 7;
        const granted = this.#granted;
        this.#granted = false;
        const fields = this.#header.readInt16BE(5);
        const values = length - 6 - 4 * fields;
        if (fields < 0 || values < 0) throw unreadable();
        // The first of a part may be as large as the run may take; the others, as the part has left.
        const part = this.#rows > 0 ? PART_BYTES - this.#passed : Number.POSITIVE_INFINITY;
        /** The values as they are sent, their lengths with them. */
        const size = length - 6;
        const written = this.#csv?.takes(size) ?? false;
        const waits =
          !this.#draining &&
          this.#rows > 0 &&
          (values > Math.min(this.#left, part) || (this.#csv !== null && !written));
        if (!waits && !written) this.#csv = null;
        if (!waits && (this.#draining || values > this.#left)) {
          // Kept out: a row of as many missing values passes in its place.
          this.#rows++;
          if (start > from) deliver(chunk.subarray(from, start));
          deliver(missingRow(fields));
          if (!this.#draining) this.#oversize.push({ row: this.#rows - 1, bytes: values });
          this.#reset();
          this.#drop = length + 1 - read;
          from = i;
          continue;
        }
        if (!waits && this.#csv !== null && chunk.length - i < size) {
          if (start > from) deliver(chunk.subarray(from, start));
          const row = Buffer.allocUnsafe(read + size);
          this.#header.copy(row);
          this.#partial = { row, have: read + chunk.copy(row, read, i) };
          this.#reset();
          return;
        }
        const bytes = values + ROW_VALUE_BYTES * fields;
        const room = this.#room;
        if (waits || (room !== null && !granted && room.held - room.taken < bytes)) {
          // Waits at the server: what came before passes on, the header and the rest wait.
          if (start > from) deliver(chunk.subarray(from, start));
          const header = Buffer.from(this.#header.subarray(0, this.#have));
          this.#waiting = [header, chunk.subarray(i)];
          this.#socket.pause();
          if (waits) this.#parted();
          else this.#blocked(bytes);
          return;
        }
        this.#rows++;
        room?.take(bytes);
        this.#counted += bytes;
        this.#passed += values;
        this.#left -= values;
        if (this.#csv !== null) {
          if (start > from) deliver(chunk.subarray(from, start));
          this.#csv.add(chunk, i, size);
          this.#reset();
          i += size;
          from = i;
          continue;
        }
      } else if (ENDS_READ.has(kind)) {
        // The read's answer ends with this message; what follows it belongs to other work.
        this.#reading = false;
        if (this.#unwatching) {
          this.#unwatching = false;
          this.#forget();
        }
      }
      if (kind === ERROR_RESPONSE || kind === NOTICE_RESPONSE) {
        // Read whole before any of it passes on, and passed on shortened where it is long.
        if (length < 5) throw unreadable();
        if (start > from) deliver(chunk.subarray(from, start));
        this.#report = new Report(kind, length - 4);
        this.#reset();
        from = i;
        continue;
      }
      if (
        !this.#row &&
        length - 4 >
          (kind === DATA_ROW
            ? UNWATCHED_ROW_BYTES
            : kind === ROW_DESCRIPTION
              ? DESCRIPTION_BYTES
              : MESSAGE_BYTES)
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
  const stream = client.connection.stream;
  const listeners = stream.listeners("data") as ((chunk: Buffer) => void)[];
  stream.removeAllListeners("data");
  const gate = new RowGate(
    stream,
    (bytes) => {
      for (const listener of listeners) listener.call(stream, bytes);
    },
    password,
  );
  stream.on("data", (chunk: Buffer) => gate.receive(chunk));
  gates.set(client, gate);
  return gate;
}
