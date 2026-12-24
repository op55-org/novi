import type http from "node:http";
import type { Readable } from "node:stream";
import { NoviError, type ParamKind } from "@novi/core";
import { JsonRows } from "../../json-rows.ts";
import type { RunRoom } from "../../room.ts";
import type { NO_ROOM, TOO_LONG } from "../../row-pieces.ts";
import { CONFIRMED, unconfirmed, waitedOut } from "../../run-control.ts";
import type { SqlParam, StopOutcome } from "../../types.ts";
import { endedEarly, FailedStatement, RefusedRequest, unreadable } from "./errors.ts";
import { databricksType, paramType } from "./types.ts";
import { broken, brokeOff, pause, record, StorageRefused, type Workspace } from "./workspace.ts";

/**
 * One statement through the SQL Statement Execution API ("Statement
 * Execution API", `/api/2.0/sql/statements`): started without waiting for
 * it, asked for its state until it ends, stopped, and its result read part
 * by part, from the workspace (`INLINE`) or from the cloud storage it gives
 * links to (`EXTERNAL_LINKS`).
 *
 * A statement is started with `wait_timeout` `0s`, so its id is known at
 * once and it can be stopped from then on, and no connection is held while
 * it runs.
 */

const STATEMENTS = "/api/2.0/sql/statements";

/** How a result is handed over. */
export type Disposition = "INLINE" | "EXTERNAL_LINKS";

/**
 * The most a result may hold that the workspace hands over itself, as the
 * service counts it: past 25 MiB it fails the statement, so the result is
 * cut a little before.
 */
const INLINE_BYTES = 24 * 1024 * 1024;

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

const LOST =
  "Databricks did not answer the request that started this query, so Novi does not know its ID and could not stop it. The warehouse's own time limit for a statement ends it.";
const NOT_STOPPED =
  "Databricks did not confirm that this query stopped before its time limit. The query may still run at the warehouse: its query history says.";

/** How often a statement the service was too busy to start is sent again. */
const START_TRIES = 5;

/** What a statement is started with. */
export interface StatementRequest {
  text: string;
  warehouse: string;
  params: readonly SqlParam[];
  kinds: readonly ParamKind[];
  disposition: Disposition;
  /** The most rows of the result; every one when absent. */
  rows?: number | undefined;
}

/** What the service says of a result (`manifest`). */
export interface Manifest {
  columns: { name: string; type: string }[];
  /** How many parts and rows it has; null where it does not say. */
  parts: number | null;
  rows: number | null;
  /** Whether a limit cut it. */
  truncated: boolean;
}

/** Where a part of a result is in cloud storage. */
interface Link {
  part: number;
  url: string;
  /** When it stops working, in epoch milliseconds; null where it does not say. */
  expires: number | null;
  /** The part after it; null for the last. */
  next: number | null;
}

/** An answer about a statement: its state, and its result as far as the answer holds it. */
interface Answer {
  id: string | null;
  state: string;
  error: { code: string; message: string };
  sqlState: string | null;
  manifest: Manifest | null;
  links: Link[];
  /** The first part's rows, where the answer holds them, read as they arrive. */
  rows: JsonRows | null;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
/** A count, which the service may write as a number or, as 64 bits are often written in JSON, as text. */
function count(value: unknown): number | null {
  const number = typeof value === "string" && value !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : null;
}
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function readManifest(value: unknown): Manifest | null {
  if (value === undefined || value === null) return null;
  const manifest = record(value);
  const columns = list(record(manifest.schema).columns).map((each) => {
    const column = record(each);
    const type = text(column.type_text) || text(column.type_name);
    const name = text(column.name);
    if (name === null || type === null || type === "") throw unreadable();
    return { name, type: databricksType(type), position: count(column.position) };
  });
  // As the rows hold them, however they are listed.
  if (columns.every((column) => column.position !== null)) {
    columns.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  }
  return {
    columns: columns.map(({ name, type }) => ({ name, type })),
    parts: count(manifest.total_chunk_count),
    rows: count(manifest.total_row_count),
    truncated: manifest.truncated === true,
  };
}

/** The links of a `result`, or of the answer for one part of it. */
function readLinks(value: unknown): Link[] {
  return list(record(value).external_links).map((each) => {
    const link = record(each);
    const url = text(link.external_link);
    // A field left out of the API's answers has its type's zero: the first part.
    const part = count(link.chunk_index ?? 0);
    if (url === null || part === null) throw unreadable();
    const expires = Date.parse(text(link.expiration) ?? "");
    return {
      part,
      url,
      expires: Number.isNaN(expires) ? null : expires,
      next: count(link.next_chunk_index),
    };
  });
}

/** Reads an answer up to its rows, where it holds any. */
async function readAnswer(response: http.IncomingMessage, room?: RunRoom): Promise<Answer> {
  const rows = new JsonRows(response, "data_array", room);
  const answer = record(await rows.before());
  const status = record(answer.status);
  const failure = record(status.error);
  // Only a statement that succeeded has rows, so where they come first they say so.
  const state = text(status.state) ?? (rows.found ? "SUCCEEDED" : null);
  if (state === null) throw unreadable();
  return {
    id: text(answer.statement_id),
    state,
    error: {
      code: text(failure.error_code) ?? "",
      message: text(failure.message) ?? "",
    },
    sqlState: text(status.sql_state),
    manifest: readManifest(answer.manifest),
    links: readLinks(answer.result),
    rows: rows.found ? rows : null,
  };
}

const running = (state: string): boolean => state === "PENDING" || state === "RUNNING";

export class ServiceStatement {
  readonly #workspace: Workspace;
  readonly #request: StatementRequest;
  readonly #room: RunRoom | undefined;
  /** Settles once the request that starts it was answered, or failed. */
  #starting: Promise<unknown> = Promise.resolve();
  /** Whether it may be running: sent, and not refused. */
  #sent = false;
  /** Whether the service said it ended. */
  #ended = false;
  #id: string | null = null;
  /** The answer that ended it, where it is the one that started it. */
  #first: Answer | null = null;

  /** `room`: the run's, where the rows are read for one. */
  constructor(workspace: Workspace, request: StatementRequest, room?: RunRoom) {
    this.#workspace = workspace;
    this.#request = request;
    this.#room = room;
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
    const { text: statement, warehouse, params, kinds, disposition, rows } = this.#request;
    const body = {
      statement,
      warehouse_id: warehouse,
      disposition,
      format: "JSON_ARRAY",
      wait_timeout: "0s",
      ...(rows === undefined ? {} : { row_limit: Math.max(1, rows) }),
      ...(disposition === "INLINE" ? { byte_limit: INLINE_BYTES } : {}),
      ...(params.length === 0 ? {} : { parameters: parameters(params, kinds) }),
    };
    for (let attempt = 0; ; attempt++) {
      // What fails before the statement is sent leaves nothing running.
      await this.#workspace.ready();
      if (signal.aborted) throw new NoviError("query-cancelled", "The query was cancelled.");
      this.#sent = true;
      try {
        const answer = await readAnswer(
          await this.#workspace.open({ method: "POST", path: STATEMENTS, body }),
          this.#room,
        );
        if (answer.id === null || !/^[\w-]{1,128}$/.test(answer.id)) throw unreadable();
        this.#id = answer.id;
        if (!running(answer.state)) {
          this.#ended = true;
          this.#first = answer;
        }
        return;
      } catch (error) {
        const refusal = error instanceof RefusedRequest ? error : null;
        // Refused, or never reached: nothing runs. A connection that broke after the statement was
        // sent, or a server in between that failed, does not say.
        this.#sent =
          refusal === null ? broken(error) : refusal.status >= 500 && refusal.status !== 503;
        if (refusal?.status !== 429 || attempt === START_TRIES) throw error;
        await pause(refusal.waitMs ?? 1000 * 2 ** attempt, signal);
      }
    }
  }

  /**
   * Waits for it to end and gives its result; rejects with what the
   * service says where it failed. `seen` is told each state it is found in.
   */
  async result(signal: AbortSignal, seen?: (state: string) => void): Promise<Result> {
    let answer = this.#first;
    this.#first = null;
    for (let poll = 0; answer === null; poll++) {
      await pause(pollWait(poll), signal);
      const found = await readAnswer(
        await this.#workspace.patiently({ method: "GET", path: this.#path() }, signal),
        this.#room,
      );
      seen?.(found.state);
      if (!running(found.state)) answer = found;
    }
    this.#ended = true;
    if (answer.state !== "SUCCEEDED") {
      throw new FailedStatement({
        state: answer.state,
        ...answer.error,
        sqlState: answer.sqlState,
      });
    }
    // Its columns must be known before its first row.
    if (answer.manifest === null) throw unreadable();
    const linked = this.#request.disposition === "EXTERNAL_LINKS";
    return new Result(
      { workspace: this.#workspace, path: this.#path(), linked, signal, room: this.#room },
      answer.manifest,
      answer,
    );
  }

  /**
   * Stops it, and settles once the service said it ended, or at `until`
   * (epoch milliseconds) where it did not. One whose start is still on its
   * way is stopped once it is answered.
   */
  async stop(until: number): Promise<StopOutcome> {
    const settled = new AbortController();
    const late = pause(Math.max(0, until - Date.now()), settled.signal).then(() =>
      unconfirmed(this.#id === null ? LOST : NOT_STOPPED),
    );
    // Its wait is given up once the statement has stopped.
    late.catch(() => undefined);
    try {
      return await Promise.race([this.#halt(until), late]);
    } finally {
      settled.abort();
    }
  }

  async #halt(until: number): Promise<StopOutcome> {
    await this.#starting;
    this.#first?.rows?.destroy();
    this.#first = null;
    if (this.ended) return CONFIRMED;
    if (this.#id === null) return waitedOut(until, unconfirmed(LOST));
    let asked = false;
    for (let attempt = 0; ; attempt++) {
      try {
        if (!asked) {
          const answer = await this.#workspace.patiently(
            { method: "POST", path: `${this.#path()}/cancel`, body: {}, lane: "control" },
            undefined,
            true,
          );
          answer.resume();
          asked = true;
        }
        // An answer to the request says it was received; the statement's state says it stopped.
        const response = await this.#workspace.patiently({
          method: "GET",
          path: this.#path(),
          lane: "control",
        });
        const { state, rows } = await readAnswer(response);
        if (rows !== null) response.destroy();
        this.#ended = !running(state);
      } catch (error) {
        // Nothing more can be asked: the connection was closed.
        if (error instanceof NoviError) return waitedOut(until, unconfirmed(NOT_STOPPED));
        // The service no longer has it.
        if (error instanceof RefusedRequest && error.status === 404) this.#ended = true;
      }
      if (this.#ended) return CONFIRMED;
      if (Date.now() >= until) return unconfirmed(NOT_STOPPED);
      const wait = Math.min(LONGEST_STOP_POLL_MS, FIRST_POLL_MS * 2 ** attempt);
      await pause(wait);
    }
  }

  #path(): string {
    if (this.#id === null) throw new Error("A statement has no path before it was started.");
    return `${STATEMENTS}/${this.#id}`;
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
  /** The statement's path in the API. */
  path: string;
  /** Whether its parts are in cloud storage. */
  linked: boolean;
  signal: AbortSignal;
  room: RunRoom | undefined;
}

/**
 * The rows of a statement that succeeded, part after part, each read as it
 * arrives. The parts are asked for in order, the next once the last was
 * read, so nothing of the result waits in memory.
 */
export class Result {
  readonly manifest: Manifest;
  readonly #from: ResultPlace;
  /** Links given and not used yet, by their part. */
  readonly #links = new Map<number, Link>();
  /** The part being read, and which it is; null between two. */
  #rows: JsonRows | null;
  #part = 0;
  /** Whether part `#part` is there to be read. */
  #more: boolean;
  #count = 0;

  constructor(from: ResultPlace, manifest: Manifest, first: Pick<Answer, "links" | "rows">) {
    this.manifest = manifest;
    this.#from = from;
    this.#rows = first.rows;
    this.#keep(first.links);
    const parts = Math.max(first.links.length, manifest.parts ?? 0);
    this.#more = first.rows !== null || (parts > 0 && manifest.rows !== 0);
  }

  /** How many rows were read. */
  get count(): number {
    return this.#count;
  }

  /** Bytes of the row being read that are held. */
  get held(): number {
    return this.#rows?.held ?? 0;
  }

  /** Bytes of the row the room could not take. */
  get dropped(): number {
    return this.#rows?.dropped ?? 0;
  }

  /** The next row's text, as `JsonRows.row`; null once every part was read to its end. */
  async row(limit: number): Promise<string | null | typeof TOO_LONG | typeof NO_ROOM> {
    while (this.#more) {
      this.#rows ??= await this.#open();
      try {
        const row = await this.#rows.row(limit);
        if (row !== null) {
          if (typeof row === "string") this.#count += 1;
          return row;
        }
        await this.#next(this.#rows);
      } catch (error) {
        // Rows were handed over already, so what is missing cannot be asked for again.
        throw brokeOff(error) ? endedEarly() : error;
      }
    }
    // Every row the service counted must have arrived.
    if (this.manifest.rows !== null && this.#count !== this.manifest.rows) throw endedEarly();
    return null;
  }

  /** Moves on to the part after the one `rows` read, which must have arrived whole. */
  async #next(rows: JsonRows): Promise<void> {
    const around = record(await rows.after());
    const said = this.#from.linked
      ? (this.#links.get(this.#part)?.next ?? null)
      : count(record(around.result ?? around).next_chunk_index);
    this.#links.delete(this.#part);
    this.#rows = null;
    const { parts } = this.manifest;
    this.#more = parts === null ? said !== null : this.#part + 1 < parts;
    this.#part = parts === null && said !== null ? said : this.#part + 1;
  }

  /** Closes what is being read. */
  destroy(): void {
    this.#more = false;
    this.#rows?.destroy();
  }

  #keep(links: readonly Link[]): void {
    for (const link of links) this.#links.set(link.part, link);
  }

  /** Opens part `#part`, from the workspace or by its link. */
  async #open(): Promise<JsonRows> {
    const { workspace, path, linked, signal } = this.#from;
    if (!linked) {
      const rows = await this.#begin(
        await workspace.patiently(
          { method: "GET", path: `${path}/result/chunks/${this.#part}` },
          signal,
        ),
      );
      if (!rows.found) throw endedEarly();
      return rows;
    }
    for (let again = false; ; again = true) {
      const link = await this.#link(again);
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
      const rows = await this.#begin(body);
      if (!rows.found) throw unreadable();
      return rows;
    }
  }

  /** The rows of a part whose answer has begun, read up to the first. */
  async #begin(body: Readable): Promise<JsonRows> {
    const rows = new JsonRows(body, "data_array", this.#from.room);
    try {
      await rows.before();
    } catch (error) {
      throw brokeOff(error) ? endedEarly() : error;
    }
    return rows;
  }

  /** A link to part `#part` that has not expired: one given already, unless `anew`, or one asked for. */
  async #link(anew: boolean): Promise<Link> {
    const given = this.#links.get(this.#part);
    const good = given?.expires == null || Date.now() < given.expires - LINK_MARGIN_MS;
    if (given !== undefined && good && !anew) return given;
    const { workspace, path, signal } = this.#from;
    const answer = await workspace.json(
      { method: "GET", path: `${path}/result/chunks/${this.#part}` },
      signal,
    );
    this.#keep(readLinks(answer));
    const link = this.#links.get(this.#part);
    if (link === undefined || (anew && link === given)) throw endedEarly();
    return link;
  }
}
