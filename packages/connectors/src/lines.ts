import { MessageHead } from "./message.ts";
import { NO_ROOM, RowPieces, TOO_LONG } from "./row-pieces.ts";

export { NO_ROOM, TOO_LONG };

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
 * reader stops there, destroying the stream. A line that is a message and
 * not a row (an error the server wrote into the response) is read with
 * `message`, which keeps its head only; `peek` tells which a line is
 * before it is read. A message is read on without room (`RowPieces`): only
 * its head is kept, so what it holds does not grow with it.
 */
export class Lines extends RowPieces {
  /**
   * The next line without its newline; null once the stream has ended;
   * `TOO_LONG` for a line of more than `limit` bytes, after which nothing
   * more is read; `NO_ROOM` for one the room could not take, after which
   * nothing more is read either. A stream that fails (a connection closed
   * early) rejects; so does a refusal of the room it waited for.
   */
  async line(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    for (;;) {
      const { piece } = this;
      if (piece !== null) {
        const newline = piece.indexOf(NEWLINE, this.offset);
        const end = newline < 0 ? piece.length : newline;
        const part = piece.subarray(this.offset, end);
        if (this.held + part.length > limit) return this.stop(TOO_LONG);
        if (newline < 0) {
          this.piece = null;
          const refused = this.keep(part);
          if (refused !== null) return refused;
        } else {
          this.offset = newline + 1;
          return this.take(part);
        }
      }
      if (this.done) return this.held === 0 ? null : this.take(Buffer.alloc(0));
      await this.readOn(true);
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
      const { piece } = this;
      const unread = piece === null ? 0 : piece.length - this.offset;
      if (piece !== null) {
        const newline = piece.indexOf(NEWLINE, this.offset);
        const end = newline < 0 ? piece.length : newline;
        if (newline >= 0 || unread >= bytes)
          return piece.subarray(this.offset, Math.min(end, this.offset + bytes));
      }
      if (this.done) return piece === null || unread === 0 ? null : piece.subarray(this.offset);
      await this.readOn(true);
    }
  }

  /**
   * The next line as a message: at most `MESSAGE_BYTES` of it are kept,
   * the rest is counted and dropped as it arrives, so a line of any length
   * is read; null once the stream has ended.
   */
  async message(): Promise<MessageLine | null> {
    const head = new MessageHead();
    let read = this.held > 0;
    for (const held of this.drop()) head.add(held);
    for (;;) {
      const { piece } = this;
      if (piece !== null) {
        const newline = piece.indexOf(NEWLINE, this.offset);
        const end = newline < 0 ? piece.length : newline;
        head.add(piece.subarray(this.offset, end));
        read = true;
        if (newline < 0) this.piece = null;
        else {
          this.offset = newline + 1;
          return { text: head.text(), bytes: head.bytes };
        }
      }
      if (this.done) return read ? { text: head.text(), bytes: head.bytes } : null;
      await this.readOn(false);
    }
  }
}
