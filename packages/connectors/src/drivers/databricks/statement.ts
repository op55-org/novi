import { randomBytes } from "node:crypto";
import type { Readable } from "node:stream";
import { NoviError, type ParamKind } from "@novi/core";
import { JsonRows } from "../../json-rows.ts";
import type { NO_ROOM, TOO_LONG } from "../../lines.ts";
import type { RunRoom } from "../../room.ts";
import { CONFIRMED, unconfirmed } from "../../run-control.ts";
import type { SqlParam, StopOutcome } from "../../types.ts";
import {
  endedEarly,
  FailedStatement,
  mismatched,
  RefusedRequest,
  STATES,
  type State,
  unreadable,
} from "./errors.ts";
import { pause } from "./pause.ts";
import { databricksType, paramType } from "./types.ts";
import {
  type ApiRequest,
  brokeOff,
  readDocument,
  record,
  StorageRefused,
  type Workspace,
} from "./workspace.ts";

/**
 * One statement through the SQL Statement Execution API ("Statement
 * Execution API", `/api/2.0/sql/statements`): started without waiting for
 * it, asked for its state until it ends, stopped, and its result read part
 * by part, from the workspace (`INLINE`) or from the cloud storage it gives
 * links to (`EXTERNAL_LINKS`).
 *
 * A statement is started with `wait_timeout` `0s`, so its id is known at
 * once and it can be stopped from then on, and no connection is held while
 * it runs. One whose id never arrived is looked for by its label in the
 * history of queries ("Query History", `/api/2.0/sql/history/queries`).
 */

const STATEMENTS = "/api/2.0/sql/statements";
const HISTORY = "/api/2.0/sql/history/queries";

/** How a result is handed over. */
export type Disposition = "INLINE" | "EXTERNAL_LINKS";

/**
 * The most a result may hold that the workspace hands over itself, as the
 * service counts it: past 25 MiB it fails the statement, so the result is
 * cut a little before.
 */
const INLINE_BYTES = 24 * 1024 * 1024;
/**
 * The most the service is asked to make of a result for a run that may read
 * `bytes` of it. It counts its own form of the values ("`byte_limit`"),
 * which may be larger than what Novi counts, so it is given far more: Novi's
 * count cuts the rows, and this keeps a result nobody will read from being
 * written whole.
 */
const ceilingOf = (bytes: number): number => 4 * bytes + 16 * 1024 * 1024;

/** How long to wait before asking for a statement's state: at first a moment, then longer. */
const FIRST_POLL_MS = 100;
const LONGEST_POLL_MS = 5000;
const pollWait = (poll: number): number => Math.min(LONGEST_POLL_MS, FIRST_POLL_MS * 2 ** poll);
/** The same while a statement is being stopped. */
const LONGEST_STOP_POLL_MS = 2000;

/** A link that expires sooner than this is asked for anew before it is used. */
const LINK_MARGIN_MS = 30_000;
/** How long storage that is too busy is given before it is asked again. */
const BUSY_STORAGE_MS = 1000;

/**
 * How much of the history is looked through for one statement: the pages,
 * the newest queries first, from a little before it was sent, since the
 * service's clock may be behind.
 */
const HISTORY_PAGES = 5;
const HISTORY_PAGE = 100;
const CLOCK_MARGIN_MS = 5 * 60_000;

const LOST =
  "Databricks did not say whether it started this query, so Novi does not know its ID and could not stop it. The query may run at the warehouse until the warehouse's own time limit for a statement: its query history says.";
const NOT_STOPPED =
  "Databricks did not confirm that this query stopped before its time limit. The query may still run at the warehouse: its query history says.";

/** How often a statement the service was too busy to start is sent again. */
const START_TRIES = 5;

/** What a statement is started with. */
export interface StatementRequest {
  /** What the query history finds it by: letters, digits, and dashes, for a person to look for. */
  label: string;
  text: string;
  warehouse: string;
  params: readonly SqlParam[];
  kinds: readonly ParamKind[];
  disposition: Disposition;
  /** The most rows of the result; every one when absent. */
  rows?: number | undefined;
  /** What the run may read of it, in bytes; all of it when absent. */
  bytes?: number | undefined;
}

/**
 * The most an answer may hold beside its rows: a result's columns, and
 * where each of its parts begins.
 */
const AROUND_BYTES = 16 * 1024 * 1024;

/** What the service says of a result (`manifest`). */
export interface Manifest {
  columns: { name: string; type: string }[];
  /** How many parts and rows it has. */
  parts: number;
  rows: number;
  /** The rows before each part, and its own; null where the service does not list them. */
  chunks: { offset: number; rows: number }[] | null;
  /** Whether a limit cut it. */
  truncated: boolean;
}

/** Which part of a result an answer has, and where the part stands in it. */
interface Place {
  part: number;
  /** The rows before it, and its own. */
  offset: number;
  rows: number;
  /** The part after it; null for the last. */
  next: number | null;
}

/** Where a part of a result is in cloud storage. */
interface Link extends Place {
  url: string;
  /** When it stops working, in epoch milliseconds; null where it does not say. */
  expires: number | null;
}

/** An answer about a statement, without its rows. */
interface Said {
  state: State;
  error: { code: string; message: string };
  sqlState: string | null;
  manifest: Manifest | null;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * A count, which the service may write as a number or, as 64 bits are often
 * written in JSON, as digits; null for anything else, and for none.
 */
function count(value: unknown): number | null {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : null;
}

/** A count that must be there: without it nobody could say whether an answer is whole. */
function counted(value: unknown): number {
  const number = count(value);
  if (number === null) throw unreadable();
  return number;
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The columns a `schema` gives, in the order the rows hold them. */
function readColumns(value: unknown): Manifest["columns"] {
  const schema = record(value);
  const columns = list(schema.columns).map((each) => {
    const column = record(each);
    const type = text(column.type_text) || text(column.type_name);
    const name = text(column.name);
    if (name === null || type === null || type === "") throw unreadable();
    return { name, type: databricksType(type), position: counted(column.position) };
  });
  // As the rows hold them, however they are listed.
  columns.sort((a, b) => a.position - b.position);
  if (
    counted(schema.column_count) !== columns.length ||
    columns.some(({ position }, index) => position !== index)
  ) {
    throw unreadable();
  }
  return columns.map(({ name, type }) => ({ name, type }));
}

/** Where the parts of a result stand (`chunks`): each once, and together all of its rows. */
function readChunks(value: unknown, parts: number, rows: number): Manifest["chunks"] {
  if (value == null) return null;
  if (!Array.isArray(value) || value.length !== parts) throw unreadable();
  // As they stand in the result, however they are listed.
  const places = value.map((each) => readPlace(record(each))).sort((a, b) => a.part - b.part);
  let offset = 0;
  for (const [index, place] of places.entries()) {
    const next = index + 1 < parts ? index + 1 : null;
    if (
      place.part !== index ||
      place.offset !== offset ||
      (place.next !== null && place.next !== next)
    ) {
      throw unreadable();
    }
    offset += place.rows;
  }
  if (offset !== rows) throw unreadable();
  return places.map((place) => ({ offset: place.offset, rows: place.rows }));
}

function readManifest(value: unknown): Manifest {
  const manifest = record(value);
  const columns = readColumns(manifest.schema);
  const parts = counted(manifest.total_chunk_count);
  const rows = counted(manifest.total_row_count);
  if (
    manifest.format !== "JSON_ARRAY" ||
    typeof manifest.truncated !== "boolean" ||
    (rows > 0 && parts === 0)
  ) {
    throw unreadable();
  }
  const chunks = readChunks(manifest.chunks, parts, rows);
  return { columns, parts, rows, chunks, truncated: manifest.truncated };
}

/** The place an answer gives a part: of a link's, or of the rows beside it. */
function readPlace(value: Readonly<Record<string, unknown>>): Place {
  const next = value.next_chunk_index;
  return {
    part: counted(value.chunk_index),
    offset: counted(value.row_offset),
    rows: counted(value.row_count),
    next: next === undefined || next === null ? null : counted(next),
  };
}

/**
 * Refuses a part that does not stand where a result has one: where the
 * manifest lists it, and otherwise within its counts, with the part after
 * it named unless it is the last.
 */
function placed({ part, offset, rows, next }: Place, manifest: Manifest): void {
  const listed = manifest.chunks?.[part];
  if (
    part >= Math.max(1, manifest.parts) ||
    offset + rows > manifest.rows ||
    next !== (part + 1 < manifest.parts ? part + 1 : null) ||
    (listed !== undefined && (listed.offset !== offset || listed.rows !== rows))
  ) {
    throw mismatched();
  }
}

/**
 * Refuses a `result` that says anything of its place that is not the first
 * part's: it may leave any of it out where it holds no rows of its own, and
 * what it does say is held to the manifest, of no rows as of many.
 */
function heldFirst(result: Readonly<Record<string, unknown>>, manifest: Manifest): void {
  const { parts, rows, chunks } = manifest;
  const listed = chunks?.[0]?.rows;
  const said = (field: string) => (result[field] == null ? null : counted(result[field]));
  const [part, offset, held] = [said("chunk_index"), said("row_offset"), said("row_count")];
  const next = said("next_chunk_index");
  if (
    (part !== null && part !== 0) ||
    (offset !== null && offset !== 0) ||
    (held !== null && (held > rows || held !== (listed ?? held))) ||
    (next !== null && (next !== 1 || parts < 2))
  ) {
    throw mismatched();
  }
}

/**
 * Refuses what holds a part of a result (`result`, the answer for one part,
 * or a link to one) where it says anything else of the statement than the
 * answer it succeeded with: another id, another end, or other columns,
 * counts, or parts. The reference gives it none of these to say: one that
 * does is held to them.
 */
function heldTo(id: string, manifest: Manifest, part: Readonly<Record<string, unknown>>): void {
  if (part.statement_id !== undefined && part.statement_id !== id) throw mismatched();
  if (part.status != null && readState(part) !== "SUCCEEDED") throw mismatched();
  const said = record(part.manifest);
  const { columns, parts, rows, chunks, truncated } = manifest;
  for (const [field, read, held] of [
    ["format", (value: unknown) => value, "JSON_ARRAY"],
    ["schema", readColumns, columns],
    ["total_chunk_count", count, parts],
    ["total_row_count", count, rows],
    ["chunks", (value: unknown) => readChunks(value, parts, rows), chunks],
    ["truncated", (value: unknown) => value, truncated],
  ] as const) {
    if (said[field] == null) continue;
    if (JSON.stringify(read(said[field])) !== JSON.stringify(held)) throw mismatched();
  }
}

/** The links of a `result`, or of the answer for one part of it, each to a part of its own. */
function readLinks(id: string, manifest: Manifest, value: unknown): Link[] {
  const links = list(record(value).external_links).map((each) => {
    const link = record(each);
    heldTo(id, manifest, link);
    const place = readPlace(link);
    placed(place, manifest);
    const url = text(link.external_link);
    if (url === null) throw unreadable();
    const expires = Date.parse(text(link.expiration) ?? "");
    return { ...place, url, expires: Number.isNaN(expires) ? null : expires };
  });
  if (new Set(links.map(({ part }) => part)).size !== links.length) throw mismatched();
  return links;
}

/**
 * What a link leads to, by whoever and whenever it was signed: a presigned
 * URL names its object by its path, and its query is what lets one read it.
 */
function objectOf(link: string): string {
  if (!URL.canParse(link)) throw unreadable();
  const { origin, pathname } = new URL(link);
  return `${origin}${pathname}`;
}

/** What the service calls a statement. */
function readId(value: unknown): string {
  const id = text(value);
  if (id === null || !/^[\w-]{1,128}$/.test(id)) throw unreadable();
  return id;
}

/** What nobody will answer any longer; whoever waits for it has a time of its own to wait until. */
const never = (): Promise<never> => new Promise(() => undefined);

/** Whether a statement in this state has ended, as the reference has it. */
const terminal = (state: State): boolean => state !== "PENDING" && state !== "RUNNING";

/**
 * The state an answer gives its statement: one the reference has, and
 * nothing is made of another, nor of a success that also says why it failed.
 */
function readState(answer: Readonly<Record<string, unknown>>): State {
  const { state: said, error } = record(answer.status);
  const state = STATES.find((each) => each === said);
  if (state === undefined || (state === "SUCCEEDED" && error != null)) throw unreadable();
  return state;
}

/** Reads what an answer says of statement `id`, which must be the one it is about. */
function readSaid(value: unknown, id: string): Said {
  const answer = record(value);
  if (answer.statement_id !== id) throw mismatched();
  const state = readState(answer);
  const status = record(answer.status);
  const failure = record(status.error);
  return {
    state,
    error: {
      code: text(failure.error_code) ?? "",
      message: text(failure.message) ?? "",
    },
    sqlState: text(status.sql_state),
    // Present where the statement succeeded, and nowhere else.
    manifest: state === "SUCCEEDED" ? readManifest(answer.manifest) : null,
  };
}

/** A failed statement's error, from what an answer says of it. */
const failureOf = ({ state, error, sqlState }: Said): FailedStatement =>
  new FailedStatement({ state, ...error, sqlState });

export class ServiceStatement {
  readonly #workspace: Workspace;
  readonly #request: StatementRequest;
  readonly #room: RunRoom | undefined;
  /** Settles once the request that starts it was answered, or failed. */
  #starting: Promise<unknown> = Promise.resolve();
  /** Whether it may be running: sent, and not refused. */
  #sent = false;
  /** When it was first sent (epoch milliseconds). */
  #sentAt = 0;
  /** Whether the service said it ended. */
  #ended = false;
  #id: string | null = null;
  /** Whether it is to be stopped, after which it is not sent. */
  #stopping = false;
  /** Ends the requests that start and stop it, once nobody waits for its end any longer. */
  readonly #control = new AbortController();
  /**
   * The comment its text begins with: its label, and what makes it the only
   * statement that begins so, since a run may be started more than once.
   */
  readonly #lead: string;

  /** `room`: the run's, where the rows are read for one. */
  constructor(workspace: Workspace, request: StatementRequest, room?: RunRoom) {
    this.#workspace = workspace;
    this.#request = request;
    this.#room = room;
    this.#lead = `/* ${request.label} ${randomBytes(8).toString("hex")} */`;
  }

  /** What the service calls it; null until it was started. */
  get id(): string | null {
    return this.#id;
  }

  /** Whether nothing of it runs at the service: it ended, or was never started. */
  get ended(): boolean {
    return this.#ended || !this.#sent;
  }

  /**
   * Starts it. The request goes on once it was sent, whatever `signal`
   * does: only its answer names the statement, which `stop` then stops.
   */
  start(signal: AbortSignal): Promise<void> {
    const starting = this.#start(signal);
    this.#starting = starting.catch(() => undefined);
    return starting;
  }

  async #start(signal: AbortSignal): Promise<void> {
    const { text: statement, warehouse, params, kinds, disposition, rows, bytes } = this.#request;
    const most = Math.min(
      disposition === "INLINE" ? INLINE_BYTES : Number.POSITIVE_INFINITY,
      bytes === undefined ? Number.POSITIVE_INFINITY : ceilingOf(bytes),
    );
    const body = {
      // On a line of its own, so that the lines an error names are the query's, one further down.
      statement: `${this.#lead}\n${statement}`,
      warehouse_id: warehouse,
      disposition,
      format: "JSON_ARRAY",
      wait_timeout: "0s",
      ...(rows === undefined ? {} : { row_limit: Math.max(1, rows) }),
      // Without one the service's own holds, 100 GiB in cloud storage.
      ...(Number.isSafeInteger(most) ? { byte_limit: most } : {}),
      ...(params.length === 0 ? {} : { parameters: parameters(params, kinds) }),
    };
    let taken = false;
    const request: ApiRequest = {
      method: "POST",
      path: STATEMENTS,
      body,
      taken: (maybe) => {
        taken = maybe;
      },
    };
    for (let attempt = 0; ; attempt++) {
      // What fails before the statement is sent leaves nothing running.
      await this.#workspace.ready();
      if (signal.aborted || this.#stopping) {
        throw new NoviError("query-cancelled", "The query was cancelled.");
      }
      this.#sent = true;
      this.#sentAt ||= Date.now();
      try {
        // Without waiting, the answer is its id and that it waits its turn: small, and without rows.
        const answer = record(await this.#workspace.whole(request, this.#control.signal));
        this.#id = readId(answer.statement_id);
        this.#ended = terminal(readState(answer));
        return;
      } catch (error) {
        // Declined, or never sent: nothing runs. Without an answer that names it, it may, and is
        // not sent again.
        this.#sent = this.#id !== null || taken;
        const refusal = error instanceof RefusedRequest ? error : null;
        if (this.#sent || refusal?.status !== 429 || attempt === START_TRIES) throw error;
        await pause(refusal.waitMs ?? 1000 * 2 ** attempt, signal);
      }
    }
  }

  /**
   * Waits for it to end and gives its result; rejects with what the
   * service says where it failed. `seen` is told each state it is found in.
   */
  async result(signal: AbortSignal, seen?: (state: State) => void): Promise<Result> {
    for (let poll = 0; ; poll++) {
      // One that had ended as it was started is asked for at once.
      if (!this.#ended) await pause(pollWait(poll), signal);
      const rows = new JsonRows(
        await this.#workspace.patiently({ method: "GET", path: this.#path() }, signal),
        { rows: ["result", "data_array"], documentBytes: AROUND_BYTES },
        this.#room,
      );
      try {
        const head = record(await rows.head());
        if (rows.found) return this.#begun(rows, head, signal);
        const said = readSaid(head, this.#named());
        seen?.(said.state);
        if (!terminal(said.state)) continue;
        if (said.manifest === null) {
          this.#ended = true;
          throw failureOf(said);
        }
        heldTo(this.#named(), said.manifest, record(head.result));
        heldFirst(record(head.result), said.manifest);
        const links = readLinks(this.#named(), said.manifest, head.result);
        this.#ended = true;
        return this.#resultOf(said.manifest, signal, { links });
      } catch (error) {
        rows.destroy();
        throw error;
      }
    }
  }

  /**
   * The result whose first rows stand in the answer that says the statement
   * succeeded, maybe before it says so. What it has said by then (`head`)
   * must be right already, its columns among it; all of it is held to that
   * once the rows are read, so rows of another statement, or of one that
   * failed after them, never pass for this one's. Nor has the statement
   * ended before then: an answer says so once it is whole.
   */
  #begun(rows: JsonRows, head: Readonly<Record<string, unknown>>, signal: AbortSignal): Result {
    const id = this.#named();
    if (head.statement_id !== undefined && head.statement_id !== id) throw mismatched();
    if (head.status !== undefined) {
      const said = readSaid({ statement_id: id, ...head }, id);
      if (said.manifest === null) throw terminal(said.state) ? failureOf(said) : unreadable();
    }
    const manifest = readManifest(head.manifest);
    const close = (whole: unknown): Place => {
      const said = readSaid(whole, id);
      if (said.manifest === null) {
        this.#ended = terminal(said.state);
        throw this.#ended ? failureOf(said) : unreadable();
      }
      const first = record(record(whole).result);
      heldTo(id, manifest, first);
      heldFirst(first, manifest);
      // Of no rows it need not give its place, or all of it: there is one it can have.
      const zero = { chunk_index: 0, row_offset: 0, row_count: 0 };
      const next = { next_chunk_index: first.next_chunk_index };
      const place = readPlace(manifest.rows === 0 ? { ...zero, ...next } : first);
      this.#ended = true;
      return place;
    };
    return this.#resultOf(manifest, signal, { rows, close });
  }

  #resultOf(manifest: Manifest, signal: AbortSignal, first: FirstPart): Result {
    const linked = this.#request.disposition === "EXTERNAL_LINKS";
    const from = {
      workspace: this.#workspace,
      id: this.#named(),
      path: this.#path(),
      linked,
      signal,
      room: this.#room,
    };
    return new Result(from, manifest, first);
  }

  /**
   * Stops it, and settles once the service said it ended, or at `until`
   * (epoch milliseconds) where it did not, with every request for it
   * closed. One whose start is still on its way is stopped once it is
   * answered; it is not sent any more where it was not yet.
   */
  async stop(until: number): Promise<StopOutcome> {
    this.#stopping = true;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<StopOutcome>((resolve) => {
      timer = setTimeout(
        () => {
          resolve(unconfirmed(this.#id === null ? LOST : NOT_STOPPED));
          this.#control.abort();
        },
        Math.max(0, until - Date.now()),
      );
      timer.unref();
    });
    // What it was asking as its time ran out fails then, and says nothing.
    const halted = this.#halt().catch(() => late);
    try {
      return await Promise.race([halted, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Asks for its end until the service says it has, in a state the
   * reference has, of this statement. Any other answer says nothing: a
   * request to cancel is only received, a statement that is not there (404)
   * may be one the service has not recorded yet, and a state nobody
   * documented may be one it still runs in. Never settles where it cannot
   * be asked any longer.
   */
  async #halt(): Promise<StopOutcome> {
    if (this.ended) return CONFIRMED;
    await this.#starting;
    if (this.ended) return CONFIRMED;
    const { signal } = this.#control;
    this.#id ??= await this.#found(signal);
    let asked = false;
    for (let attempt = 0; !this.#workspace.closed; attempt++) {
      try {
        if (!asked) {
          const path = `${this.#path()}/cancel`;
          await this.#workspace.tell({ method: "POST", path, body: {}, lane: "control" }, signal);
          asked = true;
        }
        const response = await this.#workspace.patiently(
          { method: "GET", path: this.#path(), lane: "control", bounded: true },
          signal,
        );
        // Nobody asks for the rows of a statement that is being stopped, which are read past.
        const said = record(await readDocument(response, AROUND_BYTES));
        this.#ended = said.statement_id === this.#id && terminal(readState(said));
        if (this.#ended) return CONFIRMED;
      } catch {
        // No answer about this statement: it is asked for again.
      }
      await pause(Math.min(LONGEST_STOP_POLL_MS, FIRST_POLL_MS * 2 ** attempt), signal);
    }
    return never();
  }

  /**
   * The id of a statement that was sent and whose answer did not name it,
   * by its label in the history of queries, which may list it a moment
   * later. Never settles where the history does not have it, or where Novi
   * may not read it: that takes a scope of its own.
   */
  async #found(signal: AbortSignal): Promise<string> {
    for (let attempt = 0; !this.#workspace.closed; attempt++) {
      try {
        const id = await this.#listed(signal);
        if (id !== null) return id;
      } catch (error) {
        if (error instanceof RefusedRequest && error.status < 500 && error.status !== 429) break;
      }
      await pause(pollWait(attempt), signal);
    }
    return never();
  }

  /** Its id where the newest queries of its warehouse have it; null where they do not. */
  async #listed(signal: AbortSignal): Promise<string | null> {
    const from = this.#sentAt - CLOCK_MARGIN_MS;
    const query = new URLSearchParams({
      "filter_by.warehouse_ids": this.#request.warehouse,
      "filter_by.query_start_time_range.start_time_ms": String(from),
      max_results: String(HISTORY_PAGE),
    });
    for (let page = 0; page < HISTORY_PAGES; page++) {
      const answer = record(
        await this.#workspace.json(
          {
            method: "GET",
            path: `${HISTORY}?${query}`,
            lane: "control",
            scope: "query-history:read",
          },
          signal,
        ),
      );
      for (const each of list(answer.res)) {
        const { query_id: id, query_text: sent } = record(each);
        // At its very beginning: a query that only speaks of it is somebody else's.
        if (text(sent)?.trimStart().startsWith(this.#lead)) return readId(id);
      }
      const next = text(answer.next_page_token);
      if (answer.has_next_page !== true || next === null || next === "") return null;
      query.set("page_token", next);
    }
    return null;
  }

  #named(): string {
    if (this.#id === null) throw new Error("A statement has no name before it was started.");
    return this.#id;
  }

  #path(): string {
    return `${STATEMENTS}/${this.#named()}`;
  }
}

/** What a value whose kind was not said is, by itself. */
function kindOf(value: SqlParam): ParamKind {
  if (typeof value === "boolean") return "boolean";
  if (typeof value !== "number") return "text";
  return Number.isSafeInteger(value) ? "integer" : "number";
}

/** The bound values as the API takes them: each by its name, as text of the type it is declared as. */
function parameters(params: readonly SqlParam[], kinds: readonly ParamKind[]) {
  return params.map((value, index) => {
    const type = paramType(kinds[index] ?? kindOf(value));
    if (type === null) {
      throw new NoviError("unsupported", "Databricks takes no lists of values as one parameter.");
    }
    // One left out is missing, of its type.
    return {
      name: `p${index + 1}`,
      type,
      ...(value === null ? {} : { value: String(value) }),
    };
  });
}

/** Where a result is read from, and for whom. */
interface ResultPlace {
  workspace: Workspace;
  /** The statement's id, and its path in the API. */
  id: string;
  path: string;
  /** Whether its parts are in cloud storage. */
  linked: boolean;
  signal: AbortSignal;
  room: RunRoom | undefined;
}

/** A part being read. */
interface Reading {
  rows: JsonRows;
  /**
   * Where it stands in the result, read from the whole answer that holds
   * its rows; it rejects where that answer is not the statement's.
   */
  close: (whole: unknown) => Place;
}

/** What the answer that says a statement succeeded holds of its result: its first rows, or links. */
type FirstPart = Reading | { links: readonly Link[] };

/**
 * The rows of a statement that succeeded, part after part, each read as it
 * arrives. The parts are asked for in order, the next once the last was
 * read, so nothing of the result waits in memory. Each must be the part
 * asked for, begin where the one before ended, hold the rows it says, be
 * read from a place none before it was, and together be all the statement
 * gave: anything else fails the read, never passes for a result. The path
 * the service gives to the next part is not followed: the part is asked for
 * by its number.
 */
export class Result {
  readonly manifest: Manifest;
  readonly #from: ResultPlace;
  /** Links given and not used yet, by their part. */
  readonly #links = new Map<number, Link>();
  /** What storage was asked for, and for which part. */
  readonly #objects = new Map<string, number>();
  /** The part being read; null between two. */
  #reading: Reading | null;
  /** Which part is read, or read next, and the rows before it. */
  #part = 0;
  #offset = 0;
  /** Whether part `#part` is still to be read. */
  #more: boolean;
  #count = 0;

  constructor(from: ResultPlace, manifest: Manifest, first: FirstPart) {
    this.manifest = manifest;
    this.#from = from;
    this.#reading = "rows" in first ? first : null;
    if ("links" in first) this.#keep(first.links);
    this.#more = this.#reading !== null || manifest.rows > 0;
  }

  /** How many rows were read. */
  get count(): number {
    return this.#count;
  }

  /** Bytes of the row being read that are held. */
  get held(): number {
    return this.#reading?.rows.held ?? 0;
  }

  /** Bytes of the row the room could not take. */
  get dropped(): number {
    return this.#reading?.rows.dropped ?? 0;
  }

  /** The next row's text, as `JsonRows.next`; null once every part was read to its end. */
  async row(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    while (this.#more) {
      this.#reading ??= await this.#open();
      try {
        const row = await this.#reading.rows.next(limit);
        if (row !== null) {
          if (typeof row === "string") this.#count += 1;
          return row;
        }
        this.#next(this.#reading.close(await this.#reading.rows.rest()));
      } catch (error) {
        // Rows were handed over already, so what is missing cannot be asked for again.
        throw brokeOff(error) ? endedEarly() : error;
      }
    }
    return null;
  }

  /** Moves on to the part after the one just read, which must be the one asked for, whole. */
  #next(place: Place): void {
    this.#check(place);
    if (this.#count !== place.offset + place.rows) throw endedEarly();
    this.#links.delete(this.#part);
    this.#reading = null;
    this.#offset = this.#count;
    this.#part += 1;
    this.#more = place.next !== null;
    // Every row the service counted must have arrived.
    if (!this.#more && this.#count !== this.manifest.rows) throw endedEarly();
  }

  /** Refuses a part that is not `#part`, or does not stand where that one must. */
  #check(place: Place): void {
    if (place.part !== this.#part || place.offset !== this.#offset) throw mismatched();
    placed(place, this.manifest);
  }

  /** Closes what is being read. */
  destroy(): void {
    this.#more = false;
    this.#reading?.rows.destroy();
  }

  #keep(links: readonly Link[]): void {
    for (const link of links) this.#links.set(link.part, link);
  }

  /** Opens part `#part`, from the workspace or by its link. */
  async #open(): Promise<Reading> {
    const { workspace, id, path, linked, signal } = this.#from;
    if (!linked) {
      const rows = await this.#begin(
        await workspace.patiently(
          { method: "GET", path: `${path}/result/chunks/${this.#part}` },
          signal,
        ),
        ["data_array"],
      );
      const close = (whole: unknown) => {
        const answer = record(whole);
        heldTo(id, this.manifest, answer);
        return readPlace(answer);
      };
      return { rows, close };
    }
    for (let again = false; ; again = true) {
      const link = await this.#link(again);
      // Before anything of it is fetched: a link to another part leads to other rows.
      this.#check(link);
      const object = objectOf(link.url);
      if ((this.#objects.get(object) ?? this.#part) !== this.#part) throw mismatched();
      this.#objects.set(object, this.#part);
      let body: Readable;
      try {
        body = await workspace.storage(link.url, signal);
      } catch (error) {
        // An expired link is refused in each cloud's own way, and storage too busy answers later:
        // a new link is asked for, once.
        if (again || !(error instanceof StorageRefused)) throw error;
        if (error.status >= 500) await pause(BUSY_STORAGE_MS, signal);
        continue;
      }
      // What storage holds is the rows alone; where they stand, the link said.
      return { rows: await this.#begin(body, []), close: () => link };
    }
  }

  /** The rows of a part whose answer has begun, read up to the first; `at`: where they are in it. */
  async #begin(body: Readable, at: readonly string[]): Promise<JsonRows> {
    const rows = new JsonRows(body, { rows: at, documentBytes: AROUND_BYTES }, this.#from.room);
    try {
      await rows.head();
    } catch (error) {
      throw brokeOff(error) ? endedEarly() : error;
    }
    if (!rows.found) throw unreadable();
    return rows;
  }

  /** A link to part `#part` that has not expired: one given already, unless `anew`, or one asked for. */
  async #link(anew: boolean): Promise<Link> {
    const given = this.#links.get(this.#part);
    const good = given?.expires == null || Date.now() < given.expires - LINK_MARGIN_MS;
    if (given !== undefined && good && !anew) return given;
    const { workspace, id, path, signal } = this.#from;
    const answer = record(
      await workspace.json({ method: "GET", path: `${path}/result/chunks/${this.#part}` }, signal),
    );
    heldTo(id, this.manifest, answer);
    this.#keep(readLinks(id, this.manifest, answer));
    const link = this.#links.get(this.#part);
    if (link === undefined || (anew && link === given)) throw endedEarly();
    return link;
  }
}
