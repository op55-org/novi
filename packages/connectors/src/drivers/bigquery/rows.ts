import type { Readable } from "node:stream";
import { READ_SLACK } from "../../batch-bytes.ts";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
import type { RunRoom } from "../../room.ts";
import { SaidBack, UnreadableAnswer } from "./json.ts";
import { whileItComes } from "./silence.ts";

/**
 * The most bytes of an answer that are not rows (the schema, the job's
 * name, the token of the next page): a table may have ten thousand columns.
 * They are the statement's columns, not its rows, so no room counts them.
 */
const ENVELOPE_BYTES = 16 * 1024 * 1024;

const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_LIST = 0x5b;
const BACKSLASH = 0x5c;
const CLOSE_LIST = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

const isSpace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/**
 * One page of a statement's results, read as it arrives: an object whose
 * `rows` member holds a row for each item. `open` reads up to the first row,
 * `row` gives each as its JSON text, and everything else of the answer
 * (`envelope`) is kept beside them, whatever order the members come in.
 *
 * As `Lines` does for a line per row, each row is counted in its run's room
 * as its pieces are kept, the answer is read on only with room for another
 * piece, a row of more than the bytes allowed is not built, and each byte is
 * scanned once. An answer that stops coming ends (`whileItComes`), so its
 * statement's place is not held until the run's own limit.
 */
export class PageReader {
  readonly #stream: Readable;
  readonly #room: RunRoom | null;
  readonly #token: string | null;
  readonly #iterator: AsyncIterator<Buffer>;
  readonly #decoder = new TextDecoder();
  #piece: Buffer | null = null;
  #offset = 0;
  /** Reading what is around the rows, the rows, or nothing more. */
  #mode: "around" | "rows" | "done" = "around";
  /** Whether the answer's rows were come to: it has them once. */
  #hadRows = false;
  #around: Buffer[] = [];
  #aroundBytes = 0;
  /** How many lists and objects enclose the next byte: of the answer around the rows, of a row within one. */
  #depth = 0;
  #inText = false;
  #escaped = false;
  /** The text last read at the answer's own level, and the member's name it was, once a colon followed. */
  #word = "";
  #name = "";
  /** The pieces of the row being read. */
  #pieces: Buffer[] = [];
  #held = 0;
  #inRow = false;
  /** What may come between rows: a row or the list's end first, a comma or its end after one, and a row after that. */
  #due: "first" | "comma" | "row" = "first";

  /** `token` is what the request for the page carried: a page that holds it is refused (`SaidBack`). */
  constructor(stream: Readable, room?: RunRoom, token?: string) {
    this.#stream = stream;
    this.#room = room ?? null;
    this.#token = token ?? null;
    this.#iterator = whileItComes(stream);
  }

  /** Bytes of the row being read that are kept, and counted in the room. */
  get held(): number {
    return this.#held;
  }

  /** Bytes of the row `NO_ROOM` was given for, as far as it had arrived. */
  dropped = 0;

  /** Whether reading ended because the room refused what it waited for. */
  refused = false;

  /** Whether the rows have begun and not ended: there may be one to read. */
  get inRows(): boolean {
    return this.#mode === "rows";
  }

  /** Reads what comes before the first row; everything, where there are no rows. */
  open(): Promise<void> {
    return this.#readAround();
  }

  /**
   * What the answer holds beside its rows, as far as it was read: all of it
   * once `row` gave null, and what came before the rows until then.
   */
  envelope(): unknown {
    const text = this.#clean(
      `${this.#decoder.decode(Buffer.concat(this.#around))}${this.#mode === "rows" ? "]}" : ""}`,
    );
    try {
      return JSON.parse(text);
    } catch {
      throw new UnreadableAnswer("The answer is not JSON.");
    }
  }

  /**
   * The next row's JSON; null once there are no more and the rest of the
   * answer was read; `TOO_LONG` for one of more than `limit` bytes and
   * `NO_ROOM` for one the room could not take, after which nothing more is
   * read. An answer cut short rejects, and so does a refused room.
   */
  row(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    return this.#nextRow(limit, true);
  }

  /** Reads to the answer's end and keeps none of its rows, whatever their size. */
  async skip(): Promise<void> {
    while ((await this.#nextRow(Number.POSITIVE_INFINITY, false)) !== null) {
      // Passed over.
    }
  }

  async #nextRow(
    limit: number,
    keep: boolean,
  ): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    while (this.#mode === "rows") {
      const piece = this.#piece;
      if (piece === null || this.#offset >= piece.length) {
        await this.#readOn(true);
        continue;
      }
      if (!this.#inRow) {
        const byte = piece[this.#offset] as number;
        if (isSpace(byte)) {
          this.#offset++;
          continue;
        }
        if (byte === COMMA && this.#due === "comma") {
          this.#due = "row";
          this.#offset++;
          continue;
        }
        if (byte === CLOSE_LIST && this.#due !== "row") {
          this.#keepAround(piece.subarray(this.#offset, this.#offset + 1));
          this.#offset++;
          this.#mode = "around";
          this.#name = "";
          await this.#readAround();
          return null;
        }
        if (byte !== OPEN_OBJECT || this.#due === "comma") {
          throw new UnreadableAnswer("The rows are not a list of objects.");
        }
        this.#due = "comma";
        this.#inRow = true;
        this.#depth = 0;
      }
      const start = this.#offset;
      const end = this.#endOfRow(piece);
      if (!keep) {
        this.#offset = end ?? piece.length;
        if (end === undefined) continue;
        this.#inRow = false;
        return "";
      }
      const part = piece.subarray(start, end ?? piece.length);
      if (this.#held + part.length > limit) return this.#stop(TOO_LONG);
      if (end === undefined) {
        this.#piece = null;
        if (this.#room !== null && !this.#room.take(part.length)) {
          this.dropped = this.#held + part.length;
          return this.#stop(NO_ROOM);
        }
        this.#pieces.push(part);
        this.#held += part.length;
        continue;
      }
      this.#offset = end;
      this.#inRow = false;
      return this.#take(part);
    }
    return null;
  }

  /** Where the row being read ends in `piece`, scanned from `#offset`; undefined where it goes on past it. */
  #endOfRow(piece: Buffer): number | undefined {
    for (let at = this.#offset; at < piece.length; at++) {
      const byte = piece[at] as number;
      if (this.#inText) {
        if (this.#escaped) this.#escaped = false;
        else if (byte === BACKSLASH) this.#escaped = true;
        else if (byte === QUOTE) this.#inText = false;
      } else if (byte === QUOTE) this.#inText = true;
      else if (byte === OPEN_OBJECT || byte === OPEN_LIST) this.#depth++;
      else if (byte === CLOSE_OBJECT || byte === CLOSE_LIST) {
        this.#depth--;
        if (this.#depth === 0) return at + 1;
      }
    }
    return undefined;
  }

  /** Reads what is around the rows, to where they begin or to the answer's end. */
  async #readAround(): Promise<void> {
    // After the rows, the answer's own object is still open.
    this.#depth = this.#around.length === 0 ? 0 : 1;
    while (this.#mode === "around") {
      const piece = this.#piece;
      if (piece === null || this.#offset >= piece.length) {
        await this.#readOn(false);
        continue;
      }
      const start = this.#offset;
      const end = this.#scanAround(piece);
      this.#keepAround(piece.subarray(start, end));
      this.#offset = end;
    }
    if (this.#mode === "done") await this.#readToEnd();
  }

  /** Reads what follows the answer, which is at most a line's end, so its connection serves the next request. */
  async #readToEnd(): Promise<void> {
    let rest = this.#piece?.subarray(this.#offset) ?? Buffer.alloc(0);
    this.#piece = null;
    for (;;) {
      if (!rest.every(isSpace)) throw new UnreadableAnswer("Text follows the answer.");
      const { done, value } = await this.#iterator.next();
      if (done) return;
      rest = value;
    }
  }

  /** Scans `piece` from `#offset` to where the rows begin, the answer ends, or the piece does; the index after it. */
  #scanAround(piece: Buffer): number {
    for (let at = this.#offset; at < piece.length; at++) {
      const byte = piece[at] as number;
      if (this.#inText) {
        if (this.#escaped) this.#escaped = false;
        else if (byte === BACKSLASH) this.#escaped = true;
        else if (byte === QUOTE) this.#inText = false;
        else if (this.#depth === 1 && this.#word.length < 8) {
          this.#word += String.fromCharCode(byte);
        }
        continue;
      }
      if (isSpace(byte)) continue;
      if (this.#depth === 0 && byte !== OPEN_OBJECT) {
        throw new UnreadableAnswer("The answer is not an object.");
      }
      if (byte === QUOTE) {
        this.#inText = true;
        if (this.#depth === 1) this.#word = "";
      } else if (byte === COLON && this.#depth === 1) this.#name = this.#word;
      else if (byte === COMMA && this.#depth === 1) this.#name = "";
      else if (byte === OPEN_LIST && this.#depth === 1 && this.#name === "rows") {
        if (this.#hadRows) throw new UnreadableAnswer("The answer has its rows twice.");
        this.#hadRows = true;
        this.#mode = "rows";
        return at + 1;
      } else if (byte === OPEN_OBJECT || byte === OPEN_LIST) this.#depth++;
      else if (byte === CLOSE_OBJECT || byte === CLOSE_LIST) {
        this.#depth--;
        if (this.#depth === 0) {
          this.#mode = "done";
          return at + 1;
        }
      }
    }
    return piece.length;
  }

  #keepAround(part: Buffer): void {
    this.#aroundBytes += part.length;
    if (this.#aroundBytes > ENVELOPE_BYTES) {
      this.destroy();
      throw new UnreadableAnswer("The answer's description of its columns is too large.");
    }
    // Copied, so a few bytes do not keep a whole piece of the network's alive.
    this.#around.push(Buffer.from(part));
  }

  /** Reads the next piece off the stream, with room for it where `wait` says so. */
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
    if (done) throw new UnreadableAnswer("The answer ended early.");
    this.#piece = value;
    this.#offset = 0;
  }

  /** The row made of the pieces held and `last`, which ends it; given back in the room. */
  #take(last: Buffer): string {
    const bytes = this.#pieces.length === 0 ? last : Buffer.concat([...this.#pieces, last]);
    this.#drop();
    return this.#clean(this.#decoder.decode(bytes));
  }

  /** `text`, unless it says the request's token back. */
  #clean(text: string): string {
    if (this.#token !== null && text.includes(this.#token)) throw new SaidBack();
    return text;
  }

  #stop<T extends typeof TOO_LONG | typeof NO_ROOM>(why: T): T {
    this.destroy();
    return why;
  }

  #drop(): void {
    this.#room?.take(-this.#held);
    this.#pieces = [];
    this.#held = 0;
  }

  /** Stops reading: what is held is dropped, and the rest of the answer is not read. */
  destroy(): void {
    this.#drop();
    this.#mode = "done";
    this.#piece = null;
    this.#stream.destroy();
  }
}
