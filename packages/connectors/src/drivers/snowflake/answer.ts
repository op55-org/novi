import type { Hash } from "node:crypto";
import type { Readable } from "node:stream";
import { NoviError } from "@novi/core";
import { READ_SLACK } from "../../batch-bytes.ts";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
import { ReadPast } from "../../read-past.ts";
import type { RunRoom } from "../../room.ts";
import type { Secrets } from "./secrets.ts";
import type { ApiColumn } from "./types.ts";

/**
 * An answer of the SQL API holding rows, read as it arrives: one JSON object
 * whose `data` is an array of rows, each an array of text or null, after
 * what describes them (`resultSetMetaData`). A partition may hold many
 * megabytes, so it is never built whole: a row's bytes are kept, parsed, and
 * dropped before the next row's are read.
 *
 * What nothing is made of is passed over as exactly one JSON value
 * (`ReadPast`): one whose end was guessed at could take what follows it
 * along, a code that says the statement failed among it. What is not the
 * API's shape is refused.
 */

/** The most bytes of an answer's description: some tens of thousands of columns. */
const DESCRIPTION_BYTES = 8 * 1024 * 1024;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const isSpace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/** What an answer says of the whole result. */
export interface Description {
  columns: ApiColumn[];
  /** Rows in the whole result. */
  rowCount: number;
  /** The rows of each partition, in order, at least one; the first is in the statement's own answer. */
  partitions: number[];
}

/** The parts of an answer that come before its rows. */
export interface AnswerHead {
  description: Description | null;
  /** Whether the rows follow; false where the answer has none, or they came before the description. */
  rows: boolean;
}

const UNREADABLE =
  "Snowflake sent an answer Novi cannot read. Try again; if it happens again, report it with the query's ID from Snowflake's query history.";

/** An answer that is not the JSON the API documents. */
export const unreadableAnswer = (): NoviError => new NoviError("query-failed", UNREADABLE);

/** A row that is not a text or null for each column, in an answer that is otherwise as documented. */
export class UnreadableRow extends NoviError {
  constructor() {
    super("query-failed", UNREADABLE);
  }
}

/** An answer that stopped before its end. */
export const endedEarly = (): NoviError =>
  new NoviError(
    "query-failed",
    "Snowflake stopped sending this result before its end. Run the question again.",
  );

/** A text the API gives, or null where it says nothing; anything else is no answer of its. */
function textOf(value: unknown): string | null {
  if (value === null || typeof value === "string") return value;
  throw unreadableAnswer();
}
const countOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The rows each partition is said to hold; one answer that names no partition holds them all. */
function partitionsOf(info: unknown, rowCount: number): number[] {
  if (info === undefined || info === null) return [rowCount];
  if (!Array.isArray(info)) throw unreadableAnswer();
  if (info.length === 0 && rowCount === 0) return [0];
  const counts = info.map((each: unknown) => (isObject(each) ? countOf(each.rowCount) : null));
  if (counts.length === 0 || counts.includes(null)) throw unreadableAnswer();
  return counts as number[];
}

/**
 * The description of a result, checked: the counts its rows are held to
 * have to be there, and what a column is called and typed holds none of
 * `secrets`. What the API leaves out of a column is null.
 */
function readDescription(value: unknown, secrets: Secrets): Description {
  if (!isObject(value) || !Array.isArray(value.rowType)) throw unreadableAnswer();
  const columns = value.rowType.map((column: unknown): ApiColumn => {
    if (
      !isObject(column) ||
      typeof column.name !== "string" ||
      typeof column.type !== "string" ||
      // Written into the type people read.
      !/^\w{1,40}$/.test(column.type)
    ) {
      throw unreadableAnswer();
    }
    secrets.check(column.name);
    secrets.check(column.type);
    return {
      name: column.name,
      type: column.type,
      length: countOf(column.length),
      precision: countOf(column.precision),
      scale: countOf(column.scale),
    };
  });
  const rowCount = countOf(value.numRows);
  if (rowCount === null || (value.format !== undefined && value.format !== "jsonv2")) {
    throw unreadableAnswer();
  }
  return { columns, rowCount, partitions: partitionsOf(value.partitionInfo, rowCount) };
}

/**
 * Reads one answer. `head` comes first, then `row` until it gives null.
 *
 * Given its run's room (`RunRoom`), it keeps the rules `Lines` keeps for a
 * server that writes a line a row: what it keeps of a row is counted as it
 * is kept and given back as the row is returned, the answer is read on only
 * with room for another piece (`READ_SLACK`), and each byte is scanned once.
 */
export class AnswerReader {
  readonly #stream: Readable;
  /** Null without one, and once no more rows are kept: what is read then is within `READ_SLACK`. */
  #room: RunRoom | null;
  readonly #secrets: Secrets;
  readonly #iterator: AsyncIterator<Buffer>;
  /** The piece being scanned, and where its unread part starts. */
  #piece: Buffer | null = null;
  #offset = 0;
  /** What is kept of the value being read, and its bytes. */
  #pieces: Buffer[] = [];
  #held = 0;
  /** Whether a row has been read, so that a comma comes before the next. */
  #between = false;
  #done = false;
  /** The names the answer has given so far: each is given once. */
  readonly #names = new Set<string>();

  constructor(stream: Readable, secrets: Secrets, room?: RunRoom) {
    this.#stream = stream;
    this.#secrets = secrets;
    this.#room = room ?? null;
    this.#iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  /** Bytes of the row being read that are kept, and counted in the room. */
  get held(): number {
    return this.#held;
  }

  /** The API's code for how the statement ended (`090001`), once it was read. */
  code: string | null = null;

  /** What Snowflake calls the statement the answer is of, once it was read. */
  handle: string | null = null;

  /** What the answer says of the whole result, once it was read. */
  description: Description | null = null;

  /** Takes the text of each row, given or passed over, where one is set. */
  digest: Hash | null = null;

  /** Bytes of the row `NO_ROOM` was given for, as far as it had arrived. */
  dropped = 0;

  /** Characters of all the rows given so far, as the API writes them. */
  given = 0;

  /**
   * Reads up to the rows. With `described` true the description was read
   * from another answer: rows are taken wherever they come. Otherwise rows
   * that come before the description are passed over, for the caller to ask
   * for them again.
   */
  async head(described = false): Promise<AnswerHead> {
    await this.#expect(OPEN_OBJECT);
    if ((await this.#peek()) === CLOSE_OBJECT) {
      this.#offset++;
      await this.#end();
      return { description: null, rows: false };
    }
    for (;;) {
      const name = await this.#name();
      if (
        name === "data" &&
        (described || this.description !== null) &&
        (await this.#peek()) === OPEN_ARRAY
      ) {
        this.#offset++;
        return { description: this.description, rows: true };
      }
      await this.#member(name);
      const next = await this.#peek();
      this.#offset++;
      if (next === CLOSE_OBJECT) {
        await this.#end();
        return { description: this.description, rows: false };
      }
      if (next !== COMMA) throw unreadableAnswer();
    }
  }

  /**
   * The next row's values; null once the rows have ended and the answer
   * with them; `TOO_LONG` for a row of more than `limit` bytes and `NO_ROOM`
   * for one the room could not take, which are read past: after either only
   * `toEnd` may be asked for. Rejects where the answer stops before its end,
   * and with the room's refusal.
   */
  async row(limit: number): Promise<unknown[] | null | typeof TOO_LONG | typeof NO_ROOM> {
    if (!(await this.#toRow())) return null;
    const text = await this.#value(limit);
    if (typeof text !== "string") {
      await this.#passRow();
      return text;
    }
    this.given += text.length;
    this.digest?.update(text);
    const row = parse(text);
    if (!Array.isArray(row)) throw unreadableAnswer();
    return row;
  }

  /** Reads past the rows that are left, keeping nothing of them, to the end of the answer; how many they were. */
  async toEnd(): Promise<number> {
    this.#room = null;
    let rows = 0;
    for (; await this.#toRow(); rows++) await this.#passRow();
    return rows;
  }

  /** Passes over a row, or over what is left of one a part of which is held. */
  async #passRow(): Promise<void> {
    const past = new ReadPast(unreadableAnswer);
    for (const piece of this.#pieces) {
      this.digest?.update(piece);
      if (past.read(piece, 0) !== null) throw unreadableAnswer();
    }
    this.#drop();
    this.#room = null;
    await this.#pass(past, this.digest);
  }

  /** Goes to where the next row starts; false once the rows have ended, and the answer with them. */
  async #toRow(): Promise<boolean> {
    let next = await this.#peek();
    if (next === CLOSE_ARRAY) {
      this.#offset++;
      await this.#rest();
      return false;
    }
    if (this.#between) {
      if (next !== COMMA) throw unreadableAnswer();
      this.#offset++;
      next = await this.#peek();
    }
    if (next !== OPEN_ARRAY) throw unreadableAnswer();
    this.#between = true;
    return true;
  }

  /** Reads what follows the rows, to the end of the answer. */
  async #rest(): Promise<void> {
    for (;;) {
      const next = await this.#peek();
      this.#offset++;
      if (next === CLOSE_OBJECT) return this.#end();
      if (next !== COMMA) throw unreadableAnswer();
      await this.#member(await this.#name());
    }
  }

  /** The name of the next member. One given twice would leave which of the two is meant unsaid. */
  async #name(): Promise<string> {
    const name = await this.#parsed();
    if (typeof name !== "string" || this.#names.has(name)) throw unreadableAnswer();
    this.#names.add(name);
    await this.#expect(COLON);
    return name;
  }

  /** Reads a member that is not the rows. */
  async #member(name: string): Promise<void> {
    if (name === "resultSetMetaData") {
      const text = await this.#text(DESCRIPTION_BYTES);
      if (text === null) {
        throw new NoviError(
          "query-failed",
          "This query has more columns than Novi reads. Choose fewer.",
        );
      }
      this.description = readDescription(parse(text), this.#secrets);
    } else if (name === "code") this.code = textOf(await this.#parsed());
    else if (name === "statementHandle") this.handle = textOf(await this.#parsed());
    else {
      await this.#peek();
      await this.#pass();
    }
  }

  /**
   * Reads to the end of the stream, so its connection can carry another
   * request. Only blanks may follow the answer.
   */
  async #end(): Promise<void> {
    for (;;) {
      const piece = this.#piece;
      for (; piece !== null && this.#offset < piece.length; this.#offset++) {
        if (!isSpace(piece[this.#offset] as number)) throw unreadableAnswer();
      }
      this.#piece = null;
      if (this.#done) return;
      await this.#readOn(false);
    }
  }

  /** The next byte that is not space, left unread. */
  async #peek(): Promise<number> {
    for (;;) {
      const piece = this.#piece;
      if (piece !== null) {
        while (this.#offset < piece.length) {
          const byte = piece[this.#offset] as number;
          if (!isSpace(byte)) return byte;
          this.#offset++;
        }
        this.#piece = null;
      }
      if (this.#done) throw endedEarly();
      await this.#readOn();
    }
  }

  async #expect(byte: number): Promise<void> {
    if ((await this.#peek()) !== byte) throw unreadableAnswer();
    this.#offset++;
  }

  /** The next value's text; null for one of more than `limit` bytes, or that the room could not take. */
  async #text(limit: number): Promise<string | null> {
    await this.#peek();
    const text = await this.#value(limit);
    return typeof text === "string" ? text : null;
  }

  /** The next value, a small one: exactly one, as JSON writes it. */
  async #parsed(): Promise<unknown> {
    const text = await this.#text(READ_SLACK);
    if (text === null) throw unreadableAnswer();
    return parse(text);
  }

  /** Passes over the next value, of any size, keeping nothing of it. */
  async #pass(past = new ReadPast(unreadableAnswer), digest: Hash | null = null): Promise<void> {
    for (;;) {
      if (this.#piece !== null) {
        const end = past.read(this.#piece, this.#offset);
        digest?.update(this.#piece.subarray(this.#offset, end ?? this.#piece.length));
        if (end !== null) {
          this.#offset = end;
          return;
        }
        this.#piece = null;
      }
      if (this.#done) throw endedEarly();
      await this.#readOn();
    }
  }

  /**
   * The JSON value that starts at the next byte, as text. Brackets are
   * counted outside strings, and text the JSON grammar does not allow is
   * left for the parser to refuse, which reads every value kept. Of one that
   * is too long, or that the room could not take, what was kept stays held,
   * and the rest unread.
   */
  async #value(limit: number): Promise<string | typeof TOO_LONG | typeof NO_ROOM> {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (;;) {
      const piece = this.#piece;
      if (piece !== null) {
        const from = this.#offset;
        const { length } = piece;
        let end = -1;
        let at = from;
        for (; at < length; at++) {
          const byte = piece[at] as number;
          if (inString) {
            if (escaped) escaped = false;
            else if (byte === BACKSLASH) escaped = true;
            else if (byte === QUOTE) {
              inString = false;
              if (depth === 0) {
                end = at + 1;
                break;
              }
            }
          } else if (byte === QUOTE) inString = true;
          else if (byte === OPEN_ARRAY || byte === OPEN_OBJECT) depth++;
          else if (byte === CLOSE_ARRAY || byte === CLOSE_OBJECT) {
            // At no depth it closes what the value is in: a bare word or number ends before it.
            if (depth === 0) {
              end = at;
              break;
            }
            depth--;
            if (depth === 0) {
              end = at + 1;
              break;
            }
          } else if (depth === 0 && (byte === COMMA || byte === COLON || isSpace(byte))) {
            end = at;
            break;
          }
        }
        const part = piece.subarray(from, end < 0 ? length : end);
        if (this.#held + part.length > limit) return TOO_LONG;
        if (end >= 0) {
          this.#offset = end;
          const whole = this.#pieces.length === 0 ? part : Buffer.concat([...this.#pieces, part]);
          this.#drop();
          return whole.toString("utf8");
        }
        if (part.length > 0) {
          if (this.#room !== null && !this.#room.take(part.length)) {
            this.dropped = this.#held + part.length;
            return NO_ROOM;
          }
          this.#pieces.push(part);
          this.#held += part.length;
        }
        this.#piece = null;
      }
      if (this.#done) throw endedEarly();
      await this.#readOn();
    }
  }

  /**
   * Reads the next piece; with `wait`, once the room has room for it, a
   * refusal of which ends the reading.
   */
  async #readOn(wait = true): Promise<void> {
    const room = this.#room;
    if (wait && room !== null && room.held - room.taken < READ_SLACK) {
      try {
        await room.ask(READ_SLACK);
      } catch (error) {
        this.destroy();
        throw error;
      }
    }
    const { done, value } = await this.#iterator.next();
    if (done) this.#done = true;
    else {
      this.#piece = value;
      this.#offset = 0;
    }
  }

  /** Forgets the pieces held, given back in the room. */
  #drop(): void {
    this.#room?.take(-this.#held);
    this.#pieces = [];
    this.#held = 0;
  }

  destroy(): void {
    this.#drop();
    this.#piece = null;
    this.#done = true;
    this.#stream.destroy();
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not with the parser's message, which quotes the text.
    throw unreadableAnswer();
  }
}
