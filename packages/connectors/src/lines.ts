import type { Readable } from "node:stream";

/** What `Lines` gives for a line longer than it was allowed to take in. */
export const TOO_LONG = Symbol("too long");

const NEWLINE = 0x0a;

/**
 * A response's lines, for drivers whose servers answer with a line per row.
 * Each read takes in at most `limit` bytes of a line: a longer one is not
 * built (its pieces are dropped as they arrive past the limit) and the
 * reader stops there, destroying the stream. Each piece of the response is
 * scanned once, so a line that arrives in many pieces costs time in
 * proportion to its length.
 */
export class Lines {
  readonly #stream: Readable;
  readonly #iterator: AsyncIterator<Buffer>;
  readonly #decoder = new TextDecoder();
  /** The pieces of the line being read, and how many bytes they hold. */
  #pieces: Buffer[] = [];
  #held = 0;
  /** The piece being scanned, and where its unread part starts. */
  #piece: Buffer | null = null;
  #offset = 0;
  #done = false;

  constructor(stream: Readable) {
    this.#stream = stream;
    this.#iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  /**
   * The next line without its newline; null once the stream has ended;
   * `TOO_LONG` for a line of more than `limit` bytes, after which nothing
   * more is read. A stream that fails (a connection closed early) rejects.
   */
  async line(limit: number): Promise<string | null | typeof TOO_LONG> {
    for (;;) {
      const piece = this.#piece;
      if (piece !== null) {
        const newline = piece.indexOf(NEWLINE, this.#offset);
        const end = newline < 0 ? piece.length : newline;
        const part = piece.subarray(this.#offset, end);
        if (this.#held + part.length > limit) return this.#stop();
        if (newline < 0) {
          this.#piece = null;
          if (part.length > 0) {
            this.#pieces.push(part);
            this.#held += part.length;
          }
        } else {
          this.#offset = newline + 1;
          return this.#take(part);
        }
      }
      if (this.#done) return this.#held === 0 ? null : this.#take(Buffer.alloc(0));
      const { done, value } = await this.#iterator.next();
      if (done) this.#done = true;
      else {
        this.#piece = value;
        this.#offset = 0;
      }
    }
  }

  /** The line made of the pieces held and `last`, which ends it. */
  #take(last: Buffer): string {
    const bytes = this.#pieces.length === 0 ? last : Buffer.concat([...this.#pieces, last]);
    this.#pieces = [];
    this.#held = 0;
    return this.#decoder.decode(bytes);
  }

  /** Stops reading: what is held is dropped, and the stream is not read further. */
  #stop(): typeof TOO_LONG {
    this.#pieces = [];
    this.#held = 0;
    this.#piece = null;
    this.#done = true;
    this.destroy();
    return TOO_LONG;
  }

  destroy(): void {
    this.#stream.destroy();
  }
}
