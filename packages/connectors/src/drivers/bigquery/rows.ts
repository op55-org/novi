import type { Readable } from "node:stream";
import { JsonRows, UnreadableAnswer } from "../../json-rows.ts";
import type { NO_ROOM, TOO_LONG } from "../../lines.ts";
import type { RunRoom } from "../../room.ts";
import { answerOf, type JsonObject, refuseEcho } from "./json.ts";
import { whileItComes } from "./silence.ts";

/**
 * The most bytes of an answer that are not rows (the schema, the job's
 * name, the token of the next page): a table may have ten thousand columns.
 * They are the statement's columns, not its rows, so no room counts them.
 */
const DOCUMENT_BYTES = 16 * 1024 * 1024;

/**
 * One page of a statement's results, read as it arrives (`JsonRows`). What
 * it says beside its rows is refused where it holds one of `secrets`
 * (`SaidBack`); a row's values are data, and are given as they are. An
 * answer that stops coming ends (`whileItComes`), so its statement's place
 * is not held until the run's own limit.
 */
export class Page {
  readonly #rows: JsonRows;
  readonly #secrets: readonly string[];

  constructor(stream: Readable, secrets: readonly string[], room?: RunRoom) {
    this.#secrets = secrets;
    this.#rows = new JsonRows(
      {
        [Symbol.asyncIterator]: () => whileItComes(stream),
        destroy: () => stream.destroy(),
      },
      { rows: ["rows"], documentBytes: DOCUMENT_BYTES },
      room,
    );
  }

  /** Bytes of the row being read that are kept, and counted in the room. */
  get held(): number {
    return this.#rows.held;
  }

  /** Bytes of the row `NO_ROOM` was given for, as far as it had arrived. */
  get dropped(): number {
    return this.#rows.dropped;
  }

  /** Whether the answer has a list of rows, be it an empty one; known once `head` was read. */
  get hasRows(): boolean {
    return this.#rows.found;
  }

  /** What the answer says before its rows; all of it, where it has none. */
  async head(): Promise<JsonObject> {
    return this.#said(await this.#rows.head());
  }

  /** The next row's JSON text, as `JsonRows.next` gives it. */
  row(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    return this.#rows.next(limit);
  }

  /** All the answer says beside its rows, once those were read. */
  async rest(): Promise<JsonObject> {
    return this.#said(await this.#rows.rest());
  }

  #said(answer: unknown): JsonObject {
    if (typeof answer !== "object" || answer === null) {
      throw new UnreadableAnswer("The answer is not an object.");
    }
    refuseEcho(answer, this.#secrets);
    return answerOf(answer);
  }

  /** Stops reading: what is held is dropped, and the rest of the answer is not read. */
  destroy(): void {
    this.#rows.destroy();
  }
}
