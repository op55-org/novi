import type { Readable } from "node:stream";
import { READ_SLACK } from "./batch-bytes.ts";
import { MessageHead } from "./message.ts";
import type { RunRoom } from "./room.ts";

/** What `Lines` gives for a line longer than it was allowed to take in. */
export const TOO_LONG = Symbol("too long");

/** What `Lines` gives for a line its run's room could not take: its pieces were dropped. */
export const NO_ROOM = Symbol("no room");

const NEWLINE = 0x0a;

/** A line read as a message: its head as text, and the bytes the whole line held. */
export interface MessageLine {
  text: string;
  bytes: number;
}

/**
 * A response's lines, for drivers whose servers answer with a line per row.
 * Each read takes in at most `limit` bytes of a line: a longer one is not
 * built (its pieces are dropped as they arrive past the limit) and the
 * reader stops there, destroying the stream. Each piece of the response is
 * scanned once, so a line that arrives in many pieces costs time in
 * proportion to its length. A line that is a message and not a row (an
 * error the server wrote into the response) is read with `message`, which
 * keeps its head only; `peek` tells which a line is before it is read.
 *
 * Given its run's room (`RunRoom`), a line is counted in it as its pieces
 * are kept, and the stream is read on only with room for another piece
 * (`READ_SLACK`): until then the rest waits at the server, unread. A line
 * is given back as it is returned, for the driver to count its row. A
 * message is read on without room: only its head is kept, so what it holds
 * does not grow with it.
 */
export class Lines {
  readonly #stream: Readable;
  readonly #room: RunRoom | null;
  readonly #iterator: AsyncIterator<Buffer>;
  readonly #decoder = new TextDecoder();
  /** The pieces of the line being read, and how many bytes they hold. */
  #pieces: Buffer[] = [];
  #held = 0;
  /** The piece being scanned, and where its unread part starts. */
  #piece: Buffer | null = null;
  #offset = 0;
  #done = false;

  constructor(stream: Readable, room?: RunRoom) {
    this.#stream = stream;
    this.#room = room ?? null;
    this.#iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  /** Bytes of the line being read that are kept, and counted in the room. */
  get held(): number {
    return this.#held;
  }

  /** Bytes of the line `NO_ROOM` was given for, as far as it had arrived. */
  dropped = 0;

  /** Whether reading ended because the room refused what it waited for; `line` rejected with the refusal. */
  refused = false;

  /**
   * The next line where all of it has arrived, starts as `start` does, and
   * is within `limit`; null, with nothing read, for any other: `line` says
   * what that one is. It waits for nothing: most lines cost no promise.
   * Called between lines only, as `line` is.
   */
  arrived(start: Uint8Array, limit: number): string | null {
    const piece = this.#piece;
    if (piece === null) return null;
    const from = this.#offset;
    for (let i = 0; i < start.length; i++) if (piece[from + i] !== start[i]) return null;
    const newline = piece.indexOf(NEWLINE, from);
    if (newline < 0 || newline - from > limit) return null;
    this.#offset = newline + 1;
    return piece.toString("utf8", from, newline);
  }

  /**
   * The next line without its newline; null once the stream has ended;
   * `TOO_LONG` for a line of more than `limit` bytes, after which nothing
   * more is read; `NO_ROOM` for one the room could not take, after which
   * nothing more is read either. A stream that fails (a connection closed
   * early) rejects; so does a refusal of the room it waited for.
   */
  async line(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    for (;;) {
      const piece = this.#piece;
      if (piece !== null) {
        const newline = piece.indexOf(NEWLINE, this.#offset);
        const end = newline < 0 ? piece.length : newline;
        const part = piece.subarray(this.#offset, end);
        if (this.#held + part.length > limit) return this.#stop(TOO_LONG);
        if (newline < 0) {
          this.#piece = null;
          if (part.length > 0) {
            if (this.#room !== null && !this.#room.take(part.length)) {
              this.dropped = this.#held + part.length;
              return this.#stop(NO_ROOM);
            }
            this.#pieces.push(part);
            this.#held += part.length;
          }
        } else {
          this.#offset = newline + 1;
          return this.#take(part);
        }
      }
      if (this.#done) return this.#held === 0 ? null : this.#take(Buffer.alloc(0));
      await this.#readOn(true);
    }
  }

  /**
   * The first `bytes` bytes of the next line, or all of it where it is
   * shorter, without reading it; null once the stream has ended. What it
   * takes in to look stays, unread, for the read that follows: it is of the
   * piece being scanned, which no room counts.
   */
  async peek(bytes: number): Promise<Buffer | null> {
    for (;;) {
      const piece = this.#piece;
      const unread = piece === null ? 0 : piece.length - this.#offset;
      if (piece !== null) {
        const newline = piece.indexOf(NEWLINE, this.#offset);
        const end = newline < 0 ? piece.length : newline;
        if (newline >= 0 || unread >= bytes)
          return piece.subarray(this.#offset, Math.min(end, this.#offset + bytes));
      }
      if (this.#done) return piece === null || unread === 0 ? null : piece.subarray(this.#offset);
      await this.#readOn(true);
    }
  }

  /**
   * The next line as a message: at most `MESSAGE_BYTES` of it are kept,
   * the rest is counted and dropped as it arrives, so a line of any length
   * is read; null once the stream has ended.
   */
  async message(): Promise<MessageLine | null> {
    const head = new MessageHead();
    for (const held of this.#pieces) head.add(held);
    let read = this.#held > 0;
    this.#drop();
    for (;;) {
      const piece = this.#piece;
      if (piece !== null) {
        const newline = piece.indexOf(NEWLINE, this.#offset);
        const end = newline < 0 ? piece.length : newline;
        head.add(piece.subarray(this.#offset, end));
        read = true;
        if (newline < 0) this.#piece = null;
        else {
          this.#offset = newline + 1;
          return { text: head.text(), bytes: head.bytes };
        }
      }
      if (this.#done) return read ? { text: head.text(), bytes: head.bytes } : null;
      await this.#readOn(false);
    }
  }

  /**
   * Reads the next piece off the stream, after what is unread of the piece
   * being scanned. With `wait` and a room, only once the room has room for
   * another piece; a refusal of that room ends the reading and rejects.
   */
  async #readOn(wait: boolean): Promise<void> {
    const room = this.#room;
    if (wait && room !== null && room.held - room.taken < READ_SLACK) {
      try {
        await room.ask(READ_SLACK);
      } catch (error) {
        this.refused = true;
        this.destroy();
        throw error;
      }
    }
    const { done, value } = await this.#iterator.next();
    if (done) {
      this.#done = true;
      return;
    }
    const piece = this.#piece;
    this.#piece =
      piece !== null && this.#offset < piece.length
        ? Buffer.concat([piece.subarray(this.#offset), value])
        : value;
    this.#offset = 0;
  }

  /** The line made of the pieces held and `last`, which ends it; given back in the room. */
  #take(last: Buffer): string {
    const bytes = this.#pieces.length === 0 ? last : Buffer.concat([...this.#pieces, last]);
    this.#drop();
    return this.#decoder.decode(bytes);
  }

  /** Stops reading: what is held is dropped, and the stream is not read further. */
  #stop<T extends typeof TOO_LONG | typeof NO_ROOM>(why: T): T {
    this.#drop();
    this.#piece = null;
    this.#done = true;
    this.destroy();
    return why;
  }

  /** Forgets the pieces held, given back in the room. */
  #drop(): void {
    this.#room?.take(-this.#held);
    this.#pieces = [];
    this.#held = 0;
  }

  destroy(): void {
    this.#drop();
    this.#stream.destroy();
  }
}
