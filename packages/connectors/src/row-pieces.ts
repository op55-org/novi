import type { Readable } from "node:stream";
import { READ_SLACK } from "./batch-bytes.ts";
import type { RunRoom } from "./room.ts";

/** What a reader of rows gives for a row longer than it was allowed to take in. */
export const TOO_LONG = Symbol("too long");

/** What a reader of rows gives for a row its run's room could not take: its pieces were dropped. */
export const NO_ROOM = Symbol("no room");

/**
 * A response read row by row, whatever marks a row's end (`Lines`,
 * `JsonRows`). The part of a row that has arrived is kept in pieces, each
 * scanned once by the reader built on this, so a row that arrives in many
 * pieces costs time in proportion to its length.
 *
 * Given its run's room (`RunRoom`), a row is counted in it as its pieces
 * are kept, and the stream is read on only with room for another piece
 * (`READ_SLACK`): until then the rest waits at the server, unread. A row
 * is given back as it is returned, for the driver to count.
 */
export abstract class RowPieces {
  readonly #stream: Readable;
  readonly #room: RunRoom | null;
  readonly #iterator: AsyncIterator<Buffer>;
  readonly #decoder = new TextDecoder();
  /** The pieces of the row being read, and how many bytes they hold. */
  #pieces: Buffer[] = [];
  #held = 0;
  /** The piece being scanned, and where its unread part starts. */
  protected piece: Buffer | null = null;
  protected offset = 0;
  /** Whether the stream has ended, or reading was stopped. */
  protected done = false;

  constructor(stream: Readable, room?: RunRoom) {
    this.#stream = stream;
    this.#room = room ?? null;
    this.#iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  /** Bytes of the row being read that are kept, and counted in the room. */
  get held(): number {
    return this.#held;
  }

  /** Bytes of the row `NO_ROOM` was given for, as far as it had arrived. */
  dropped = 0;

  /** Whether reading ended because the room refused what it waited for; the read rejected with the refusal. */
  refused = false;

  /**
   * Keeps a part of the row being read; `NO_ROOM` where its room cannot
   * take it, after which nothing more is read.
   */
  protected keep(part: Buffer): typeof NO_ROOM | null {
    if (part.length === 0) return null;
    if (this.#room !== null && !this.#room.take(part.length)) {
      this.dropped = this.#held + part.length;
      return this.stop(NO_ROOM);
    }
    this.#pieces.push(part);
    this.#held += part.length;
    return null;
  }

  /**
   * Reads the next piece off the stream, after what is unread of the piece
   * being scanned. With `wait` and a room, only once the room has room for
   * another piece; a refusal of that room ends the reading and rejects.
   */
  protected async readOn(wait: boolean): Promise<void> {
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
      this.done = true;
      return;
    }
    const { piece } = this;
    this.piece =
      piece !== null && this.offset < piece.length
        ? Buffer.concat([piece.subarray(this.offset), value])
        : value;
    this.offset = 0;
  }

  /** The row made of the pieces held and `last`, which ends it; given back in the room. */
  protected take(last: Buffer): string {
    const pieces = this.drop();
    return this.#decoder.decode(pieces.length === 0 ? last : Buffer.concat([...pieces, last]));
  }

  /** Stops reading: what is held is dropped, and the stream is not read further. */
  protected stop<T extends typeof TOO_LONG | typeof NO_ROOM>(why: T): T {
    this.drop();
    this.piece = null;
    this.done = true;
    this.destroy();
    return why;
  }

  /** Forgets the pieces held, given back in the room, and returns them. */
  protected drop(): Buffer[] {
    const pieces = this.#pieces;
    this.#room?.take(-this.#held);
    this.#pieces = [];
    this.#held = 0;
    return pieces;
  }

  destroy(): void {
    this.drop();
    this.#stream.destroy();
  }
}
