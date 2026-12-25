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
 * answer announced: no address an answer gives is followed. What Snowflake
 * writes after the rows, its handle among it, is known only once they were
 * read: a result found then to be another statement's fails, and until then
 * nothing says that the statement is over.
 */
export class Result {
  readonly #statement: Statement;
  readonly #room: RunRoom | undefined;
  /** The rows the run may have, which the statement was limited to (`ROWS_PER_RESULTSET`). */
  readonly #most: number;
  readonly description: Description;
  #reader: AnswerReader;
  #partition = 0;
  /** Rows read of this partition, and of all. */
  #read = 0;
  #total = 0;
  /** Characters of the rows of the partitions before this one. */
  #before = 0;
  /** The digests of the partitions read whose answers described the result, where it has several. */
  readonly #given = new Set<string>();
  /** How the rows ended, once `row` gave null. */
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
   * whose rows at most `most` are read.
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

  /** Holds a partition that was read to its end to what it has said by then. */
  #checkEnd(): void {
    const { digest } = this.#reader;
    // The first answer has to say whose it is and how it ended; Snowflake
    // documents that a later partition says neither.
    checkAnswer(this.#statement, this.#reader, this.#partition === 0);
    checkColumns(this.description, this.#reader);
    if (digest === null || this.#read === 0) return;
    const rows = digest.digest("base64");
    if (this.#given.has(rows)) throw unreadableAnswer();
    this.#given.add(rows);
  }

  /** The rows this partition was said to hold. */
  get #announced(): number {
    return this.description.partitions[this.#partition] ?? 0;
  }

  /** Whether every row announced was read: what is left of the answer is only its end. */
  get #allRead(): boolean {
    return (
      this.#partition === this.description.partitions.length - 1 && this.#read === this.#announced
    );
  }

  /**
   * The next row's values; null once there are no more, `end` saying how
   * they ended; `TOO_LONG` and `NO_ROOM` as `AnswerReader.row` gives them.
   * No row past the run's own limit is read, whatever Snowflake sends.
   */
  async row(limit: number): Promise<unknown[] | null | typeof TOO_LONG | typeof NO_ROOM> {
    const { columns, partitions, rowCount } = this.description;
    while (this.end === null) {
      if (this.#total >= this.#most && !this.#allRead) {
        this.end = cutBy("rows");
        break;
      }
      const row = await this.#reader.row(limit);
      if (row === TOO_LONG || row === NO_ROOM) return row;
      if (row !== null) {
        if (this.#read >= this.#announced) throw unreadableAnswer();
        // Read as a missing value, a cell that is neither would hide what is there.
        if (
          row.length !== columns.length ||
          row.some((cell) => cell !== null && typeof cell !== "string")
        ) {
          throw new UnreadableRow();
        }
        this.#read++;
        this.#total++;
        return row;
      }
      this.#checkEnd();
      if (this.#reader.code === TOO_LARGE) {
        this.end = cutBy("bytes");
        break;
      }
      if (this.#read < this.#announced) throw endedEarly();
      if (this.#partition + 1 < partitions.length) await this.#open(this.#partition + 1);
      else {
        if (this.#total < rowCount) throw endedEarly();
        if (this.#total > rowCount) throw unreadableAnswer();
        // Snowflake does not say whether the limit left rows out.
        this.end = this.#total >= this.#most ? cutBy("rows") : COMPLETE;
      }
    }
    return null;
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
    });
  }
  if (code === null && whole) throw unreadableAnswer();
}

const tooLarge = (): NoviError =>
  new NoviError(
    "query-failed",
    "This result is larger than Snowflake sends. Narrow the question with filters, or group it into fewer rows.",
  );
