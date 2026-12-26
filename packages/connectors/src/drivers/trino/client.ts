import type http from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { errorField, unavailable } from "../../errors.ts";
import { checkedAgent, hostCheck, sendRequest } from "../../http-agent.ts";
import { JsonRows, UnreadableAnswer } from "../../json-rows.ts";
import type { NO_ROOM, TOO_LONG } from "../../lines.ts";
import { readMessage } from "../../message.ts";
import type { RunRoom } from "../../room.ts";
import { CONFIRMED, unconfirmed, waitedOut } from "../../run-control.ts";
import { retryAfterSeconds } from "../../synced/fetch.ts";
import type { ConnectContext, ReadReport, StopOutcome } from "../../types.ts";
import { fieldOf } from "../trino-family/fields.ts";
import { ColumnsDescribed, readAlready, SeenPages } from "../trino-family/pages.ts";
import { type TrinoColumn, TrinoFailure, TrinoRefusal } from "./answer.ts";

/**
 * Trino's client protocol over HTTP, with no client library. A statement is
 * a `POST /v1/statement`; its answer is a JSON document with a `nextUri`,
 * asked for with `GET`, whose answer names the next, until one names none.
 * Each holds a page of rows, or none while Trino queues, plans, or computes,
 * and is held back by Trino for about a second where it has nothing to say,
 * so asking again at once is how it means to be asked.
 *
 * - **Only the server the form names is asked.** Of a `nextUri`, only the
 *   path is used, and only one under `/v1/statement/`; a redirect is not
 *   followed. So the password or token goes with every request. Trino itself
 *   asks for it with the `POST` alone, and knows the pages by the statement's
 *   id and a secret in their path; a gateway in front of it may check every
 *   request.
 * - **Every request may be sent again.** Trino runs a statement only once
 *   its first page is asked for, so one posted twice runs once, and gives
 *   the page asked for last again. So a connection it had closed, and the
 *   answers a load balancer gives for it (502, 503, 504), are asked again
 *   after a little while, and 429 after as long as it says.
 * - **Pages go forward.** Trino numbers a statement's pages, and one whose
 *   address was asked for before is refused: its rows would be given twice.
 * - **Every page of rows says what they are.** Trino describes the columns
 *   on each, before its rows. One that describes them otherwise than the
 *   first in any part, or gives rows before it does, is refused before a
 *   row of it is given: they would be told under names that are not theirs.
 * - **A stop is Trino's to confirm.** `DELETE` of the next page cancels the
 *   statement, and its pages are then asked for until one names no other,
 *   which is Trino's word that it ended. So is the 204 a `DELETE` is
 *   answered with, should that page not be had, but only for a page of a
 *   statement that executes, which Trino has failed by then. For one that is
 *   queued, the 204 says that it is to be cancelled once it was created,
 *   which may still be going on; and what an address that is not Trino's own
 *   stands for is not known. 404 and 410 say nothing: they are also what a
 *   page's address out of its turn is answered, or one sent to another
 *   coordinator.
 */

/** How to reach a Trino server, and as whom. */
export interface TrinoServer {
  host: string;
  port: number;
  tls: "verify" | "require" | "disable";
  ca: string | undefined;
  /** The value of the `Authorization` header; undefined where Trino asks for none. */
  authorization: string | undefined;
  /** The user statements run as; undefined for the one a token names. */
  user: string | undefined;
  /** Connections statements may use at once. */
  size: number;
}

const STATEMENTS = "/v1/statement";
/** A pooled connection unused this long is closed, before the server's or a load balancer's own idle limit. */
const IDLE_SOCKET_MS = 5000;
/** Connections kept for stopping statements, apart from those statements hold. */
const STOP_CONNECTIONS = 2;
/** How long Trino has until an answer begins, which it holds back for about a second at most. */
const ANSWER_MS = 60_000;
/** How long Trino has to confirm that a statement stopped. */
const STOP_GRACE_MS = 10_000;
/** The most a page may hold besides its rows: columns by the thousand, with nested types. */
const DOCUMENT_BYTES = 8 * 1024 * 1024;
/** What a load balancer in front of Trino answers for it, and "too many requests". */
const AGAIN: ReadonlySet<number> = new Set([429, 502, 503, 504]);
/** Times a request is sent before what it was answered is taken for the answer: about eight seconds. */
const ATTEMPTS = 12;
/** Times a request is sent whose connection was closed before it was answered. */
const CONNECTION_ATTEMPTS = 3;
/** A wait longer than this that Trino asks for is told to the person instead. */
const LONGEST_WAIT_MS = 30_000;
/** Pages in a row that came at once and said nothing after which asking pauses: Trino holds such pages back. */
const QUICK_PAGES = 8;
const QUICK_MS = 20;

const OK: ReadonlySet<number> = new Set([200]);
/** What a `DELETE` is answered: 204 once the statement is cancelled, the others where Trino knows no such page. */
const CANCELLED = 204;
const DELETED: ReadonlySet<number> = new Set([CANCELLED, 404, 410]);

/** Why a stop is not confirmed, in words that hold nothing of Trino's (`StopOutcome`). */
const UNCONFIRMED = {
  refused: "The request to stop the statement was refused.",
  unknown: "Trino no longer knows the statement's page, and did not say that the statement ended.",
  late: "Trino did not say in time that the statement ended.",
  failed: "The request to stop the statement was not answered as Trino answers one.",
} as const;

/** Parts of a page nothing here reads, some of them long. */
const UNREAD = [["stats", "rootStage"], ["error", "failureInfo"], ["warnings"]] as const;

interface Asked {
  method: "GET" | "POST" | "DELETE";
  path: string;
  headers?: Readonly<Record<string, string>>;
  body?: Buffer;
  signal: AbortSignal;
  /** Sent on the connections kept for stops. */
  stopping?: true;
}

/** The path of a page's address, on the server the form names whatever host the address has; null where a page names none. */
function pathOf(uri: unknown): string | null {
  if (uri === undefined || uri === null) return null;
  if (typeof uri !== "string") {
    throw new UnreadableAnswer("A page names the next by something that is no address.");
  }
  const url = URL.parse(uri, "http://trino");
  if (url === null || !url.pathname.startsWith(`${STATEMENTS}/`)) {
    throw new UnreadableAnswer("A page names another that is no page of a statement.");
  }
  return url.pathname + url.search;
}

/** Where Trino has a statement's page: its stage, the statement's id, a secret, and the page's number. */
const PAGE_PATH = /^\/v1\/statement\/(queued|executing)\/([^/]+)\/[^/]+\/(\d+)$/;

/** Whether `path` is of a page of the statement `id` as it executes. */
function isExecuting(path: string, id: string): boolean {
  const [, stage, statement] = PAGE_PATH.exec(path) ?? [];
  return stage === "executing" && statement === id;
}

/**
 * The pages a statement was asked for by. Trino numbers those of each of its
 * two stages upwards, so the last number tells whether one was asked for
 * before, however many there are; an address of another form is kept.
 */
class StatementPages {
  #executing = false;
  #number = -1;
  readonly #others = new SeenPages();

  /** `path`, where the statement's pages have not come to it. */
  fresh(path: string): string {
    const [, stage, , digits] = PAGE_PATH.exec(path) ?? [];
    if (stage === undefined) return this.#others.fresh(path);
    const executing = stage === "executing";
    const number = Number(digits);
    if (executing === this.#executing ? number <= this.#number : this.#executing) {
      throw readAlready();
    }
    this.#executing = executing;
    this.#number = number;
    return path;
  }
}

/**
 * The statement's failure, where a page tells of one; null where it tells of
 * none. An error that is no object, and a statement said to have failed
 * without one, are answers Trino does not give, and no result is whole after
 * them.
 */
function failureOf(page: unknown): TrinoFailure | null {
  const error = fieldOf(page, "error");
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    return new TrinoFailure(error);
  }
  if (error !== undefined && error !== null) {
    throw new UnreadableAnswer("A page tells of an error by something that is none.");
  }
  if (fieldOf(fieldOf(page, "stats"), "state") === "FAILED") {
    throw new UnreadableAnswer("A statement failed, and its page does not say of what.");
  }
  return null;
}

const countOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** The connections to one Trino server, and the requests sent on them. */
export class TrinoClient {
  readonly #server: TrinoServer;
  readonly #checkHost: () => Promise<void>;
  readonly #agent: http.Agent;
  /** Connections of their own for stops, so one is sent while statements hold every other. */
  readonly #stops: http.Agent;
  #closed = false;
  /** Requests to stop statements that Trino has not answered yet. */
  readonly #cancels = new Set<Promise<unknown>>();

  constructor(server: TrinoServer, context: ConnectContext) {
    this.#server = server;
    const { host, port, tls, ca, size } = server;
    this.#checkHost = hostCheck(host, port, context);
    this.#agent = checkedAgent({ port, tls, ca, size, idleMs: IDLE_SOCKET_MS }, context);
    this.#stops = checkedAgent(
      { port, tls, ca, size: STOP_CONNECTIONS, idleMs: IDLE_SOCKET_MS },
      context,
    );
  }

  /** Whether `close` was called: no statement is sent any more. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Closes every connection, once the stops already asked for are answered or have run out of time. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#agent.destroy();
    await Promise.allSettled(this.#cancels);
    this.#stops.destroy();
  }

  async #send(asked: Asked): Promise<http.IncomingMessage> {
    if (this.#closed && !asked.stopping) throw unavailable("This connection to Trino was closed.");
    const { host, port, tls, user, authorization } = this.#server;
    await this.#checkHost();
    return sendRequest({
      agent: asked.stopping ? this.#stops : this.#agent,
      tls,
      host,
      port,
      method: asked.method,
      path: asked.path,
      headers: {
        ...(user === undefined ? {} : { "X-Trino-User": user }),
        ...(authorization === undefined ? {} : { Authorization: authorization }),
        ...asked.headers,
      },
      body: asked.body,
      signal: asked.signal,
      answerMs: ANSWER_MS,
    });
  }

  /** Sends a request until it is answered with one of `expected`; any other answer rejects as a `TrinoRefusal`. */
  async ask(asked: Asked, expected = OK): Promise<http.IncomingMessage> {
    let wait = 100;
    for (let attempt = 1; ; attempt++) {
      let answer: http.IncomingMessage;
      try {
        answer = await this.#send(asked);
      } catch (error) {
        const code = errorField(error, "code");
        const cut = code === "ECONNRESET" || code === "EPIPE";
        if (!cut || asked.signal.aborted || attempt >= CONNECTION_ATTEMPTS) throw error;
        await pause(wait, undefined, { signal: asked.signal, ref: false });
        continue;
      }
      const status = answer.statusCode ?? 0;
      if (expected.has(status)) return answer;
      const message = await readMessage(answer as AsyncIterable<Buffer>).catch(() => null);
      const said = retryAfterSeconds(answer.headers["retry-after"], Date.now());
      const refusal = new TrinoRefusal(status, message?.text().trim() ?? "", message?.bytes, said);
      if (!AGAIN.has(status) || attempt >= ATTEMPTS) throw refusal;
      const asks = status === 429 && said !== null ? said * 1000 : wait;
      if (asks > LONGEST_WAIT_MS) throw refusal;
      await pause(asks, undefined, { signal: asked.signal, ref: false });
      wait = Math.min(wait * 2, 1000);
    }
  }

  /** What the server says of itself to anyone: the number of its version, and whether it is starting. */
  async info(signal: AbortSignal): Promise<{ version: number; starting: boolean }> {
    const answer = await this.ask({ method: "GET", path: "/v1/info", signal });
    const about = await documentOf(answer);
    const said = fieldOf(fieldOf(about, "nodeVersion"), "version");
    // `476`, or a distribution's own, which begins with Trino's: `476-e.1`.
    const version = /^\d{1,6}/.exec(typeof said === "string" ? said : "")?.[0];
    if (version === undefined) throw new UnreadableAnswer("The server names no version.");
    return { version: Number(version), starting: fieldOf(about, "starting") === true };
  }

  /** Posts a statement; its pages are then asked for by their paths. */
  post(
    text: string,
    headers: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<http.IncomingMessage> {
    return this.ask({
      method: "POST",
      path: STATEMENTS,
      headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
      body: Buffer.from(text, "utf8"),
      signal,
    });
  }

  /**
   * Cancels the statement `id`, whose page is at `path`, and gives null once
   * Trino says it ended; `ended` is given its last page, where it can be
   * had. Else why it is not known, within `STOP_GRACE_MS`. Never rejects.
   */
  cancel(
    path: string,
    id: string,
    ended: (page: unknown) => void,
  ): Promise<keyof typeof UNCONFIRMED | null> {
    const cancelling = this.#cancel(path, id, ended);
    this.#cancels.add(cancelling);
    void cancelling.then(() => this.#cancels.delete(cancelling));
    return cancelling;
  }

  async #cancel(
    path: string,
    id: string,
    ended: (page: unknown) => void,
  ): Promise<keyof typeof UNCONFIRMED | null> {
    const signal = AbortSignal.timeout(STOP_GRACE_MS);
    const asked = { signal, stopping: true } as const;
    /** What Trino last said of it: that it ended, or that it goes on. */
    let over = false;
    let deleted = false;
    /** Asks to cancel the statement at one of its pages. */
    const cancelAt = async (at: string) => {
      // Its answer has no body, which is read all the same: only then is the connection free again.
      const cancelled = await this.ask({ ...asked, method: "DELETE", path: at }, DELETED);
      cancelled.resume();
      deleted = true;
      over = cancelled.statusCode === CANCELLED && isExecuting(at, id);
    };
    try {
      await cancelAt(path);
      const pages = new StatementPages();
      let at = pages.fresh(path);
      for (;;) {
        const page = await documentOf(await this.ask({ ...asked, method: "GET", path: at }));
        if (fieldOf(page, "id") !== id)
          throw new UnreadableAnswer("A page is another statement's.");
        const next = pathOf(fieldOf(page, "nextUri"));
        over = next === null;
        if (next === null) {
          ended(page);
          return null;
        }
        // Created and begun since it was asked to be cancelled: asked again, where that takes hold at once.
        const begun = !isExecuting(at, id) && isExecuting(next, id);
        at = pages.fresh(next);
        if (begun) await cancelAt(at);
        await pause(QUICK_MS, undefined, { signal, ref: false });
      }
    } catch (error) {
      if (over) return null;
      if (signal.aborted) return "late";
      if (!(error instanceof TrinoRefusal)) return "failed";
      return deleted ? "unknown" : "refused";
    }
  }
}

/** An answer's whole document, but for a page's rows, which are read past. */
function documentOf(answer: http.IncomingMessage): Promise<unknown> {
  return new JsonRows(answer, {
    rows: ["data"],
    skip: [["data"], ...UNREAD],
    documentBytes: DOCUMENT_BYTES,
  }).rest();
}

/** What a statement is run with. */
export interface StatementOptions {
  /** The run's room, where its rows are counted; none for a statement of Novi's own. */
  room?: RunRoom | undefined;
  reportRead?: ReadReport | undefined;
  /** Until when a stop Trino does not confirm is waited out (epoch milliseconds): its own limit for the statement. */
  deadline: number;
}

/** One statement: its pages, read a row at a time, and its stop. */
export class TrinoStatement {
  readonly #client: TrinoClient;
  readonly #options: StatementOptions;
  /** Aborted to close the request in flight. */
  readonly #controller = new AbortController();
  /** The page being read. */
  #page: JsonRows | null = null;
  /** Whether the page being read has given a row, and when it was asked for. */
  #rowsOnPage = false;
  #askedAt = 0;
  /** Pages in a row that came at once without a row. */
  #quick = 0;
  /** The pages asked for. */
  readonly #pages = new StatementPages();
  /** What the pages say of the columns, and whether the one being read has said it. */
  readonly #description = new ColumnsDescribed();
  #described = false;
  /** The path of the page last asked for, and of the one after it once it is known. */
  #current: string | null = null;
  #next: string | null = null;
  #ended = false;
  #stopped: Promise<StopOutcome> | null = null;
  /** The statement's id in Trino, once it is posted. */
  id: string | null = null;
  /** The result's columns, once Trino has planned the statement. */
  columns: readonly TrinoColumn[] | null = null;

  constructor(client: TrinoClient, options: StatementOptions) {
    this.#client = client;
    this.#options = options;
  }

  /** Whether Trino said that the statement ended. */
  get ended(): boolean {
    return this.#ended;
  }

  /** Bytes of a row read in part, counted in the run's room. */
  get held(): number {
    return this.#page?.held ?? 0;
  }

  /** Bytes of the row `NO_ROOM` was given for, as far as it had arrived. */
  get dropped(): number {
    return this.#page?.dropped ?? 0;
  }

  /** Posts the statement and reads its pages until its columns are known; none for a statement without. */
  async start(
    text: string,
    headers: Readonly<Record<string, string>>,
  ): Promise<readonly TrinoColumn[]> {
    await this.#open(await this.#client.post(text, headers, this.#controller.signal));
    while (this.columns === null) {
      // Without columns it has no row either.
      await this.#nextOnPage(0);
      if (!(await this.#turn())) return [];
    }
    return this.columns;
  }

  /** The next row's JSON text, or null once there are no more; what else it gives is `JsonRows.next`'s. */
  async row(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    for (;;) {
      const row = await this.#nextOnPage(limit);
      if (row !== null) return row;
      if (!(await this.#turn())) return null;
    }
  }

  /** The next row of the page in hand, or null after its last; refuses one of a page that has not described its columns. */
  async #nextOnPage(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    const row = (await this.#page?.next(limit)) ?? null;
    if (row === null) return null;
    if (!this.#described) throw new UnreadableAnswer("A page has rows before their columns.");
    this.#rowsOnPage = true;
    return row;
  }

  /** Reads the rest of the page in hand and opens the one after it; false once there is none. */
  async #turn(): Promise<boolean> {
    const page = this.#page;
    if (page === null) return false;
    const document = await page.rest();
    this.#page = null;
    const next = pathOf(fieldOf(document, "nextUri"));
    this.#next = next;
    this.#ended = next === null;
    this.#report(document, this.#ended);
    const failed = failureOf(document);
    if (failed !== null) throw failed;
    if (!this.#described) this.#describe(document);
    if (next === null) return false;
    this.#pages.fresh(next);
    const { signal } = this.#controller;
    const quick = !this.#rowsOnPage && Date.now() - this.#askedAt < QUICK_MS;
    this.#quick = quick ? this.#quick + 1 : 0;
    if (this.#quick > QUICK_PAGES) await pause(QUICK_MS * 2, undefined, { signal, ref: false });
    this.#current = next;
    this.#next = null;
    this.#askedAt = Date.now();
    await this.#open(await this.#client.ask({ method: "GET", path: next, signal }));
    return true;
  }

  /** Reads a page as far as its rows. */
  async #open(answer: http.IncomingMessage): Promise<void> {
    const page = new JsonRows(
      answer,
      { rows: ["data"], skip: UNREAD, documentBytes: DOCUMENT_BYTES },
      this.#options.room,
    );
    this.#page = page;
    this.#rowsOnPage = false;
    const head = await page.head();
    const id = fieldOf(head, "id");
    if (typeof id !== "string") throw new UnreadableAnswer("A page names no statement.");
    if (this.id !== null && id !== this.id) {
      throw new UnreadableAnswer("A page is another statement's.");
    }
    this.id = id;
    this.#next = pathOf(fieldOf(head, "nextUri"));
    this.#described = this.#describe(head);
  }

  /** Takes the columns a page describes, which are those of every page before it; whether it describes any. */
  #describe(page: unknown): boolean {
    const given = fieldOf(page, "columns");
    const columns = columnsOf(given);
    if (columns === null) return false;
    this.#description.agree(given);
    this.columns ??= columns;
    return true;
  }

  #report(page: unknown, final: boolean): void {
    const stats = fieldOf(page, "stats");
    if (typeof stats !== "object" || stats === null) return;
    this.#options.reportRead?.({
      rows: countOf(fieldOf(stats, "processedRows")),
      bytes: countOf(fieldOf(stats, "physicalInputBytes")),
      billedBytes: null,
      final,
    });
  }

  /**
   * Stops the statement, once: the page in flight is closed at once, and
   * Trino asked to cancel the statement and to say it ended. One it does not
   * confirm is waited out to its own time limit. Never rejects.
   */
  stop(): Promise<StopOutcome> {
    this.#stopped ??= this.#stop();
    return this.#stopped;
  }

  async #stop(): Promise<StopOutcome> {
    this.#controller.abort();
    this.#page?.destroy();
    if (this.#ended) return CONFIRMED;
    const path = this.#next ?? this.#current;
    // Not posted, or its answer not read: no page of it is asked for, and until one is Trino creates no query.
    if (path === null || this.id === null) return CONFIRMED;
    const why = await this.#client.cancel(path, this.id, (page) => this.#report(page, true));
    if (why === null) {
      this.#ended = true;
      return CONFIRMED;
    }
    return waitedOut(
      this.#options.deadline,
      unconfirmed(`${UNCONFIRMED[why]} Novi waited out the statement's own time limit.`),
    );
  }
}

/** The columns a page names; null where it names none yet. */
function columnsOf(columns: unknown): readonly TrinoColumn[] | null {
  if (columns === undefined || columns === null) return null;
  if (!Array.isArray(columns)) throw new UnreadableAnswer("A page's columns are no list.");
  return columns.map((column: unknown) => {
    const name = fieldOf(column, "name");
    const type = fieldOf(column, "type");
    if (typeof name !== "string" || typeof type !== "string") {
      throw new UnreadableAnswer("A column has no name or no type.");
    }
    return { name, type, signature: fieldOf(column, "typeSignature") };
  });
}
