import { randomUUID } from "node:crypto";
import type http from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import type { ParamKind } from "@novi/core";
import { CONFIRMED, unconfirmed, waitedOut } from "../../run-control.ts";
import type { SqlParam, StopOutcome } from "../../types.ts";
import { AnswerReader, unreadableAnswer } from "./answer.ts";
import { type Api, bodyOf } from "./api.ts";
import {
  refusedUnrun,
  ServerError,
  saysCancelled,
  saysHowItEnded,
  saysOver,
  saysUnknown,
} from "./failures.ts";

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
/** How long the requests of one attempt to stop a statement may take in all. */
const STOP_MS = 30_000;
/** The longest row of an answer that is read only for what it says of its statement. */
const PASSED_ROW_BYTES = 16 * 1024 * 1024;
/** The longest time limit the API takes for a statement: seven days, in seconds. */
const MOST_SECONDS = 604_800;

const UNCONFIRMED =
  "Snowflake did not confirm that it stopped this statement. Novi held the run's place until the statement's own time limit had passed.";

/** What a statement is run with. */
export interface Submission {
  text: string;
  params: readonly SqlParam[];
  /** What each of `params` is (`RunRequest.kinds`); one not told goes by its value. */
  kinds: readonly ParamKind[];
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
 * type it compares as, so the type here says only what the text is. A
 * double is a `REAL` though it is whole: a `FIXED` has 38 digits, and 1e300
 * written out has 301.
 */
function bound(value: SqlParam, kind?: ParamKind): { type: string; value: string | null } {
  if (typeof value === "boolean") return { type: "BOOLEAN", value: String(value) };
  if (typeof value === "number") {
    const whole = kind !== "number" && Number.isSafeInteger(value);
    return { type: whole ? "FIXED" : "REAL", value: String(value) };
  }
  return { type: "TEXT", value };
}

export class Statement {
  readonly #api: Api;
  readonly #submission: Submission;
  /** The time limit as the statement is sent with it: whole seconds, rounded up. */
  readonly #seconds: number;
  /**
   * When Snowflake has ended the statement whatever happens to Novi (epoch
   * milliseconds): its time limit counts from when it took the statement.
   */
  #deadline: number;
  /** Ends the requests that ask after the statement and read its rows. */
  readonly #reading = new AbortController();
  /** The request that submitted it; its answer where the statement had already ended. */
  #submitted: Promise<http.IncomingMessage | null> | null = null;
  /** Whether nothing of it runs, by Snowflake's own word for this statement. */
  #ended = false;
  #handle: string | null = null;
  /** Whether Snowflake said that nothing of the statement runs, once a stop was asked for. */
  #asked: Promise<boolean> | null = null;
  #stopped: Promise<StopOutcome> | null = null;

  constructor(api: Api, submission: Submission) {
    this.#api = api;
    this.#submission = submission;
    this.#seconds = Math.min(MOST_SECONDS, Math.max(1, Math.ceil(submission.limitMs / 1000)));
    this.#deadline = Date.now() + this.#seconds * 1000;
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
   * request is lost. A stop does not end this request, since only its
   * answer says what to stop; but one that was refused is not sent again
   * then, since nothing of it runs.
   */
  async #submit(): Promise<http.IncomingMessage | null> {
    const { text, params, kinds, database, warehouse, role, parameters, limitMs } =
      this.#submission;
    const path = `${STATEMENTS}?requestId=${randomUUID()}&async=true`;
    let response: http.IncomingMessage;
    try {
      response = await this.#api.send({
        method: "POST",
        path,
        again: `${path}&retry=true`,
        body: {
          statement: text,
          timeout: this.#seconds,
          ...(database === undefined ? {} : { database }),
          ...(warehouse === undefined ? {} : { warehouse }),
          ...(role === undefined ? {} : { role }),
          ...(params.length === 0
            ? {}
            : {
                bindings: Object.fromEntries(
                  params.map((value, index) => [String(index + 1), bound(value, kinds[index])]),
                ),
              }),
          parameters,
        },
        signal: AbortSignal.timeout(Math.max(1000, limitMs)),
        stopped: this.#reading.signal,
      });
    } catch (error) {
      // Refused: nothing runs. Lost, or failed on the way: it may.
      this.#ended = error instanceof ServerError && refusedUnrun(error.answer);
      throw error;
    } finally {
      this.#deadline = Date.now() + this.#seconds * 1000;
    }
    if (response.statusCode === 200) return response;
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
        this.#checkRefusal(error);
        if (error instanceof ServerError && saysOver(error.answer, this.#handle)) this.over();
        throw error;
      }
      if (response.statusCode === 200) return response;
      const { statementHandle } = await this.#api.status(response);
      if (statementHandle !== null) this.called(statementHandle);
    }
  }

  /** The answer that holds the partition `index` of the rows, from 0. */
  async partition(index: number): Promise<http.IncomingMessage> {
    let response: http.IncomingMessage;
    try {
      response = await this.#api.send({
        method: "GET",
        path: `${this.#path()}?partition=${index}`,
        signal: this.#reading.signal,
      });
    } catch (error) {
      this.#checkRefusal(error);
      throw error;
    }
    if (response.statusCode === 200) return response;
    response.destroy();
    throw unreadableAnswer();
  }

  #path(): string {
    if (this.#handle === null) throw unreadableAnswer();
    return `${STATEMENTS}/${this.#handle}`;
  }

  /**
   * Told what an answer calls the statement it is of. Refuses the answer of
   * another, which says nothing of how this one stands.
   */
  called(handle: string): void {
    this.#handle ??= handleOf(handle);
    if (handle === this.#handle) return;
    this.#ended = false;
    throw unreadableAnswer();
  }

  /** Refuses a failure that is another statement's: what went wrong with it is not said of this one. */
  #checkRefusal(error: unknown): void {
    if (error instanceof ServerError && error.answer.statementHandle !== null) {
      this.called(error.answer.statementHandle);
    }
  }

  /** Told that Snowflake said, in an answer of this statement's, that it is over. */
  over(): void {
    this.#ended = true;
  }

  /**
   * Stops the statement, once, and says whether Snowflake confirmed that
   * nothing of it runs, in an answer of its own about this statement; where
   * it did not, once the statement's own time limit has passed.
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
   * Asks Snowflake to stop the statement; true once it says it did. One it
   * accepted and does not find may start yet: it is asked again to stop that
   * one, a little less often each time, for as long as the statement may run.
   */
  async #cancel(): Promise<boolean> {
    let wait = FIRST_POLL_MS;
    for (;;) {
      const over = await this.#cancelOnce();
      if (over !== "unknown") return over;
      if (Date.now() + wait >= this.#deadline) return false;
      await pause(wait, undefined, { ref: false });
      wait = Math.min(LONGEST_POLL_MS, wait * POLL_GROWTH);
    }
  }

  /**
   * One attempt. Snowflake refuses to stop a statement that has ended, and
   * one it does not find, alike, so how the statement stands is asked for
   * after any answer but that it was cancelled.
   */
  async #cancelOnce(): Promise<boolean | "unknown"> {
    const signal = AbortSignal.timeout(STOP_MS);
    try {
      const response = await this.#api.send({
        method: "POST",
        path: `${this.#path()}/cancel`,
        signal,
        stops: true,
      });
      if (saysCancelled(await this.#api.status(response), this.#handle)) return true;
    } catch (error) {
      if (!(error instanceof ServerError)) throw error;
      if (saysOver(error.answer, this.#handle)) return true;
    }
    return this.#standsOver(signal);
  }

  /** Asks how the statement stands, once: true where Snowflake says it is over, and `unknown` where it does not find it. */
  async #standsOver(signal: AbortSignal): Promise<boolean | "unknown"> {
    let response: http.IncomingMessage;
    try {
      response = await this.#api.send({
        method: "GET",
        path: this.#path(),
        signal,
        stops: true,
        running: true,
      });
    } catch (error) {
      if (!(error instanceof ServerError)) return false;
      return saysUnknown(error.answer) ? "unknown" : saysOver(error.answer, this.#handle);
    }
    if (response.statusCode !== 200) {
      response.destroy();
      return false;
    }
    // Its rows, which only a statement that ended has, or a page of a proxy's. Snowflake writes
    // whose they are, and how the statement ended, after them.
    const reader = new AnswerReader(bodyOf(response), this.mark);
    try {
      if ((await reader.head()).rows) await reader.toEnd(PASSED_ROW_BYTES);
      return reader.handle === this.#handle && reader.code !== null && saysHowItEnded(reader.code);
    } catch {
      return false;
    } finally {
      reader.destroy();
    }
  }
}

/** A statement's handle, checked before it is written into an address. */
function handleOf(handle: string | null): string {
  if (handle === null || !/^[0-9a-f-]{8,64}$/i.test(handle)) throw unreadableAnswer();
  return handle;
}
