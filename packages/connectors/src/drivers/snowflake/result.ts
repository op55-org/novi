import type http from "node:http";
import { NoviError } from "@novi/core";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
import type { RunRoom } from "../../room.ts";
import { COMPLETE, cutBy } from "../../run-control.ts";
import type { RunEnd } from "../../types.ts";
import { AnswerReader, type Description, endedEarly, unreadableAnswer } from "./answer.ts";
import { bodyOf } from "./api.ts";
import type { Statement } from "./statement.ts";

/** The API's code for an answer that does not hold the whole result ("Response codes"). */
const TOO_LARGE = "391908";

/**
 * The rows of a statement that has ended, one partition after another: the
 * first is in the answer that said it ended, and each other is asked for
 * once the one before it was read, so nothing is read ahead. The count of
 * rows each answer announced is held to what it gave: a partition cut short
 * would otherwise be a result with rows missing.
 */
export class Result {
  readonly #statement: Statement;
  readonly #room: RunRoom | undefined;
  /** The rows the statement was limited to (`ROWS_PER_RESULTSET`). */
  readonly #most: number;
  readonly description: Description;
  #reader: AnswerReader;
  #partition = 0;
  /** Rows read of this partition, and of all. */
  #read = 0;
  #total = 0;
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
   * Reads up to the first row of the answer `response` to `statement`,
   * which was limited to `most` rows.
   */
  static async open(
    statement: Statement,
    response: http.IncomingMessage,
    most = Number.POSITIVE_INFINITY,
    room?: RunRoom,
  ): Promise<Result> {
    const reader = new AnswerReader(bodyOf(response), statement.mark, room);
    try {
      const head = await reader.head();
      if (head.statementHandle !== null) statement.called(head.statementHandle);
      const { description } = head;
      if (description === null) {
        if (reader.code === TOO_LARGE) throw tooLarge();
        throw unreadableAnswer();
      }
      const result = new Result(statement, description, reader, most, room);
      // The rows came before what describes them, and were passed over.
      if (!head.rows) await result.#open(0);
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

  async #open(partition: number): Promise<void> {
    const response = await this.#statement.partition(partition);
    this.#partition = partition;
    this.#read = 0;
    this.#reader = new AnswerReader(bodyOf(response), this.#statement.mark, this.#room);
    if (this.#destroyed) this.#reader.destroy();
    if (!(await this.#reader.head(true)).rows) throw unreadableAnswer();
  }

  /**
   * The next row's values; null once there are no more, `end` saying how
   * they ended; `TOO_LONG` and `NO_ROOM` as `AnswerReader.row` gives them.
   */
  async row(limit: number): Promise<unknown[] | null | typeof TOO_LONG | typeof NO_ROOM> {
    const { columns, partitions, rowCount } = this.description;
    while (this.end === null) {
      const row = await this.#reader.row(limit);
      if (row === TOO_LONG || row === NO_ROOM) return row;
      if (row !== null) {
        if (row.length !== columns.length) throw unreadableAnswer();
        this.#read++;
        this.#total++;
        return row;
      }
      if (this.#reader.code === TOO_LARGE) {
        this.end = cutBy("bytes");
        break;
      }
      const announced = partitions[this.#partition] ?? null;
      if (announced !== null && this.#read < announced) throw endedEarly();
      if (this.#partition + 1 < partitions.length) await this.#open(this.#partition + 1);
      else {
        if (this.#total < Math.min(rowCount ?? 0, this.#most)) throw endedEarly();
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

const tooLarge = (): NoviError =>
  new NoviError(
    "query-failed",
    "This result is larger than Snowflake sends. Narrow the question with filters, or group it into fewer rows.",
  );
