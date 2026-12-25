import { randomUUID } from "node:crypto";
import type http from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { CONFIRMED, unconfirmed, waitedOut } from "../../run-control.ts";
import type { SqlParam, StopOutcome } from "../../types.ts";
import { unreadableAnswer } from "./answer.ts";
import type { Api } from "./api.ts";
import { ServerError } from "./failures.ts";

/**
 * One statement at Snowflake: sent to run on its own (`async=true`), so that
 * its handle, which a stop needs, is known at once and no connection is held
 * while it runs; asked after until it ends; and stopped by its handle
 * ("Submitting a request", "Handling responses", "Cancelling",
 * docs.snowflake.com/en/developer-guide/sql-api).
 */

const STATEMENTS = "/api/v2/statements";
/** The wait before a statement is asked after, in milliseconds: the first, how it grows, and the longest. */
const FIRST_POLL_MS = 60;
const POLL_GROWTH = 1.5;
const LONGEST_POLL_MS = 2000;
/** How long the requests that stop a statement may take in all. */
const STOP_MS = 30_000;
/** The longest time limit the API takes for a statement: seven days, in seconds. */
const MOST_SECONDS = 604_800;

const UNCONFIRMED =
  "Snowflake did not confirm that it stopped this statement. Novi held the run's place until the statement's own time limit had passed.";

/** What a statement is run with. */
export interface Submission {
  text: string;
  params: readonly SqlParam[];
  /** Absent only while the form asks what there is to choose from. */
  database: string | undefined;
  warehouse: string | undefined;
  role: string | undefined;
  /** The session's parameters for this statement, by name. */
  parameters: Readonly<Record<string, string | number | boolean>>;
  /** The statement's own time limit at Snowflake, in milliseconds. */
  limitMs: number;
}

/**
 * A value with the type the API binds it as ("Using bind variables in a
 * statement"); every value travels as text. The statement casts each to the
 * type it compares as, so the type here says only what the text is.
 */
function bound(value: SqlParam): { type: string; value: string | null } {
  if (typeof value === "boolean") return { type: "BOOLEAN", value: String(value) };
  if (typeof value === "number") {
    return { type: Number.isInteger(value) ? "FIXED" : "REAL", value: plain(value) };
  }
  return { type: "TEXT", value };
}

/** A whole number as digits: JavaScript writes one from 10^21 on with an exponent. */
const plain = (value: number): string =>
  Number.isInteger(value) ? BigInt(value).toString() : String(value);

export class Statement {
  readonly #api: Api;
  readonly #submission: Submission;
  /**
   * When Snowflake has ended the statement whatever happens to Novi (epoch
   * milliseconds): its time limit counts from when it took the statement.
   */
  #deadline: number;
  /** Ends the requests that ask after the statement and read its rows. */
  readonly #reading = new AbortController();
  /** The request that submitted it; its answer where the statement had already ended. */
  #submitted: Promise<http.IncomingMessage | null> | null = null;
  #ended = false;
  #handle: string | null = null;
  /** Whether Snowflake said that nothing of the statement runs, once a stop was asked for. */
  #asked: Promise<boolean> | null = null;
  #stopped: Promise<StopOutcome> | null = null;

  constructor(api: Api, submission: Submission) {
    this.#api = api;
    this.#submission = submission;
    this.#deadline = Date.now() + submission.limitMs;
  }

  /** What no answer to it may hold (`Api.mark`). */
  get mark(): string {
    return this.#api.mark;
  }

  /** What Snowflake calls the statement: its query ID. Null until it was submitted. */
  get handle(): string | null {
    return this.#handle;
  }

  /**
   * Runs the statement, and resolves with the answer that holds its first
   * rows once it has ended. Rejects with what ended it otherwise.
   */
  async run(): Promise<http.IncomingMessage> {
    // Stopped before it was sent: nothing would stop it once it was.
    this.#reading.signal.throwIfAborted();
    this.#submitted = this.#submit();
    return (await this.#submitted) ?? this.#outcome();
  }

  /**
   * Submits the statement under an ID of its own, which Snowflake knows it
   * by when it is sent again (`retry=true`): it runs once however often its
   * request is lost. A stop does not end this request: only its answer says
   * what to stop.
   */
  async #submit(): Promise<http.IncomingMessage | null> {
    const { text, params, database, warehouse, role, parameters, limitMs } = this.#submission;
    const path = `${STATEMENTS}?requestId=${randomUUID()}&async=true`;
    let response: http.IncomingMessage;
    try {
      response = await this.#api.send({
        method: "POST",
        path,
        again: `${path}&retry=true`,
        body: {
          statement: text,
          timeout: Math.min(MOST_SECONDS, Math.max(1, Math.ceil(limitMs / 1000))),
          ...(database === undefined ? {} : { database }),
          ...(warehouse === undefined ? {} : { warehouse }),
          ...(role === undefined ? {} : { role }),
          ...(params.length === 0
            ? {}
            : {
                bindings: Object.fromEntries(
                  params.map((value, index) => [String(index + 1), bound(value)]),
                ),
              }),
          parameters,
        },
        signal: AbortSignal.timeout(Math.max(1000, limitMs)),
      });
    } catch (error) {
      // Refused: nothing runs. Lost, or failed inside Snowflake: it may.
      this.#ended = error instanceof ServerError && ![500, 502, 504].includes(error.answer.status);
      throw error;
    } finally {
      this.#deadline = Date.now() + limitMs;
    }
    if (response.statusCode === 200) {
      this.#ended = true;
      return response;
    }
    this.#handle = handleOf((await this.#api.status(response)).statementHandle);
    return null;
  }

  /** Asks after the statement, a little less often each time, until it has ended. */
  async #outcome(): Promise<http.IncomingMessage> {
    const { signal } = this.#reading;
    let wait = FIRST_POLL_MS;
    for (;;) {
      await pause(wait, undefined, { signal });
      wait = Math.min(LONGEST_POLL_MS, wait * POLL_GROWTH);
      let response: http.IncomingMessage;
      try {
        response = await this.#api.send({
          method: "GET",
          path: this.#path(),
          signal,
          running: true,
        });
      } catch (error) {
        if (hasEnded(error)) this.#ended = true;
        throw error;
      }
      if (response.statusCode === 200) {
        this.#ended = true;
        return response;
      }
      await this.#api.status(response);
    }
  }

  /** The answer that holds the partition `index` of the rows, from 0. */
  async partition(index: number): Promise<http.IncomingMessage> {
    const response = await this.#api.send({
      method: "GET",
      path: `${this.#path()}?partition=${index}`,
      signal: this.#reading.signal,
    });
    if (response.statusCode === 200) return response;
    response.destroy();
    throw unreadableAnswer();
  }

  #path(): string {
    if (this.#handle === null) throw unreadableAnswer();
    return `${STATEMENTS}/${this.#handle}`;
  }

  /** Told what the answer calls the statement, where it had ended as it was submitted. */
  called(handle: string): void {
    this.#handle ??= handleOf(handle);
  }

  /**
   * Stops the statement, once, and says whether Snowflake confirmed that
   * nothing of it runs; where it did not, once the statement's own time
   * limit has passed.
   */
  stop(): Promise<StopOutcome> {
    this.#asked ??= this.#ask();
    this.#stopped ??= this.#asked.then((over) =>
      over ? CONFIRMED : waitedOut(this.#deadline, unconfirmed(UNCONFIRMED)),
    );
    return this.#stopped;
  }

  /** Settles once the requests of a stop were answered or given up. */
  async settled(): Promise<void> {
    await this.#asked;
  }

  async #ask(): Promise<boolean> {
    this.#reading.abort();
    if (this.#ended || this.#submitted === null) return true;
    try {
      // What to stop is known once the statement was accepted.
      (await this.#submitted)?.destroy();
      return this.#ended || (await this.#cancel());
    } catch {
      return this.#ended;
    }
  }

  /**
   * Asks Snowflake to stop the statement; true once it says it did, or that
   * the statement has ended: it refuses to stop one that has, and one it
   * does not find, alike, so its status is then asked for.
   */
  async #cancel(): Promise<boolean> {
    const signal = AbortSignal.timeout(STOP_MS);
    try {
      const response = await this.#api.send({
        method: "POST",
        path: `${this.#path()}/cancel`,
        signal,
        stops: true,
      });
      await this.#api.status(response);
      return response.statusCode === 200;
    } catch (error) {
      if (!hasEnded(error)) throw error;
    }
    try {
      const response = await this.#api.send({
        method: "GET",
        path: this.#path(),
        signal,
        stops: true,
        running: true,
      });
      response.destroy();
      return response.statusCode === 200;
    } catch (error) {
      return hasEnded(error);
    }
  }
}

/** Whether the API said a statement is over: it failed, was cancelled, or is not there. */
const hasEnded = (error: unknown): boolean =>
  error instanceof ServerError && error.answer.status === 422;

/** A statement's handle, checked before it is written into an address. */
function handleOf(handle: string | null): string {
  if (handle === null || !/^[0-9a-f-]{8,64}$/i.test(handle)) throw unreadableAnswer();
  return handle;
}
