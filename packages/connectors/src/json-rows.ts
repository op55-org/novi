import type { Readable } from "node:stream";
import type { RunRoom } from "./room.ts";
import { type NO_ROOM, RowPieces, TOO_LONG } from "./row-pieces.ts";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const COMMA = 0x2c;
const ARRAY = 0x5b;
const ARRAY_END = 0x5d;
const OBJECT = 0x7b;
const OBJECT_END = 0x7d;

const isSpace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/** The most bytes of a document's own, beside its rows, that are read. */
const AROUND_BYTES = 16 * 1024 * 1024;

/**
 * The rows of one JSON document, each an array, read as they arrive: the
 * document itself (`[["1"],["2"]]`), or the array of one of its keys, with
 * what the service says of them around it
 * (`{"columns":[…],"rows":[["1"],["2"]],"next":2}`). A whole answer of
 * rows is never held: `before` reads up to the first row, `row` one after
 * another, and `after` what follows the last.
 *
 * A document that is not JSON, or ends before it should, rejects with a
 * `SyntaxError`.
 */
export class JsonRows extends RowPieces {
  readonly #key: Buffer;
  /** The document's text with its rows left out, and how many bytes it holds. */
  readonly #around: Buffer[] = [];
  #aroundBytes = 0;
  /** What closes each array and object open where the reading is, outermost first. */
  readonly #open: number[] = [];
  /** Whether the document's own value has begun. */
  #begun = false;
  /** Whether the reading is among the rows. */
  #inRows = false;
  /** Whether the document has rows: the array read by `row` was found. */
  #found = false;
  /** Within a row, how many of its arrays and objects are open. */
  #depth = 0;
  #inString = false;
  #escaped = false;
  /** How much of `#key` the string being read has matched; -1 where it differs. */
  #matched = -1;
  /** Whether what was last read is the string `#key`, and whether it was one a colon followed. */
  #named = false;
  #keyed = false;

  /** `key`: the key whose array holds the rows, where the document is not that array itself. */
  constructor(stream: Readable, key: string, room?: RunRoom) {
    super(stream, room);
    this.#key = Buffer.from(key, "utf8");
  }

  /** Whether the document has rows, known once `before` has resolved. */
  get found(): boolean {
    return this.#found;
  }

  /**
   * The document as far as its rows, which are left out of it (`[]`); all
   * of it where it has none.
   */
  async before(): Promise<unknown> {
    // What is still open closes after the rows; a document without them must close by itself.
    const closing = (await this.#scan()) ? [...this.#open].reverse() : [];
    return JSON.parse(Buffer.concat([...this.#around, Buffer.from(closing)]).toString("utf8"));
  }

  /**
   * The next row's text; null after the last; `TOO_LONG` for one of more
   * than `limit` bytes and `NO_ROOM` for one the room could not take, after
   * either of which nothing more is read. A stream that fails (a
   * connection closed early) rejects; so does a refusal of the room it
   * waited for.
   */
  async row(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    while (this.#inRows) {
      const { piece } = this;
      if (piece !== null && this.#reachesRow(piece)) {
        const end = this.#rowEnd(piece);
        const part = piece.subarray(this.offset, end < 0 ? piece.length : end);
        if (this.held + part.length > limit) {
          this.#inRows = false;
          return this.stop(TOO_LONG);
        }
        if (end >= 0) {
          this.offset = end;
          return this.take(part);
        }
        this.piece = null;
        const refused = this.keep(part);
        if (refused !== null) {
          this.#inRows = false;
          return refused;
        }
      }
      if (!this.#inRows) break;
      if (this.done) throw new SyntaxError("The document ended among its rows.");
      await this.readOn(true);
    }
    return null;
  }

  /** The whole document without its rows, once `row` has given the last of them. */
  async after(): Promise<unknown> {
    if (await this.#scan()) throw new SyntaxError("The document holds its rows twice.");
    return JSON.parse(Buffer.concat(this.#around).toString("utf8"));
  }

  /** Reads the document on to where its rows begin (true), or to its end. */
  async #scan(): Promise<boolean> {
    for (;;) {
      const { piece } = this;
      if (piece !== null) {
        let at = this.offset;
        while (at < piece.length && !this.#entersRows(piece[at] as number)) at++;
        this.#keepAround(piece.subarray(this.offset, at));
        if (at < piece.length) {
          this.offset = at + 1;
          this.#keepAround(Buffer.from([ARRAY, ARRAY_END]));
          this.#inRows = true;
          this.#found = true;
          return true;
        }
        this.piece = null;
      }
      if (this.done) return false;
      await this.readOn(false);
    }
  }

  #keepAround(part: Buffer): void {
    this.#aroundBytes += part.length;
    if (this.#aroundBytes > AROUND_BYTES) {
      this.destroy();
      throw new SyntaxError("The document says more beside its rows than is read.");
    }
    if (part.length > 0) this.#around.push(part);
  }

  /** Reads one byte outside the rows: whether it opens the array that holds them. */
  #entersRows(byte: number): boolean {
    if (this.#inString) {
      if (this.#escaped) this.#escaped = false;
      else if (byte === BACKSLASH) {
        this.#escaped = true;
        this.#matched = -1;
      } else if (byte === QUOTE) {
        this.#inString = false;
        this.#named = this.#matched === this.#key.length;
      } else {
        const matches = this.#matched >= 0 && byte === this.#key[this.#matched];
        this.#matched = matches ? this.#matched + 1 : -1;
      }
      return false;
    }
    if (isSpace(byte)) return false;
    const keyed = this.#keyed;
    const whole = !this.#begun;
    this.#keyed = byte === COLON && this.#named;
    this.#named = false;
    this.#begun = true;
    switch (byte) {
      case QUOTE:
        this.#inString = true;
        this.#matched = 0;
        return false;
      case ARRAY:
        if (keyed || whole) return true;
        this.#open.push(ARRAY_END);
        return false;
      case OBJECT:
        this.#open.push(OBJECT_END);
        return false;
      case ARRAY_END:
      case OBJECT_END:
        this.#open.pop();
        return false;
      default:
        return false;
    }
  }

  /**
   * Whether `piece` has a part of a row at `offset`: the one being read, or
   * the next, after what separates them. False at the piece's end, and at
   * the end of the rows.
   */
  #reachesRow(piece: Buffer): boolean {
    if (this.#depth > 0) return true;
    let at = this.offset;
    while (at < piece.length && (isSpace(piece[at] as number) || piece[at] === COMMA)) at++;
    this.offset = at;
    if (at === piece.length) {
      this.piece = null;
      return false;
    }
    if (piece[at] === ARRAY) return true;
    if (piece[at] !== ARRAY_END) throw new SyntaxError("A row of the document is not an array.");
    this.offset = at + 1;
    this.#inRows = false;
    return false;
  }

  /** Where the row being read ends in `piece`, after its last byte; -1 where it goes on past it. */
  #rowEnd(piece: Buffer): number {
    for (let at = this.offset; at < piece.length; at++) {
      const byte = piece[at];
      if (this.#inString) {
        if (this.#escaped) this.#escaped = false;
        else if (byte === BACKSLASH) this.#escaped = true;
        else if (byte === QUOTE) this.#inString = false;
      } else if (byte === QUOTE) this.#inString = true;
      else if (byte === ARRAY || byte === OBJECT) this.#depth += 1;
      else if (byte === ARRAY_END || byte === OBJECT_END) {
        this.#depth -= 1;
        if (this.#depth === 0) return at + 1;
      }
    }
    return -1;
  }
}
