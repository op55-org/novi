import type { Readable } from "node:stream";
import { READ_SLACK } from "./batch-bytes.ts";
import { NO_ROOM, TOO_LONG } from "./lines.ts";
import type { RunRoom } from "./room.ts";

/** Which JSON document `JsonRows` reads. */
export interface JsonRowsOptions {
  /**
   * Where the rows are: the keys from the document's object to the array of
   * them (`["ResultSet", "Rows"]`), each of an object within the one before;
   * none where the document is itself that array. What an array holds has no
   * such path, whatever its keys.
   */
  rows: readonly string[];
  /** Values read past and left out of the document, `null` in their place: each the keys to it, as those of `rows`. */
  skip?: readonly (readonly string[])[];
  /** The most bytes the document may hold besides its rows and what is skipped. */
  documentBytes: number;
}

/** The error for an answer that is not the document `JsonRows` was told to read. */
export class UnreadableAnswer extends Error {}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const SMALL_N = 0x6e;
const SMALL_U = 0x75;

const isSpace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/**
 * The most values within values an answer may hold, its rows' own among
 * them. A nested type takes about five to be described, so types of some
 * twenty levels are read.
 */
const DEEPEST = 100;

/**
 * The most values within values that one read past may hold. Nothing parses
 * it, so its depth costs a flag each; a query's plan nests two for a stage.
 */
const DEEPEST_SKIPPED = 10_000;

/** A JSON value that is no string, object, or array. */
const SCALAR = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
/** The most characters of one: no service writes a number near as long. */
const SCALAR_CHARACTERS = 1000;

const isScalar = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) || // 0 to 9
  (byte >= 0x61 && byte <= 0x7a) || // a to z
  byte === 0x2d || // -
  byte === 0x2b || // +
  byte === 0x2e || // .
  byte === 0x45; // E

const isHex = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) ||
  (byte >= 0x41 && byte <= 0x46) ||
  (byte >= 0x61 && byte <= 0x66);

/** What may follow a backslash in a text, but for the `u` of four hexadecimal digits. */
const ESCAPES: ReadonlySet<number> = new Set(Buffer.from('"\\/bfnrt'));

/** An object or array the document is inside of. */
interface Frame {
  array: boolean;
  /** An object's keys so far: one named again would hide what it said first. */
  keys: Set<string>;
  /** An object's key whose value is being read. */
  key: string;
  /** Whether an object's next string is a key. */
  naming: boolean;
}

const pathOf = (keys: readonly string[]): string => JSON.stringify(keys);

/** The path of the value the document is at inside of `frames`; null within an array, where none is named. */
const placeIn = (frames: readonly Frame[]): string | null =>
  frames.some((each) => each.array) ? null : pathOf(frames.map((each) => each.key));

const tooDeep = () => new UnreadableAnswer("An answer holds values nested deeper than Novi reads.");

const notJson = () => new UnreadableAnswer("An answer is not JSON.");

/**
 * Reads past exactly one JSON value, however its pieces fall, and keeps
 * nothing of it. It is held to JSON's grammar, the separators within it
 * included: a value whose end is only guessed at takes what follows it along
 * unseen, be it the error of the statement that was asked about.
 */
class ReadPast {
  /** The containers open around the next byte: true for an array. */
  readonly #open: boolean[] = [];
  /** What may come next: a value, one or an array's end, a key, one or an object's end, a colon, or a comma or an end. */
  #due: "value" | "first" | "key" | "keys" | "colon" | "comma" = "value";
  #inText = false;
  /** What an escape in a text still wants: its letter (5), or so many hexadecimal digits. */
  #escape = 0;
  /** The number or word being read. */
  #scalar = "";

  /** Reads `piece` from `at` on, and gives where the value ended in it; null where it goes on after it. */
  read(piece: Buffer, from: number): number | null {
    for (let at = from; at < piece.length; at++) {
      const byte = piece[at] as number;
      if (this.#inText) {
        if (!this.#textEnds(byte)) continue;
        if (this.#due === "key" || this.#due === "keys") this.#due = "colon";
        else if (this.#valueEnds()) return at + 1;
        continue;
      }
      if (this.#scalar !== "") {
        if (isScalar(byte) && this.#scalar.length < SCALAR_CHARACTERS) {
          this.#scalar += String.fromCharCode(byte);
          continue;
        }
        if (!SCALAR.test(this.#scalar)) throw notJson();
        this.#scalar = "";
        // The byte after it is no part of it.
        if (this.#valueEnds()) return at;
      }
      if (!isSpace(byte) && this.#take(byte)) return at + 1;
    }
    return null;
  }

  /** Takes a byte between texts and scalars; whether it ends the value. */
  #take(byte: number): boolean {
    const due = this.#due;
    const array = this.#open.at(-1);
    if (due === "comma") {
      if (byte === COMMA) this.#due = array ? "value" : "key";
      else return this.#closes(byte);
    } else if (due === "colon") {
      if (byte !== COLON) throw notJson();
      this.#due = "value";
    } else if (due === "key" || due === "keys") {
      if (byte === QUOTE) this.#inText = true;
      else if (due === "keys") return this.#closes(byte);
      else throw notJson();
    } else if (byte === QUOTE) this.#inText = true;
    else if (byte === OPEN_ARRAY || byte === OPEN_OBJECT) {
      if (this.#open.length >= DEEPEST_SKIPPED) throw tooDeep();
      this.#open.push(byte === OPEN_ARRAY);
      this.#due = byte === OPEN_ARRAY ? "first" : "keys";
    } else if (due === "first" && byte === CLOSE_ARRAY) return this.#closes(byte);
    else if (isScalar(byte)) this.#scalar = String.fromCharCode(byte);
    else throw notJson();
    return false;
  }

  /** Closes the innermost container, which `byte` has to be the end of; whether that ends the value. */
  #closes(byte: number): boolean {
    const array = this.#open.pop();
    if (byte !== (array ? CLOSE_ARRAY : CLOSE_OBJECT)) throw notJson();
    return this.#valueEnds();
  }

  /** Takes a byte of a text; whether it ends it. */
  #textEnds(byte: number): boolean {
    if (this.#escape === 5) {
      if (byte !== SMALL_U && !ESCAPES.has(byte)) throw notJson();
      this.#escape = byte === SMALL_U ? 4 : 0;
    } else if (this.#escape > 0) {
      if (!isHex(byte)) throw notJson();
      this.#escape -= 1;
    } else if (byte === BACKSLASH) this.#escape = 5;
    else if (byte === QUOTE) {
      this.#inText = false;
      return true;
    } else if (byte < 0x20) throw notJson();
    return false;
  }

  /** Goes on after a value that ended; whether it was the whole of it. */
  #valueEnds(): boolean {
    this.#due = "comma";
    return this.#open.length === 0;
  }
}

/**
 * The rows of one JSON document whose rows are an array somewhere inside
 * it, for services that answer a page at a time: each row's JSON text as it
 * arrives, never the page whole. Around the rows, `head` gives what came
 * before them (the columns, where the service writes them first) and
 * `rest`, once they have been read, the whole document with the rows left
 * out (the next page, an error).
 *
 * Rows are taken in as `Lines` takes lines in: at most `limit` bytes of
 * each, counted in the run's room as their pieces are kept, and the stream
 * read on only with room for another piece, so until then the rest waits at
 * the service. The document around them is no row and is not counted; it is
 * bounded by `documentBytes`.
 *
 * An answer that is not such a document is refused (`UnreadableAnswer`), and
 * never read as one with fewer rows or without its error: rows that are no
 * list or `null`, a second list of them, two rows without a comma between
 * them or a comma with no row beside it, an object that names a key twice,
 * values nested past `DEEPEST`, and what is skipped where it is not exactly
 * one JSON value. A row's own text is only told apart from the next; whoever
 * parses it refuses what is no JSON.
 */
export class JsonRows {
  readonly #stream: Readable;
  readonly #room: RunRoom | null;
  readonly #iterator: AsyncIterator<Buffer>;
  readonly #rows: string;
  readonly #skip: ReadonlySet<string>;
  readonly #documentBytes: number;
  /** The piece being read, and where its unread part starts. */
  #piece: Buffer | null = null;
  #offset = 0;
  /** Where reading is: around the rows, among them, or past the document's end. */
  #at: "around" | "rows" | "end" = "around";
  /** Whether the document has named its rows, and whether it has a list of them. */
  #named = false;
  #found = false;
  /** What may come next among the rows, where they do not end: any row, a comma, or the row after one. */
  #due: "first" | "comma" | "row" = "first";
  /** The document without its rows, and its bytes. */
  readonly #kept: Buffer[] = [];
  #keptBytes = 0;
  readonly #frames: Frame[] = [];
  /** The pieces of the row being read, and how many bytes they hold. */
  #pieces: Buffer[] = [];
  #held = 0;

  constructor(stream: Readable, options: JsonRowsOptions, room?: RunRoom) {
    this.#stream = stream;
    this.#room = room ?? null;
    this.#iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    this.#rows = pathOf(options.rows);
    this.#skip = new Set((options.skip ?? []).map(pathOf));
    this.#documentBytes = options.documentBytes;
  }

  /** Bytes of the row being read that are kept, and counted in the room. */
  get held(): number {
    return this.#held;
  }

  /** Bytes of the row `NO_ROOM` was given for, as far as it had arrived. */
  dropped = 0;

  /** Whether what was read so far has a list of rows, be it an empty one. */
  get found(): boolean {
    return this.#found;
  }

  /** The document as far as its first row, or all of it where it has none. */
  async head(): Promise<unknown> {
    if (this.#at === "around") await this.#around();
    let text = Buffer.concat(this.#kept).toString("utf8");
    for (let index = this.#frames.length - 1; index >= 0; index--) {
      text += this.#frames[index]?.array ? "]" : "}";
    }
    return parsed(text);
  }

  /**
   * The next row's JSON text; null once there are no more; `TOO_LONG` for a
   * row of more than `limit` bytes, and `NO_ROOM` for one the room could not
   * take, after either of which nothing more is read. A stream that fails
   * rejects, and so does a refusal of the room it waited for.
   */
  async next(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    if (this.#at === "around") await this.#around();
    if (this.#at !== "rows") return null;
    if (!(await this.#rowStarts())) return null;
    let depth = 0;
    let inText = false;
    let escaped = false;
    for (;;) {
      const piece = this.#piece;
      if (piece === null) {
        await this.#readOn(true);
        continue;
      }
      const from = this.#offset;
      let at = from;
      let ended = false;
      while (at < piece.length && !ended) {
        const byte = piece[at++];
        if (inText) {
          if (escaped) escaped = false;
          else if (byte === BACKSLASH) escaped = true;
          else if (byte === QUOTE) inText = false;
        } else if (byte === QUOTE) inText = true;
        else if (byte === OPEN_ARRAY || byte === OPEN_OBJECT) {
          depth += 1;
          if (depth > DEEPEST) throw tooDeep();
        } else if (byte === CLOSE_ARRAY || byte === CLOSE_OBJECT) {
          depth -= 1;
          ended = depth === 0;
        }
      }
      const part = piece.subarray(from, at);
      if (this.#held + part.length > limit) return this.#stop(TOO_LONG);
      if (ended) {
        this.#offset = at;
        this.#due = "comma";
        const row = this.#pieces.length === 0 ? part : Buffer.concat([...this.#pieces, part]);
        const text = row.toString("utf8");
        this.#drop();
        return text;
      }
      this.#piece = null;
      if (this.#room !== null && !this.#room.take(part.length)) {
        this.dropped = this.#held + part.length;
        return this.#stop(NO_ROOM);
      }
      this.#pieces.push(part);
      this.#held += part.length;
    }
  }

  /** The whole document without its rows, read to its end; its rows must have been read. */
  async rest(): Promise<unknown> {
    if (this.#at === "rows") throw new Error("An answer's rows are read before what follows them.");
    while (this.#at !== "end") await this.#around();
    return parsed(Buffer.concat(this.#kept).toString("utf8"));
  }

  destroy(): void {
    this.#drop();
    this.#stream.destroy();
  }

  /** Whether a row starts where reading is, past the spaces and the comma before it; else the rows ended. */
  async #rowStarts(): Promise<boolean> {
    for (;;) {
      const piece = this.#piece;
      if (piece === null) {
        await this.#readOn(true);
        continue;
      }
      while (this.#offset < piece.length) {
        const byte = piece[this.#offset] as number;
        const due = this.#due;
        if ((byte === OPEN_ARRAY || byte === OPEN_OBJECT) && due !== "comma") return true;
        if (byte === CLOSE_ARRAY && due !== "row") {
          // The bracket belongs to the document, which goes on after it.
          this.#at = "around";
          return false;
        }
        if (byte === COMMA && due === "comma") this.#due = "row";
        else if (!isSpace(byte)) {
          throw new UnreadableAnswer("An answer's rows are not a list of rows.");
        }
        this.#offset += 1;
      }
      this.#piece = null;
    }
  }

  /** Reads the document around the rows: to the first of them, or to its end. */
  async #around(): Promise<void> {
    const frames = this.#frames;
    let inText = false;
    let escaped = false;
    /** The bytes of a key being read. */
    let key: number[] | null = null;
    /** The value being skipped; null while none is. */
    let skipped: ReadPast | null = null;
    /**
     * Whether a value of an object, or the document's own, starts at the
     * next byte that is no space.
     */
    let valued = this.#keptBytes === 0;
    for (;;) {
      const piece = this.#piece;
      if (piece === null) {
        if (await this.#readOn(false)) continue;
        if (frames.length > 0 || this.#keptBytes === 0) {
          throw new UnreadableAnswer("An answer ended before its end.");
        }
        this.#at = "end";
        return;
      }
      let at = this.#offset;
      /** Where what is kept of this piece starts; null while nothing is kept. */
      let from = skipped === null ? at : null;
      while (at < piece.length) {
        if (skipped !== null) {
          const end = skipped.read(piece, at);
          if (end === null) break;
          // What follows the value is the document's again.
          skipped = null;
          at = end;
          from = end;
          continue;
        }
        const byte = piece[at] as number;
        const frame = frames[frames.length - 1];
        if (inText) {
          if (!escaped && byte === QUOTE) {
            inText = false;
            if (key !== null && frame !== undefined) {
              frame.key = String(parsed(`"${Buffer.from(key).toString("utf8")}"`));
              if (frame.keys.has(frame.key)) {
                throw new UnreadableAnswer("An answer names something twice.");
              }
              frame.keys.add(frame.key);
              key = null;
            }
          } else key?.push(byte);
          escaped = !escaped && byte === BACKSLASH;
          at += 1;
          continue;
        }
        if (isSpace(byte)) {
          at += 1;
          continue;
        }
        if (valued) {
          valued = false;
          const path = placeIn(frames);
          if (path !== null && this.#skip.has(path)) {
            this.#keep(piece.subarray(from ?? at, at));
            this.#keep(Buffer.from("null"));
            from = null;
            skipped = new ReadPast();
            continue;
          }
          if (path === this.#rows) {
            if (this.#named) throw new UnreadableAnswer("An answer has its rows twice.");
            this.#named = true;
            // Only `null` begins so; what else might is refused as the document is parsed.
            if (byte !== OPEN_ARRAY && byte !== SMALL_N) {
              throw new UnreadableAnswer("An answer's rows are not a list of rows.");
            }
            if (byte === OPEN_ARRAY) {
              this.#keep(piece.subarray(from ?? at, at + 1));
              frames.push({ array: true, keys: new Set(), key: "", naming: false });
              this.#offset = at + 1;
              this.#at = "rows";
              this.#found = true;
              return;
            }
          }
        }
        if (byte === QUOTE) {
          inText = true;
          if (frame?.naming) key = [];
        } else if (byte === OPEN_ARRAY || byte === OPEN_OBJECT) {
          const array = byte === OPEN_ARRAY;
          if (frames.length >= DEEPEST) throw tooDeep();
          frames.push({ array, keys: new Set(), key: "", naming: !array });
        } else if (byte === CLOSE_ARRAY || byte === CLOSE_OBJECT) frames.pop();
        else if (byte === COLON && frame !== undefined) {
          frame.naming = false;
          valued = true;
        } else if (byte === COMMA && frame !== undefined) frame.naming = !frame.array;
        at += 1;
      }
      if (from !== null) this.#keep(piece.subarray(from));
      this.#piece = null;
    }
  }

  /** Keeps `bytes` of the document, within its bound. */
  #keep(bytes: Buffer): void {
    if (bytes.length === 0) return;
    this.#keptBytes += bytes.length;
    if (this.#keptBytes > this.#documentBytes) {
      this.destroy();
      throw new UnreadableAnswer("An answer holds more around its rows than Novi reads.");
    }
    this.#kept.push(bytes);
  }

  /**
   * Reads the next piece off the stream; false once it has ended. Among the
   * rows, only once the room has room for another piece; a refusal of that
   * room rejects.
   */
  async #readOn(row: boolean): Promise<boolean> {
    const room = this.#room;
    if (row && room !== null && room.held - room.taken < READ_SLACK) {
      try {
        await room.ask(READ_SLACK);
      } catch (error) {
        this.destroy();
        throw error;
      }
    }
    const { done, value } = await this.#iterator.next();
    if (done) {
      if (row) throw new UnreadableAnswer("An answer ended among its rows.");
      return false;
    }
    this.#piece = value;
    this.#offset = 0;
    return true;
  }

  /** Stops reading: what is held is dropped, and the stream is not read further. */
  #stop<T extends typeof TOO_LONG | typeof NO_ROOM>(why: T): T {
    this.#at = "end";
    this.#piece = null;
    this.destroy();
    return why;
  }

  /** Forgets the pieces held, given back in the room. */
  #drop(): void {
    if (this.#held > 0) this.#room?.take(-this.#held);
    this.#pieces = [];
    this.#held = 0;
  }
}

/** `text` as JSON, or the error of an answer Novi cannot read. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw notJson();
  }
}
