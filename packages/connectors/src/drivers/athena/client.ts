import type http from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import type { FormChoices } from "@novi/core";
import { type AwsKeys, signRequest } from "../../aws/sigv4.ts";
import { errorField, unavailable } from "../../errors.ts";
import { checkedAgent, hostCheck, sendRequest } from "../../http-agent.ts";
import { JsonRows, UnreadableAnswer } from "../../json-rows.ts";
import type { NO_ROOM, TOO_LONG } from "../../lines.ts";
import { readMessage } from "../../message.ts";
import type { RunRoom } from "../../room.ts";
import { CONFIRMED, unconfirmed, waitedOut } from "../../run-control.ts";
import type { ConnectContext, ReadReport, StopOutcome } from "../../types.ts";
import { fieldOf } from "../trino-family/fields.ts";
import { ColumnsDescribed, SeenPages } from "../trino-family/pages.ts";
import {
  type AthenaColumn,
  AthenaRefusal,
  AthenaSilence,
  columnsOf,
  describedIn,
  type Execution,
  executionOf,
  givenList,
  isHeader,
  isOver,
  rowOf,
  textOf,
  tokenOf,
} from "./answer.ts";

/**
 * Amazon Athena's API over HTTPS, with no SDK: the operations Novi uses, as
 * AWS's published model of the service has them (its REST JSON protocol:
 * a method and path for each, their names in the path and the query, JSON
 * bodies), each signed for the region (`aws/sigv4.ts`).
 *
 * - **Only the endpoint of the data source is asked**, and no redirect is
 *   followed. A result is read through the same API, never from the bucket
 *   Athena writes it to.
 * - **Every request may be sent again.** Reads are reads, and a query is
 *   started with a token of its own, for which Athena starts one query
 *   however often it is asked. So a throttled request, an error of AWS's own,
 *   and a connection that broke are tried again after a wait that doubles.
 * - **Waiting holds nothing.** A query is asked about between pauses, with
 *   no connection held in them.
 * - **A stop is Athena's to confirm**: it is asked to stop the query, which
 *   it answers with no more than that it was asked, and then how the query
 *   is doing until it says that it ended.
 */

/** Where Athena is, and who asks. */
export interface AthenaPlace {
  region: string;
  host: string;
  port: number;
  /** `disable` for an endpoint on this machine over plain HTTP. */
  tls: "verify" | "disable";
  keys: AwsKeys;
  /** Queries that may read their results at once, a connection each. */
  size: number;
}

/** A pooled connection unused this long is closed, before AWS's own idle limit. */
const IDLE_SOCKET_MS = 5000;
/** Connections kept for starting and stopping queries, apart from those results are read on. */
const COMMAND_CONNECTIONS = 4;
/** How long Athena has to confirm that a query stopped. */
const STOP_GRACE_MS = 10_000;
/**
 * How long Athena has to answer a request in full. A page of a result has
 * to begin by then, and is read for as long as its run takes.
 */
const ANSWER_MS = 60_000;
/** The same for a request that starts a query, whatever stops its run meanwhile. */
const START_MS = 30_000;
/** The most an answer may hold besides a result's rows: fifty tables, each of columns by the hundred. */
const DOCUMENT_BYTES = 32 * 1024 * 1024;
/** The most rows a page of a result holds. */
const PAGE_ROWS = 1000;
/** The most names of one listing held at once: ten times the databases an account may have unless AWS raises it. */
const MOST_NAMES = 100_000;
/** The most pages read to find the names a person typed part of: a thousand names. */
const CHOICE_PAGES = 20;
/** Times a request is sent before what it was answered is taken for the answer: about ten seconds. */
const ATTEMPTS = 8;
/** Times a request is sent whose connection broke before it was answered. */
const CONNECTION_ATTEMPTS = 3;
/** The pause before a query is asked about again: the first, and the longest. */
const FIRST_POLL_MS = 100;
const LONGEST_POLL_MS = 1000;

/** The errors that say to ask less often, by their names. */
const THROTTLED: ReadonlySet<string> = new Set([
  "ThrottlingException",
  "TooManyRequestsException",
  "RequestLimitExceeded",
]);

/** Why a stop is not confirmed, in words that hold nothing of Athena's (`StopOutcome`). */
const UNCONFIRMED = {
  unstarted: "Athena did not say whether it had started the query.",
  refused: "Athena refused the request to stop the query, or to say how it is doing.",
  late: "Athena did not say in time that the query ended.",
  failed: "The request to stop the query was not answered as Athena answers one.",
} as const;

/** A request's signature, as its `Authorization` header holds it. */
const SIGNATURE = /\bSignature=[0-9a-f]{64}/gi;

/** One operation of the API. */
interface Operation {
  /** Its name, which is also the permission it asks for (`athena:<name>`). */
  name: string;
  method: "GET" | "POST";
  path: readonly string[];
  query?: Readonly<Record<string, string>>;
  body?: Readonly<Record<string, unknown>>;
}

interface Asking {
  signal: AbortSignal;
  /** How long Athena has to answer in full, in milliseconds (`ANSWER_MS` where it is not given). */
  within?: number;
  /** Starts or stops a query: sent on the connections kept for that, and heard out though the client is closed. */
  command?: true;
  /** Asked before a refused request is sent again. */
  goesOn?: () => boolean;
}

/** A query to start. */
export interface AthenaQuery {
  text: string;
  /** The constants for its `?`s, in their order. */
  parameters: readonly string[];
  /** What Athena knows the request by: the same one twice starts one query. 32 to 128 characters. */
  token: string;
  catalog: string;
  database: string | undefined;
  workgroup: string;
  /** Where the result is written; undefined for where the workgroup says. */
  output: string | undefined;
}

const queryPath = (id: string, ...rest: string[]): string[] => ["query-executions", id, ...rest];

/** A listing whose items have names: its operation, and where its answers have the items and the name of each. */
export interface Listing {
  operation: Operation;
  key: string;
  name: string;
}

/** The account's workgroups. */
export const WORKGROUP_LISTING: Listing = {
  operation: { name: "ListWorkGroups", method: "GET", path: ["workgroups"] },
  key: "WorkGroups",
  name: "Name",
};

/** The account's data catalogs, as Athena lists them. */
export const CATALOG_LISTING: Listing = {
  operation: { name: "ListDataCatalogs", method: "GET", path: ["data-catalogs"] },
  key: "DataCatalogsSummary",
  name: "CatalogName",
};

/** A catalog's databases. */
export const databasesOf = (catalog: string): Listing => ({
  operation: {
    name: "ListDatabases",
    method: "GET",
    path: ["data-catalogs", catalog, "databases"],
  },
  key: "DatabaseList",
  name: "Name",
});

/** A request's `Host` header: the port where it is not the scheme's own, an IPv6 address in brackets. */
function hostHeader(host: string, port: number, own: number): string {
  const name = host.includes(":") ? `[${host}]` : host;
  return port === own ? name : `${name}:${port}`;
}

/** Whether a request answered so may be answered otherwise a little later. */
const passes = ({ type, status }: AthenaRefusal): boolean =>
  THROTTLED.has(type) || status === 429 || status >= 500;

const closedError = () => unavailable("This connection to Athena was closed.");

/**
 * Whether Athena may have started a query though the request ended with
 * `error`: one refused, or that never reached it, started nothing; one that
 * failed on AWS's side may have.
 */
function mayHaveStarted(error: unknown): boolean {
  const code = errorField(error, "code");
  return (
    (error instanceof AthenaRefusal && error.status >= 500) ||
    error instanceof AthenaSilence ||
    error instanceof UnreadableAnswer ||
    code === "ECONNRESET" ||
    code === "EPIPE"
  );
}

/** The token of the page after `answer`, where the series has not had it; null on the last. */
function nextOf(answer: unknown, pages: SeenPages): string | null {
  const token = tokenOf(answer);
  return token === null ? null : pages.fresh(token);
}

/** The next wait of a series that doubles, anywhere in its upper half, so that servers do not ask in step. */
const jittered = (wait: number): number => wait * (0.5 + Math.random() / 2);

/** The connections to Athena, and the requests sent on them. */
export class AthenaClient {
  readonly #place: AthenaPlace;
  readonly #checkHost: () => Promise<void>;
  readonly #agent: http.Agent;
  /** Connections of their own for starts and stops, so one is sent while results are read on every other. */
  readonly #commands: http.Agent;
  #closed = false;
  /** Queries being started, and stops Athena has not confirmed yet. */
  readonly #unsettled = new Set<Promise<unknown>>();

  constructor(place: AthenaPlace, context: ConnectContext) {
    this.#place = place;
    const { host, port, tls, size } = place;
    this.#checkHost = hostCheck(host, port, context);
    this.#agent = checkedAgent({ port, tls, size, idleMs: IDLE_SOCKET_MS }, context);
    this.#commands = checkedAgent(
      { port, tls, size: COMMAND_CONNECTIONS, idleMs: IDLE_SOCKET_MS },
      context,
    );
  }

  /** Whether `close` was called: no query is started any more. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Closes every connection, once the queries being started have ids to be
   * stopped by, and the stops asked for are confirmed or out of time.
   */
  async close(): Promise<void> {
    this.#closed = true;
    this.#agent.destroy();
    while (this.#unsettled.size > 0) {
      await Promise.allSettled(this.#unsettled);
      // A query started meanwhile is asked to stop within this turn.
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.#commands.destroy();
  }

  /** Keeps `close` waiting until `work` has settled. */
  #heardOut<T>(work: Promise<T>): Promise<T> {
    this.#unsettled.add(work);
    const settled = () => {
      this.#unsettled.delete(work);
    };
    work.then(settled, settled);
    return work;
  }

  async #send(operation: Operation, asking: Asking): Promise<http.IncomingMessage> {
    if (this.#closed && !asking.command) throw closedError();
    const { host, port, tls, region, keys } = this.#place;
    await this.#checkHost();
    const { method, path, query } = operation;
    const body =
      method === "GET" ? undefined : Buffer.from(JSON.stringify(operation.body ?? {}), "utf8");
    const signed = signRequest(
      {
        method,
        host: hostHeader(host, port, tls === "disable" ? 80 : 443),
        path,
        query,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body,
        region,
        service: "athena",
        now: Date.now(),
      },
      keys,
    );
    return sendRequest({
      agent: asking.command ? this.#commands : this.#agent,
      tls,
      host,
      port,
      method,
      path: signed.path,
      headers: signed.headers,
      body,
      signal: asking.signal,
      answerMs: ANSWER_MS,
    });
  }

  /** Sends an operation until it is answered; any answer but a 200 rejects as an `AthenaRefusal`. */
  async #ask(operation: Operation, asking: Asking): Promise<http.IncomingMessage> {
    const { signal } = asking;
    let wait = 100;
    for (let attempt = 1; ; attempt++) {
      let answer: http.IncomingMessage;
      try {
        answer = await this.#send(operation, asking);
      } catch (error) {
        const code = errorField(error, "code");
        const cut = code === "ECONNRESET" || code === "EPIPE";
        if (!cut || signal.aborted || attempt >= CONNECTION_ATTEMPTS) throw error;
        await pause(jittered(wait), undefined, { signal, ref: false });
        continue;
      }
      if (answer.statusCode === 200) return answer;
      const refusal = await refusalOf(answer, operation.name);
      if (!passes(refusal) || attempt >= ATTEMPTS || asking.goesOn?.() === false) throw refusal;
      await pause(jittered(wait), undefined, { signal, ref: false });
      wait = Math.min(wait * 2, 4000);
    }
  }

  /** Asks for an operation whose success is its whole answer: AWS sends no body with it, and what one holds says nothing. */
  async #tell(operation: Operation, asking: Asking): Promise<void> {
    const answer = await this.#ask(operation, asking);
    // Read all the same: only then is the connection free again.
    answer.resume();
  }

  /** An operation's whole answer, but for a result's rows, which are read past. */
  async #document(operation: Operation, asking: Asking): Promise<unknown> {
    const { within = ANSWER_MS } = asking;
    const late = AbortSignal.timeout(within);
    const signal = AbortSignal.any([asking.signal, late]);
    try {
      const answer = await this.#ask(operation, { ...asking, signal });
      return await new JsonRows(answer, {
        rows: ["ResultSet", "Rows"],
        skip: [["ResultSet", "Rows"]],
        documentBytes: DOCUMENT_BYTES,
      }).rest();
    } catch (error) {
      if (late.aborted && !asking.signal.aborted) throw new AthenaSilence(within);
      throw error;
    }
  }

  /**
   * Starts a query and gives its id. It is not stopped once it is sent, so
   * that a query Athena started is known and can be stopped; `goesOn` says
   * whether one refused for now is still wanted.
   */
  start(query: AthenaQuery, goesOn: () => boolean): Promise<string> {
    if (this.#closed) return Promise.reject(closedError());
    return this.#heardOut(this.#start(query, goesOn));
  }

  async #start(query: AthenaQuery, goesOn: () => boolean): Promise<string> {
    const { text, parameters, token, catalog, database, workgroup, output } = query;
    const answer = await this.#document(
      {
        name: "StartQueryExecution",
        method: "POST",
        path: ["query-executions"],
        body: {
          QueryString: text,
          ClientRequestToken: token,
          QueryExecutionContext: {
            Catalog: catalog,
            ...(database === undefined ? {} : { Database: database }),
          },
          WorkGroup: workgroup,
          ...(output === undefined ? {} : { ResultConfiguration: { OutputLocation: output } }),
          ...(parameters.length === 0 ? {} : { ExecutionParameters: parameters }),
        },
      },
      { signal: new AbortController().signal, within: START_MS, command: true, goesOn },
    );
    const id = textOf(fieldOf(answer, "QueryExecutionId"));
    if (id === null) throw new UnreadableAnswer("A query was started without an id.");
    return id;
  }

  /** How a query is doing. */
  async execution(id: string, asking: Asking): Promise<Execution> {
    return executionOf(
      await this.#document(
        { name: "GetQueryExecution", method: "GET", path: queryPath(id) },
        asking,
      ),
      id,
    );
  }

  #results(id: string, rows: number, next: string | null): Operation {
    return {
      name: "GetQueryResults",
      method: "GET",
      path: queryPath(id, "results"),
      query: { MaxResults: String(rows), ...(next === null ? {} : { NextToken: next }) },
    };
  }

  /** A result as far as its first row, for its columns: a page may describe them after its rows. */
  head(id: string, signal: AbortSignal): Promise<unknown> {
    return this.#document(this.#results(id, 1, null), { signal });
  }

  /** A page of a result: its first, or the one `next` names. */
  page(id: string, next: string | null, signal: AbortSignal): Promise<http.IncomingMessage> {
    return this.#ask(this.#results(id, PAGE_ROWS, next), { signal });
  }

  /**
   * Stops a query and gives null once Athena says it ended, which `ended` is
   * given. Else why it is not known, within `STOP_GRACE_MS`. Never rejects.
   */
  cancel(
    id: string,
    ended: (execution: Execution) => void,
  ): Promise<keyof typeof UNCONFIRMED | null> {
    return this.#heardOut(this.#cancel(id, ended));
  }

  async #cancel(
    id: string,
    ended: (execution: Execution) => void,
  ): Promise<keyof typeof UNCONFIRMED | null> {
    const signal = AbortSignal.timeout(STOP_GRACE_MS);
    const asking = { signal, command: true } as const;
    try {
      // A refusal is told of only where the query did not end by itself meanwhile.
      const refused = await this.#tell(
        { name: "StopQueryExecution", method: "POST", path: queryPath(id, "stop") },
        asking,
      ).then(
        () => null,
        (error: unknown) => ({ error }),
      );
      for (let wait = FIRST_POLL_MS; ; wait = Math.min(wait * 1.5, LONGEST_POLL_MS)) {
        const execution = await this.execution(id, asking);
        if (isOver(execution)) {
          ended(execution);
          return null;
        }
        if (refused !== null) throw refused.error;
        await pause(wait, undefined, { signal, ref: false });
      }
    } catch (error) {
      if (signal.aborted) return "late";
      return error instanceof AthenaRefusal ? "refused" : "failed";
    }
  }

  /** The pages of a listing, each the items at `key` of its answer, and whether another follows. */
  async *#pages(
    operation: Operation,
    key: string,
    signal: AbortSignal,
  ): AsyncGenerator<{ items: readonly unknown[]; more: boolean }> {
    const pages = new SeenPages();
    let next: string | null = null;
    do {
      const query: Record<string, string> = {
        MaxResults: "50",
        ...(next === null ? {} : { NextToken: next }),
      };
      const answer = await this.#document({ ...operation, query }, { signal });
      next = nextOf(answer, pages);
      yield { items: givenList(fieldOf(answer, key), key), more: next !== null };
    } while (next !== null);
  }

  /** The names of a listing's items, a page at a time. */
  async *#names({
    operation,
    key,
    name,
    signal,
  }: Listing & { signal: AbortSignal }): AsyncGenerator<{ names: string[]; more: boolean }> {
    for await (const { items, more } of this.#pages(operation, key, signal)) {
      const names = items.map((item) => textOf(fieldOf(item, name)) ?? "");
      if (names.includes("")) throw new UnreadableAnswer(`One of ${key} has no name.`);
      yield { names, more };
    }
  }

  /**
   * The first `limit` names of a listing that hold `search`, whatever its
   * case, in Athena's order, and how many more there are: null where that
   * would take reading on. No page is asked for once there are enough.
   */
  async choices(
    listing: Listing,
    { search, limit }: { search: string; limit: number },
    signal: AbortSignal,
  ): Promise<FormChoices> {
    const wanted = search.toLowerCase();
    const found: string[] = [];
    let pages = 0;
    for await (const { names, more } of this.#names({ ...listing, signal })) {
      pages += 1;
      found.push(...names.filter((name) => name.toLowerCase().includes(wanted)));
      if (more && (found.length >= limit || pages >= CHOICE_PAGES)) {
        return { choices: found.slice(0, limit), more: null };
      }
    }
    return { choices: found.slice(0, limit), more: Math.max(0, found.length - limit) };
  }

  /** Reads the first of a catalog's databases: rejects where it cannot be read. */
  async checkCatalog(catalog: string, signal: AbortSignal): Promise<void> {
    await this.#names({ ...databasesOf(catalog), signal }).next();
  }

  /** The names of a catalog's databases, all of them. */
  async databases(catalog: string, signal: AbortSignal): Promise<string[]> {
    const all: string[] = [];
    for await (const { names } of this.#names({ ...databasesOf(catalog), signal })) {
      all.push(...names);
      if (all.length > MOST_NAMES) {
        throw unavailable(
          `This data catalog has more than ${MOST_NAMES.toLocaleString("en-US")} databases, which is more than Novi lists.`,
        );
      }
    }
    return all;
  }

  /** The tables of a catalog's database, fifty at a time, as `TableMetadata` describes each. */
  async *tables(
    catalog: string,
    database: string,
    signal: AbortSignal,
  ): AsyncGenerator<readonly unknown[]> {
    const path = ["data-catalogs", catalog, "databases", database, "tables"];
    const operation = { name: "ListTableMetadata", method: "GET", path } as const;
    for await (const { items } of this.#pages(operation, "TableMetadataList", signal)) yield items;
  }

  /** A workgroup, as `WorkGroup` describes it. */
  async workgroup(name: string, signal: AbortSignal): Promise<unknown> {
    const answer = await this.#document(
      { name: "GetWorkGroup", method: "GET", path: ["workgroups", name] },
      { signal },
    );
    return fieldOf(answer, "WorkGroup");
  }
}

/** Reads the answer of a refused request: its error's type from the header or the body, as REST JSON gives it. */
async function refusalOf(answer: http.IncomingMessage, operation: string): Promise<AthenaRefusal> {
  const read = await readMessage(answer as AsyncIterable<Buffer>).catch(() => null);
  const text = read?.text().trim() ?? "";
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // No answer of Athena's own: what it says is told as it is.
  }
  const named =
    textOf(answer.headers["x-amzn-errortype"]) ??
    textOf(fieldOf(body, "__type")) ??
    textOf(fieldOf(body, "code")) ??
    "";
  const said = textOf(fieldOf(body, "Message")) ?? textOf(fieldOf(body, "message"));
  return new AthenaRefusal(
    {
      status: answer.statusCode ?? 0,
      // `com.amazonaws.athena#InvalidRequestException:http://…`: only the name in the middle.
      type: (named.split(":")[0] ?? "").replace(/^.*#/, ""),
      operation,
      bytes: said === null ? read?.bytes : undefined,
    },
    // What refuses a request may repeat it, its signature with it.
    (said ?? (body === undefined ? text : "")).replace(SIGNATURE, "Signature=[hidden]"),
  );
}

/** What a query is run with. */
export interface QueryOptions {
  /** The run's room, where its rows are counted; none for a query of Novi's own. */
  room?: RunRoom | undefined;
  reportRead?: ReadReport | undefined;
  /** Given the bytes scanned, each time Athena says them, up to its last word: the error to refuse it with, or null. */
  tooMuch?: ((scanned: number) => Error | null) | undefined;
  /** Until when a stop Athena does not confirm is waited out (epoch milliseconds). */
  deadline: number;
}

const MEGABYTE = 1_000_000;
/** The least a query is billed for. */
const LEAST_BILLED = 10 * MEGABYTE;

/**
 * The bytes a query is billed for by what it scanned ("SQL queries with per
 * TB scanned pricing"), as Novi works them out from AWS's words: to the next
 * megabyte and at least ten, but nothing for one that failed or that is no
 * DML. Null on reserved capacity, and where Athena does not say what the
 * query was or what it scanned.
 */
function billedFor(execution: Execution): number | null {
  const { state, headed, scanned, reserved } = execution;
  if (reserved) return null;
  if (state === "FAILED" || headed === false) return 0;
  if (headed === null || scanned === null) return null;
  return Math.max(LEAST_BILLED, Math.ceil(scanned / MEGABYTE) * MEGABYTE);
}

/** One query (`PagedStatement`): started, waited for, its result read a row at a time, and its stop. */
export class AthenaStatement {
  readonly #client: AthenaClient;
  readonly #options: QueryOptions;
  /** Aborted to stop waiting for the query and to close the request in flight, but not the one that starts it. */
  readonly #controller = new AbortController();
  #starting: Promise<string> | null = null;
  /** The page being read, and the tokens pages were asked for by. */
  #page: JsonRows | null = null;
  readonly #pages = new SeenPages();
  /** What the result's answers say of its columns. */
  readonly #description = new ColumnsDescribed();
  /** The columns whose names a DML statement's result begins with, until they have been read past. */
  #header: readonly AthenaColumn[] | null = null;
  /** Whether Athena said that the query ended. */
  #ended = false;
  #stopped: Promise<StopOutcome> | null = null;
  /** The query's id in Athena (`QueryExecutionId`), once it is started. */
  id: string | null = null;

  constructor(client: AthenaClient, options: QueryOptions) {
    this.#client = client;
    this.#options = options;
  }

  /** Whether Athena said that the query ended, and no page of its result is being read. */
  get ended(): boolean {
    return this.#ended && this.#page === null;
  }

  /** Bytes of a row read in part, counted in the run's room. */
  get held(): number {
    return this.#page?.held ?? 0;
  }

  /** Bytes of the row `NO_ROOM` was given for, as far as it had arrived. */
  get dropped(): number {
    return this.#page?.dropped ?? 0;
  }

  /** Starts the query, waits until it has succeeded, and gives its result's columns. */
  async start(query: AthenaQuery): Promise<readonly AthenaColumn[]> {
    const { signal } = this.#controller;
    signal.throwIfAborted();
    this.#starting = this.#client
      .start(query, () => !signal.aborted)
      .then((started) => {
        this.id = started;
        return started;
      });
    const id = await this.#starting;
    signal.throwIfAborted();
    const execution = await this.#finished(id);
    if (execution.headed === null) {
      throw new UnreadableAnswer(
        "Athena did not say what kind of statement this is, so whether its result begins with the columns' names is not known.",
      );
    }
    const head = await this.#client.head(id, signal);
    const columns = columnsOf(head);
    this.#agrees(head);
    if (execution.headed) this.#header = columns;
    await this.#open(id, null);
    return columns;
  }

  /** Asks how the query is doing until it has succeeded; rejects as it fails. */
  async #finished(id: string): Promise<Execution> {
    const { signal } = this.#controller;
    for (let wait = FIRST_POLL_MS; ; wait = Math.min(wait * 1.5, LONGEST_POLL_MS)) {
      const execution = await this.#client.execution(id, { signal });
      this.#ended = isOver(execution);
      this.#report(execution);
      if (execution.failure !== null) throw execution.failure;
      // Once more for one that has succeeded: what it scanned may be told only then.
      const { scanned } = execution;
      const refused = scanned === null ? null : (this.#options.tooMuch?.(scanned) ?? null);
      if (refused !== null) throw refused;
      if (this.#ended) return execution;
      await pause(wait, undefined, { signal, ref: false });
    }
  }

  /** Refuses a page that describes other columns than the result's: its values are not theirs. */
  #agrees(page: unknown): void {
    const described = describedIn(page);
    if (described !== undefined) this.#description.agree(described);
  }

  async #open(id: string, next: string | null): Promise<void> {
    const page = new JsonRows(
      await this.#client.page(id, next, this.#controller.signal),
      { rows: ["ResultSet", "Rows"], documentBytes: DOCUMENT_BYTES },
      this.#options.room,
    );
    this.#page = page;
    this.#agrees(await page.head());
  }

  /** The next row's JSON text, or null once there are no more; what else it gives is `JsonRows.next`'s. */
  async row(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    for (;;) {
      const page = this.#page;
      if (page === null || this.id === null) return null;
      const row = await page.next(limit);
      if (row === null) {
        const answer = await page.rest();
        this.#agrees(answer);
        const next = nextOf(answer, this.#pages);
        if (!page.found) throw new UnreadableAnswer("A page of a result has no list of rows.");
        this.#page = null;
        if (next === null) return null;
        await this.#open(this.id, next);
        continue;
      }
      const header = this.#header;
      if (header === null || typeof row !== "string") return row;
      this.#header = null;
      if (!isHeader(rowOf(row), header)) {
        throw new UnreadableAnswer("A result does not begin with its columns' names.");
      }
    }
  }

  #report(execution: Execution): void {
    const { scanned } = execution;
    const final = isOver(execution);
    if (scanned === null && !final) return;
    this.#options.reportRead?.({
      rows: null,
      bytes: scanned,
      billedBytes: final ? billedFor(execution) : null,
      final,
    });
  }

  /**
   * Stops the query, once: whatever waits for it ends at once, and Athena is
   * asked to stop it and to say that it ended. A stop it does not confirm is
   * waited out to `deadline`. Never rejects.
   */
  stop(): Promise<StopOutcome> {
    this.#stopped ??= this.#stop();
    return this.#stopped;
  }

  async #stop(): Promise<StopOutcome> {
    this.#controller.abort();
    this.#page?.destroy();
    if (this.#ended || this.#starting === null) return CONFIRMED;
    let why: keyof typeof UNCONFIRMED | null;
    try {
      const id = await this.#starting;
      why = await this.#client.cancel(id, (execution) => this.#report(execution));
    } catch (error) {
      why = mayHaveStarted(error) ? "unstarted" : null;
    }
    if (why === null) {
      this.#ended = true;
      return CONFIRMED;
    }
    return waitedOut(
      this.#options.deadline,
      unconfirmed(
        `${UNCONFIRMED[why]} Athena has no time limit for one query but the account's own (DML query timeout); Novi held the run's place until the run's own time limit had passed.`,
      ),
    );
  }
}
