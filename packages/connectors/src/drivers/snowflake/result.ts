import { createHash } from "node:crypto";
import type http from "node:http";
import { isDeepStrictEqual } from "node:util";
import { NoviError } from "@novi/core";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
import type { RunRoom } from "../../room.ts";
import { COMPLETE, cutBy } from "../../run-control.ts";
import type { RunEnd } from "../../types.ts";
import {
  AnswerReader,
  type Description,
  endedEarly,
  UnreadableRow,
  unreadableAnswer,
} from "./answer.ts";
import { bodyOf } from "./api.ts";
import { isTrouble, ServerError, SUCCEEDED, saysHowItEnded, TOO_LARGE } from "./failures.ts";
import type { Statement } from "./statement.ts";

/**
 * The rows of a statement that has ended, one partition after another: the
 * first is in the answer that said it ended, and each other is asked for
 * once the one before it was read, so nothing is read ahead.
 *
 * Every answer is held to what it says of itself: it is of this statement,
 * by its handle; its code is the one for success; its rows are as many as
 * were announced, for the partition and in all, each of them text or null
 * for every column; and where a later partition describes the result, it is
 * the same columns. A result with rows missing, repeated, or another
 * statement's is refused, not shown.
 *
 * Partitions are asked for by number, each once, up to the last the first
 * answer announced: no address an answer gives is followed.
 *
 * What Snowflake writes after the rows, its handle among it, is known only
 * once they were read. So no row of a partition is to be believed, or handed
 * on, before `row` has said that the partition ended: whatever cuts the rows
 * short, a limit of the run's or a row nobody has room for, the rest of the
 * partition is read past to its end (`cut`), and held to the same.
 */
export class Result {
  readonly #statement: Statement;
  readonly #room: RunRoom | undefined;
  /** The rows the run may have, which the statement was limited to (`ROWS_PER_RESULTSET`). */
  readonly #most: number;
  readonly description: Description;
  #reader: AnswerReader;
  #partition = 0;
  /** Rows of this partition read, or read past, and rows given of all. */
  #read = 0;
  #total = 0;
  /** Characters of the rows of the partitions before this one. */
  #before = 0;
  /** The digests of the partitions read whose answers described the result, where it has several. */
  readonly #given = new Set<string>();
  /** How the rows ended, once a partition ended with them; null while there is another (`next`). */
  end: RunEnd | null = null;
  /** Whether reading was given up. */
  #destroyed = false;

  private constructor(
    statement: Statement,
    description: Description,
    reader: AnswerReader,
    most: number,
    room: RunRoom | undefined,
  ) {
    this.#statement = statement;
    this.#most = most;
    this.description = description;
    this.#reader = reader;
    this.#room = room;
  }

  /**
   * Reads up to the first row of the answer `response` to `statement`, of
   * whose rows at most `most` are given.
   */
  static async open(
    statement: Statement,
    response: http.IncomingMessage,
    most = Number.POSITIVE_INFINITY,
    room?: RunRoom,
  ): Promise<Result> {
    const reader = new AnswerReader(bodyOf(response), statement.secrets, room);
    try {
      const { description, rows } = await reader.head();
      checkAnswer(statement, reader, !rows);
      if (description === null) {
        if (reader.code === TOO_LARGE) throw tooLarge();
        throw unreadableAnswer();
      }
      const result = new Result(statement, description, reader, most, room);
      // The rows came before what describes them, and were passed over.
      if (rows) result.#begin();
      else await result.#open(0);
      return result;
    } catch (error) {
      reader.destroy();
      throw error;
    }
  }

  /** Bytes of the row being read that are kept, and counted in the room. */
  get held(): number {
    return this.#reader.held;
  }

  /** Bytes of the row `NO_ROOM` was given for. */
  get dropped(): number {
    return this.#reader.dropped;
  }

  /** Characters of all the rows given so far. */
  get given(): number {
    return this.#before + this.#reader.given;
  }

  /** Goes on to the partition after the one that ended. */
  next(): Promise<void> {
    return this.#open(this.#partition + 1);
  }

  async #open(partition: number): Promise<void> {
    const response = await this.#statement.partition(partition);
    this.#before += this.#reader.given;
    this.#partition = partition;
    this.#read = 0;
    this.#reader = new AnswerReader(bodyOf(response), this.#statement.secrets, this.#room);
    if (this.#destroyed) this.#reader.destroy();
    if (!(await this.#reader.head(true)).rows) throw unreadableAnswer();
    checkAnswer(this.#statement, this.#reader, false);
    checkColumns(this.description, this.#reader);
    this.#begin();
  }

  /**
   * Set to tell a partition from one given again, by an address that ignores
   * which was asked for and answers each time as it did at first. Only an
   * answer that describes the result is held to it: Snowflake documents that
   * later partitions do not, and rows alone may be the same in two of them.
   */
  #begin(): void {
    const { partitions } = this.description;
    if (partitions.length > 1 && this.#reader.description !== null) {
      this.#reader.digest = createHash("sha256");
    }
  }

  /** The rows this partition was said to hold. */
  get #announced(): number {
    return this.description.partitions[this.#partition] ?? 0;
  }

  /** Holds a partition that was read to its end to what it has said by then, and says how the rows ended. */
  #close(): void {
    const { digest, code } = this.#reader;
    const { partitions, rowCount } = this.description;
    // The first answer has to say whose it is and how it ended; Snowflake
    // documents that a later partition says neither.
    checkAnswer(this.#statement, this.#reader, this.#partition === 0);
    checkColumns(this.description, this.#reader);
    if (this.#read > this.#announced) throw unreadableAnswer();
    if (digest !== null && this.#read > 0) {
      const rows = digest.digest("base64");
      if (this.#given.has(rows)) throw unreadableAnswer();
      this.#given.add(rows);
    }
    if (code === TOO_LARGE) {
      this.end ??= cutBy("bytes");
      return;
    }
    if (this.#read < this.#announced) throw endedEarly();
    const all = partitions.reduce((sum, rows) => sum + rows, 0);
    if (all !== rowCount) throw all < rowCount ? endedEarly() : unreadableAnswer();
    // Snowflake does not say whether the limit left rows out.
    if (this.#total >= this.#most) this.end ??= cutBy("rows");
    else if (this.#partition === partitions.length - 1) this.end ??= COMPLETE;
  }

  /** Ends the rows here, cut by `cut`: reads past the rest of the partition, and holds it to what it says. */
  async cut(cut: "rows" | "bytes"): Promise<void> {
    this.end = cutBy(cut);
    this.#read += await this.#reader.toEnd();
    this.#close();
  }

  /**
   * The next row's values; null once the partition has ended, was held to
   * all it said, and either was the last (`end`) or has another after it
   * (`next`). `TOO_LONG` and `NO_ROOM` as `AnswerReader.row` gives them: the
   * rows have ended with that one, and the partition as `cut` ends it. No
   * row past the run's own limit is given, whatever Snowflake sends.
   */
  async row(limit: number): Promise<unknown[] | null | typeof TOO_LONG | typeof NO_ROOM> {
    if (this.#total >= this.#most && this.#read < this.#announced) {
      await this.cut("rows");
      return null;
    }
    const row = await this.#reader.row(limit);
    if (row === null) {
      this.#close();
      return null;
    }
    this.#read++;
    if (row === TOO_LONG || row === NO_ROOM) {
      await this.cut("bytes");
      return row;
    }
    // One past those announced is not kept until the partition ends.
    if (this.#read > this.#announced) throw unreadableAnswer();
    // Read as a missing value, a cell that is neither would hide what is there.
    if (
      row.length !== this.description.columns.length ||
      row.some((cell) => cell !== null && typeof cell !== "string")
    ) {
      throw new UnreadableRow();
    }
    this.#total++;
    return row;
  }

  destroy(): void {
    this.#destroyed = true;
    this.#reader.destroy();
  }
}

/** Refuses an answer that describes other columns than the result's: its values would stand under their names. */
function checkColumns({ columns }: Description, { description }: AnswerReader): void {
  if (description !== null && !isDeepStrictEqual(description.columns, columns)) {
    throw unreadableAnswer();
  }
}

/**
 * Holds an answer of status 200 to what it has said of itself so far: whose
 * it is, and how the statement ended, which it can say was not well (a
 * statement cancelled as its rows were sent). With `whole`, it has said all
 * it will. The statement is over once an answer has said both of it.
 */
function checkAnswer(statement: Statement, reader: AnswerReader, whole: boolean): void {
  const { code, handle } = reader;
  if (handle !== null) statement.called(handle);
  else if (whole) throw unreadableAnswer();
  if (code !== null && handle !== null && saysHowItEnded(code)) statement.over();
  if (code !== null && code !== SUCCEEDED && code !== TOO_LARGE) {
    if (!isTrouble(code)) throw unreadableAnswer();
    // Said as the same code is in a refusal.
    throw new ServerError({
      status: 422,
      code,
      sqlState: null,
      message: "",
      statementHandle: handle,
      whole,
    });
  }
  if (code === null && whole) throw unreadableAnswer();
}

const tooLarge = (): NoviError =>
  new NoviError(
    "query-failed",
    "This result is larger than Snowflake sends. Narrow the question with filters, or group it into fewer rows.",
  );
