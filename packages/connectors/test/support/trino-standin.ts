import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import {
  type ServiceColumn,
  type ServiceEngine,
  ServiceFailure,
  type ServiceStatement,
} from "./trino-engine.ts";

/**
 * A stand-in for a Trino coordinator, written from its documentation and
 * the source of its statement resources. It speaks the client protocol and
 * nothing else, and is as strict as the protocol is: a statement starts only
 * once its first page is asked for, a page can be asked for again only while
 * it is the last, and one before it is gone. A statement asked to be
 * cancelled before Trino has created it goes on being created, and is
 * cancelled then (`creation`). What no client of Trino's sends
 * is refused and kept in `problems`, which tests hold to be empty.
 *
 * Its statements run on DuckDB (`trino-engine.ts`). `script` answers in its
 * place, for what a server or what stands before it may answer.
 */

/** How the stand-in signs clients in. Any user name does where neither is given. */
export interface TrinoSignIn {
  user?: string;
  password?: string;
  token?: string;
}

export interface TrinoStandInOptions {
  engine?: ServiceEngine;
  signIn?: TrinoSignIn;
  tls?: { key: string; cert: string };
  version?: string;
  /** At most this many rows a page. */
  pageRows?: number;
  /**
   * Describes a statement's columns with its first rows only. Trino may name
   * them once it planned the statement, on a page without rows: with this, a
   * statement still reading has given none, however long it is waited for.
   */
  columnsWithRows?: boolean;
  /** Waited for before a statement whose first page was asked for is created; at once when absent. */
  creation?: () => Promise<void>;
}

/** A request as the stand-in received it. */
export interface Received {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Answers a request itself and says so; false leaves it to the stand-in. */
export type Script = (received: Received, reply: http.ServerResponse) => boolean | Promise<boolean>;

/** The address its pages are named by: a host of its own, which nothing may follow. */
const INSIDE = "http://coordinator.internal:8080";
/** How long a page waits for something to say, a tenth of Trino's own second. */
const PAGE_WAIT_MS = 100;
/** The most characters a statement may have (`query.max-length`). */
const QUERY_CHARACTERS = 1_000_000;
/** A page ends at about this many bytes, as Trino's do. */
const PAGE_BYTES = 1024 * 1024;

const sleep = (ms: number) => new Promise<"late">((resolve) => setTimeout(resolve, ms, "late"));

/** A statement as the stand-in holds it. */
interface Held {
  id: string;
  slug: string;
  label: string | undefined;
  text: string;
  constants: string[];
  schema: string | undefined;
  /** The failure it was accepted with, given on its first page. */
  refused: ServiceFailure | null;
  limits: { timeMs: number; readBytes: number };
  /** Its creation, once its first page is asked for; whether it is over, and whether it is to be cancelled then. */
  creating: Promise<void> | null;
  created: boolean;
  unwanted: boolean;
  /** The page asked for last while it was queued. */
  queuedAt: number;
  statement: ServiceStatement | null;
  timer: NodeJS.Timeout | null;
  columns: ServiceColumn[] | null;
  /** Rows on their way from the engine, asked for by a page that ended before they came. */
  coming: Promise<unknown[][] | null> | null;
  failure: ServiceFailure | null;
  /** Whether its rows ended, or it failed. */
  over: boolean;
  last: { token: number; page: string } | null;
  /** The token of the next page; null once there is none. */
  next: number | null;
}

/** The text and values of a statement as posted: `EXECUTE IMMEDIATE '…' USING …`, or a statement alone. */
function opened(body: string): { text: string; constants: string[] } {
  const immediate = /^EXECUTE IMMEDIATE '((?:[^']|'')*)' USING (.+)$/s.exec(body);
  if (immediate === null) return { text: body, constants: [] };
  const [, text = "", given = ""] = immediate;
  const constants = given.match(/'(?:[^']|'')*'|[^',\s]+/g) ?? [];
  if (constants.join(", ") !== given) {
    throw new ServiceFailure("SYNTAX_ERROR", "line 1:1: mismatched input");
  }
  return { text: text.replaceAll("''", "'"), constants };
}

export class TrinoStandIn {
  readonly received: Received[] = [];
  /** What it was sent that no client of Trino's sends. */
  readonly problems: string[] = [];
  /** Answers in the stand-in's place where it says so. */
  script: Script | null = null;
  readonly #options: TrinoStandInOptions;
  readonly #server: http.Server;
  readonly #held = new Map<string, Held>();
  #count = 0;

  constructor(options: TrinoStandInOptions = {}) {
    this.#options = options;
    const answer = (request: http.IncomingMessage, reply: http.ServerResponse) => {
      this.#answer(request, reply).catch((error: unknown) => {
        this.problems.push(`The stand-in failed: ${String(error)}`);
        reply.destroy();
      });
    };
    this.#server =
      options.tls === undefined
        ? http.createServer(answer)
        : https.createServer(options.tls, answer);
  }

  async start(port = 0): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(port, "127.0.0.1", resolve);
    });
    return this.port;
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const held of this.#held.values()) this.#over(held);
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    this.#server.closeAllConnections();
    await closed;
  }

  /** Whether nothing the stand-in holds runs or may still be created. */
  get idle(): boolean {
    return [...this.#held.values()].every((held) => held.over || held.creating === null);
  }

  /** The rows read so far by the statement a run labelled; null once nothing of it runs. */
  running(label: string): number | null {
    for (const held of this.#held.values()) {
      if (held.label === label && held.statement !== null && !held.over) {
        return held.statement.read.rows;
      }
    }
    return null;
  }

  #refuse(reply: http.ServerResponse, problem: string): void {
    this.problems.push(problem);
    reply.writeHead(400, { "Content-Type": "text/plain" }).end(problem);
  }

  async #answer(request: http.IncomingMessage, reply: http.ServerResponse): Promise<void> {
    const pieces: Buffer[] = [];
    for await (const piece of request as AsyncIterable<Buffer>) pieces.push(piece);
    const received: Received = {
      method: request.method ?? "",
      path: request.url ?? "",
      headers: request.headers,
      body: Buffer.concat(pieces).toString("utf8"),
    };
    this.received.push(received);
    if (this.script !== null && (await this.script(received, reply))) return;
    // Trino asks for them with a statement's `POST` alone; a gateway in front of it, with everything.
    if (!this.#signedIn(received.headers)) {
      reply
        .writeHead(401, { "WWW-Authenticate": 'Basic realm="Trino"', "Content-Type": "text/plain" })
        .end("Access Denied: Invalid credentials");
      return;
    }
    const { method, path } = received;
    if (path === "/v1/info" && method === "GET") {
      json(reply, {
        nodeVersion: { version: this.#options.version ?? "476" },
        environment: "test",
        coordinator: true,
        starting: false,
        uptime: "5.00m",
      });
      return;
    }
    if (path === "/v1/statement" && method === "POST") {
      this.#post(received, reply);
      return;
    }
    const page = /^\/v1\/statement\/(queued|executing)\/([^/]+)\/([^/]+)\/(\d+)$/.exec(path);
    const held = page === null ? undefined : this.#held.get(page[2] ?? "");
    if (page === null || held === undefined || held.slug !== page[3]) {
      reply.writeHead(404).end("Query not found");
      return;
    }
    if (method === "DELETE") {
      if (page[1] === "queued" && !held.created) held.unwanted = true;
      else this.#cancel(held);
      reply.writeHead(204).end();
      return;
    }
    if (method !== "GET") {
      reply.writeHead(405).end();
      return;
    }
    await this.#page(held, page[1] === "queued", Number(page[4]), reply);
  }

  #signedIn(headers: http.IncomingHttpHeaders): boolean {
    const { user, password, token } = this.#options.signIn ?? {};
    if (token !== undefined) return headers.authorization === `Bearer ${token}`;
    if (password !== undefined) {
      const expected = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
      return headers.authorization === `Basic ${expected}`;
    }
    return headers.authorization === undefined;
  }

  /** What a posted statement lacks that Novi always sends, or null. */
  #lacking(one: (name: string) => string | undefined, body: string): string | null {
    if (this.#options.signIn?.token === undefined && one("x-trino-user") === undefined) {
      return "User must be set";
    }
    if (one("content-type") !== "text/plain; charset=utf-8") {
      return "A statement was posted that is not said to be text in UTF-8.";
    }
    if (one("x-trino-time-zone") !== "UTC") {
      return "A statement was posted in a zone other than UTC.";
    }
    if (one("x-trino-client-capabilities") !== "PARAMETRIC_DATETIME") {
      return "A statement was posted that takes times in milliseconds alone.";
    }
    if (one("x-trino-source") !== "novi" || one("x-trino-transaction-id") !== "NONE") {
      return "A statement was posted without its source or transaction.";
    }
    return body.trim() === "" ? "SQL statement is empty" : null;
  }

  #post({ headers, body }: Received, reply: http.ServerResponse): void {
    const one = (name: string): string | undefined => {
      const value = headers[name];
      return typeof value === "string" ? value : undefined;
    };
    const lacking = this.#lacking(one, body);
    if (lacking !== null) {
      this.#refuse(reply, lacking);
      return;
    }
    const limits = { timeMs: Number.POSITIVE_INFINITY, readBytes: Number.POSITIVE_INFINITY };
    let refused: ServiceFailure | null = null;
    for (const property of one("x-trino-session")?.split(",") ?? []) {
      const time = /^query_max_run_time=(\d+)ms$/.exec(property)?.[1];
      const read = /^query_max_scan_physical_bytes=(\d+)B$/.exec(property)?.[1];
      if (time !== undefined) limits.timeMs = Number(time);
      else if (read !== undefined) limits.readBytes = Number(read);
      else {
        this.#refuse(reply, `Unknown session property ${property}`);
        return;
      }
    }
    let text = body;
    let constants: string[] = [];
    try {
      if (body.length > QUERY_CHARACTERS) {
        throw new ServiceFailure(
          "QUERY_TEXT_TOO_LARGE",
          `Query text length (${body.length}) exceeds the maximum length (${QUERY_CHARACTERS})`,
        );
      }
      if (/;\s*$/.test(body)) {
        throw new ServiceFailure(
          "SYNTAX_ERROR",
          "line 1:1: mismatched input ';'. Expecting: <EOF>",
        );
      }
      ({ text, constants } = opened(body));
      const catalog = one("x-trino-catalog");
      if (catalog === undefined ? text !== "SHOW CATALOGS" : catalog !== "lake") {
        throw new ServiceFailure("CATALOG_NOT_FOUND", `Catalog '${catalog ?? ""}' not found`);
      }
    } catch (error) {
      if (!(error instanceof ServiceFailure)) throw error;
      refused = error;
    }
    const id = `20261224_200000_${String(++this.#count).padStart(5, "0")}_abcde`;
    const held: Held = {
      id,
      slug: `y${randomBytes(12).toString("hex")}`,
      label: one("x-trino-client-info"),
      // A run's own time limit, which Trino itself tells of only outside a SELECT.
      text: text.replaceAll("novi_time_limit()", String(limits.timeMs)),
      constants,
      schema: one("x-trino-schema"),
      refused,
      limits,
      creating: null,
      created: false,
      unwanted: false,
      queuedAt: 0,
      statement: null,
      timer: null,
      columns: null,
      coming: null,
      failure: null,
      over: false,
      last: null,
      next: 0,
    };
    this.#held.set(id, held);
    // Nothing runs yet: a statement starts once its first page is asked for.
    json(reply, {
      id,
      infoUri: `${INSIDE}/ui/query.html?${id}`,
      nextUri: `${INSIDE}/v1/statement/queued/${id}/${held.slug}/1`,
      stats: { state: "QUEUED", queued: true, processedRows: 0, physicalInputBytes: 0 },
      warnings: [],
    });
  }

  #over(held: Held): void {
    held.over = true;
    if (held.timer !== null) clearTimeout(held.timer);
    held.timer = null;
    held.statement?.cancel();
  }

  /** Fails the statement, and forgets the page given last, which a cancel does whatever the statement's state. */
  #cancel(held: Held): void {
    held.last = null;
    held.columns = null;
    if (held.over) return;
    this.#fail(held, new ServiceFailure("USER_CANCELED", "Query was canceled"));
  }

  #fail(held: Held, failure: ServiceFailure): void {
    held.failure ??= failure;
    this.#over(held);
  }

  async #create(held: Held): Promise<void> {
    await this.#options.creation?.();
    held.created = true;
    if (held.unwanted) this.#cancel(held);
    if (held.statement === null && !held.over) await this.#start(held);
  }

  async #start(held: Held): Promise<void> {
    if (held.refused !== null) {
      this.#fail(held, held.refused);
      return;
    }
    const engine = this.#options.engine;
    if (engine === undefined) throw new Error("This stand-in runs no statements.");
    const statement = await engine.start(held.text, held.constants, held.schema);
    held.statement = statement;
    if (held.over) {
      statement.cancel();
      return;
    }
    if (statement.wouldRead > held.limits.readBytes) {
      this.#fail(
        held,
        new ServiceFailure(
          "EXCEEDED_SCAN_LIMIT",
          `Query exceeded physical bytes scan limit of ${held.limits.readBytes}B`,
          "INSUFFICIENT_RESOURCES",
        ),
      );
      return;
    }
    if (Number.isFinite(held.limits.timeMs)) {
      held.timer = setTimeout(() => {
        const limit = `Query exceeded maximum run time limit of ${held.limits.timeMs}ms`;
        this.#fail(
          held,
          new ServiceFailure("EXCEEDED_TIME_LIMIT", limit, "INSUFFICIENT_RESOURCES"),
        );
      }, held.limits.timeMs);
      held.timer.unref();
    }
  }

  async #page(
    held: Held,
    queued: boolean,
    token: number,
    reply: http.ServerResponse,
  ): Promise<void> {
    if (queued) {
      if (token !== held.queuedAt && token !== held.queuedAt + 1) {
        reply.writeHead(410).end("Invalid token");
        return;
      }
      held.queuedAt = token;
      held.creating ??= this.#create(held);
      await Promise.race([held.creating, sleep(PAGE_WAIT_MS)]);
      if (!held.created) {
        const said = this.#body(held, null, null);
        json(reply, {
          ...said,
          nextUri: `${INSIDE}/v1/statement/queued/${held.id}/${held.slug}/${token + 1}`,
          stats: { ...said.stats, state: "QUEUED", queued: true },
        });
        return;
      }
      // Created, it may still be starting.
      await held.creating;
      // A statement that failed as it was dispatched says so here, and names no other page.
      json(reply, held.over ? this.#body(held, null, null) : this.#body(held, null, 0));
      return;
    }
    if (held.last !== null && token === held.last.token) {
      reply.writeHead(200, { "Content-Type": "application/json" }).end(held.last.page);
      return;
    }
    if (held.last !== null && token < held.last.token) {
      reply.writeHead(410).end("Gone");
      return;
    }
    if (token !== held.next) {
      // With no page to compare it to, Trino takes the token for the next and fails where it is not.
      if (held.last === null && held.next !== null) {
        reply.writeHead(500).end("Expected token to equal next token");
      } else reply.writeHead(404).end("Not found");
      return;
    }
    const rows = await this.#rows(held);
    held.next = held.over && rows === null ? null : token + 1;
    const page = JSON.stringify(this.#body(held, rows, held.next));
    held.last = { token, page };
    reply.writeHead(200, { "Content-Type": "application/json" }).end(page);
  }

  /** The rows of the next page; none yet as an empty list, and null once the statement is over. */
  async #rows(held: Held): Promise<unknown[][] | null> {
    const { statement } = held;
    if (statement === null || held.over) return null;
    const late = sleep(PAGE_WAIT_MS);
    const rows: unknown[][] = [];
    try {
      if (held.columns === null) {
        const columns = await Promise.race([statement.columns, late]);
        if (columns === "late") return [];
        held.columns = columns;
      }
      let bytes = 0;
      const most = this.#options.pageRows ?? Number.POSITIVE_INFINITY;
      while (bytes < PAGE_BYTES && rows.length < most) {
        held.coming ??= statement.rows();
        const next = await Promise.race([held.coming, late]);
        if (next === "late") {
          if (rows.length === 0 && this.#options.columnsWithRows === true) held.columns = null;
          break;
        }
        held.coming = null;
        if (next === null) {
          // Rows first, and then a page that says there are no more.
          if (rows.length > 0) {
            held.coming = Promise.resolve(null);
            break;
          }
          this.#over(held);
          return null;
        }
        const taken = next.slice(0, most - rows.length);
        const left = next.slice(taken.length);
        if (left.length > 0) held.coming = Promise.resolve(left);
        rows.push(...taken);
        bytes += JSON.stringify(taken).length;
      }
      return rows;
    } catch (error) {
      this.#fail(
        held,
        error instanceof ServiceFailure
          ? error
          : new ServiceFailure("GENERIC_INTERNAL_ERROR", String(error), "INTERNAL_ERROR"),
      );
      return null;
    }
  }

  /** A page, its parts in the order Trino writes them. */
  #body(held: Held, rows: unknown[][] | null, next: number | null) {
    const { id, slug, failure, columns } = held;
    const read = held.statement?.read ?? { rows: 0, bytes: 0 };
    const place = failure?.at;
    return {
      id,
      infoUri: `${INSIDE}/ui/query.html?${id}`,
      partialCancelUri: null,
      ...(next === null
        ? {}
        : { nextUri: `${INSIDE}/v1/statement/executing/${id}/${slug}/${next}` }),
      ...(columns === null
        ? {}
        : {
            columns: columns.map(({ name, type, signature }) => ({
              name,
              type,
              typeSignature: signature,
            })),
          }),
      ...(rows === null || rows.length === 0 ? {} : { data: rows }),
      stats: {
        state: failure !== null ? "FAILED" : next === null ? "FINISHED" : "RUNNING",
        queued: false,
        rootStage: { stageId: "0", subStages: [{ stageId: "1", nodes: [1, 2] }] },
        processedRows: read.rows,
        processedBytes: read.bytes,
        physicalInputBytes: read.bytes,
      },
      ...(failure === null
        ? {}
        : {
            error: {
              message: failure.message,
              errorCode: 1,
              errorName: failure.errorName,
              errorType: failure.errorType,
              ...(place === undefined
                ? {}
                : { errorLocation: { lineNumber: 1, columnNumber: place + 1 } }),
              failureInfo: {
                type: "io.trino.spi.TrinoException",
                stack: ["at {io}", "at [trino]"],
              },
            },
          }),
      warnings: [],
    };
  }
}

/** Answers with a document. */
export function json(reply: http.ServerResponse, body: unknown): void {
  reply.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}
