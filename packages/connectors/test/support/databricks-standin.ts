import type http from "node:http";
import https from "node:https";
import { type TestCertificate, testCertificate } from "./certificates.ts";

/**
 * Databricks' SQL Statement Execution API, its history of queries, and its
 * sign-in, stood in for over HTTPS on this machine, with the cloud storage
 * it gives links to on a port of its own: written from the API's reference
 * (docs.databricks.com, "Statement Execution API", "Query History"), and as
 * strict as it. A
 * request the reference does not allow is refused, and kept in `broken`,
 * which a test holds to be empty. What a statement answers is the test's to
 * say (`answer`); when it answers late, fails, or breaks off, too
 * (`interfere`).
 */

/** The workspace's name, which leads to this machine in the tests' lookups. */
export const WORKSPACE = "dbc-test.cloud.databricks.test";
/** The one warehouse there is. */
export const WAREHOUSE = "abcdef0123456789";
/** The access token it takes. */
export const TOKEN = "dapi-3f9c1e-the-access-token";
/** The service principal it takes. */
export const CLIENT_ID = "5b1c-client";
export const CLIENT_SECRET = "dose-77aa-the-client-secret";

/** A statement as it was sent. */
export interface SentStatement {
  id: string;
  text: string;
  parameters: { name: string; type?: string; value?: string | null }[];
  disposition: "INLINE" | "EXTERNAL_LINKS";
  rowLimit: number | undefined;
  byteLimit: number | undefined;
}

/** What a statement does. */
export interface Outcome {
  /** Its columns: each a name and a type (`type_text`). */
  columns?: readonly (readonly [name: string, type: string])[];
  rows?: readonly (readonly (string | null)[])[];
  /** How it fails instead. */
  fails?: { state?: "FAILED" | "CLOSED"; code: string; message: string; sqlState?: string };
  /** The states it is found in before it ends, one for each time it is asked for; `forever` repeats the last. */
  before?: readonly ("PENDING" | "RUNNING")[];
  forever?: boolean;
  /** Rows in each part of its result; all in one unless said. */
  partRows?: number;
  /** What the manifest says apart from what it holds: a count that is not the rows', say. */
  manifest?: Readonly<Record<string, unknown>>;
}

/** A request as a test may interfere with it. */
export interface Seen {
  server: "workspace" | "storage";
  method: string;
  path: string;
  /** How many requests came to this path with this method before it. */
  earlier: number;
}

/** What a test does to a request instead of what the service would. */
export interface Interference {
  /** Answers this without doing anything, with `headers` and `body`; a string body is sent as it is. */
  status?: number;
  /** Does what was asked all the same, as where a server in between answers for the service. */
  done?: boolean;
  headers?: Record<string, string>;
  body?: string | object;
  /** Closes the connection without an answer; `after` the statement was taken in. */
  hangUp?: "before" | "after";
  /** Answers as it would, this much later, in milliseconds. */
  late?: number;
  /** Sends this many bytes of the answer, then closes the connection. */
  cutAt?: number;
  /** Sends this instead of the body it would. */
  instead?: string;
  /** Begins the answer's body, and never ends it. */
  hold?: "body";
}

interface Held {
  sent: SentStatement;
  /** When it was taken in, in epoch milliseconds. */
  at: number;
  outcome: Outcome;
  asked: number;
  cancelled: boolean;
  rows: readonly (readonly (string | null)[])[];
  truncated: boolean;
}

interface Refusal {
  status: number;
  code: string;
  message: string;
}

/** Whether text of this form names a day there is, and a time of it. */
const inCalendar =
  (form: RegExp) =>
  (text: string): boolean => {
    const [, year = "", month = "", day = "", hour = "0", minute = "0", second = "0"] =
      form.exec(text) ?? [];
    if (day === "") return false;
    const date = new Date(0);
    date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
    return (
      date.getUTCMonth() === Number(month) - 1 &&
      date.getUTCDate() === Number(day) &&
      Number(hour) < 24 &&
      Number(minute) < 60 &&
      Number(second) < 60
    );
  };

/** Whether text is a value of a type a parameter may have: written as one, and one there is. */
const TYPES: Readonly<Record<string, (text: string) => boolean>> = {
  STRING: () => true,
  BIGINT: (text) =>
    /^[+-]?\d{1,40}$/.test(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text),
  DOUBLE: (text) =>
    /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) && Number.isFinite(Number(text)),
  BOOLEAN: (text) => /^(?:true|false)$/.test(text),
  DATE: inCalendar(/^(\d{4})-(\d{2})-(\d{2})$/),
  TIMESTAMP: inCalendar(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/),
  TIMESTAMP_NTZ: inCalendar(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/),
};

/** The most a statement's text may be ("`statement`"). */
const MOST_TEXT = 16 * 1024 * 1024;

/**
 * What may hold a `:` that begins no parameter (comments, strings, names,
 * a cast, and a path into a value), and the parameters a text names.
 */
const LEXEMES =
  /\/\*[\s\S]*?\*\/|--[^\n]*|(?<!\w)r'[^']*'|(?<!\w)r"[^"]*"|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:``|[^`])*`|::|(?<![\w\])"'`]):([A-Za-z_]\w*)/gi;
const namedIn = (text: string): Set<string> =>
  new Set([...text.matchAll(LEXEMES)].flatMap(([, name]) => name ?? []));

const FIELDS = new Set([
  "statement",
  "warehouse_id",
  "catalog",
  "schema",
  "row_limit",
  "byte_limit",
  "format",
  "disposition",
  "wait_timeout",
  "on_wait_timeout",
  "parameters",
  "query_tags",
]);

const MOST_INLINE = 25 * 1024 * 1024;

/** The bytes the service is taken to count for rows: its own measure, not the JSON's. */
const sizeOf = (rows: Held["rows"]): number =>
  rows.reduce((sum, row) => sum + row.reduce((own, value) => own + 8 + (value?.length ?? 0), 0), 0);

/** The port a server listens at. */
function portOf(server: https.Server | undefined): number {
  const address = server?.address();
  if (typeof address !== "object" || address === null)
    throw new Error("The stand-in is not started.");
  return address.port;
}

export class DatabricksStandin {
  readonly certificate: TestCertificate = testCertificate([`DNS:${WORKSPACE}`, "IP:127.0.0.1"]);
  /** What each statement does, by what was sent. */
  answer: (sent: SentStatement) => Outcome = () => ({ columns: [["one", "INT"]], rows: [["1"]] });
  /** What happens to a request instead. */
  interfere: (seen: Seen) => Interference | undefined = () => undefined;
  /** Whether the state comes after the rows in an answer, as the reference's samples write it. */
  stateLast = false;
  /** How long a token given to the service principal lives, in seconds. */
  tokenSeconds = 3600;
  /** How long a link works, in milliseconds. */
  linkMs = 15 * 60_000;
  /** Changes a link before it is given. */
  link: (url: string) => string = (url) => url;
  /** Changes what a part of a result says of its place. */
  part: ((place: Readonly<Record<string, unknown>>) => Record<string, unknown>) | undefined;
  /** Changes the body of every answer that holds rows. */
  rewrite: ((body: string) => string) | undefined;
  /** Whether a request to cancel stops a statement; one that is ignored is answered all the same. */
  cancels = true;
  /** Whether the credentials have the scope that reads the history of queries. */
  readsHistory = false;
  /** What the history lists before the statements taken in: the newest queries, of other people. */
  others: () => { id: string; text: string }[] = () => [];

  /** Requests the reference does not allow. */
  readonly broken: string[] = [];
  /** Every request, in order: `POST /api/2.0/sql/statements`. */
  readonly requests: string[] = [];
  /** Every statement taken in. */
  readonly statements: SentStatement[] = [];
  /** The tokens given to the service principal. */
  readonly issued: string[] = [];
  /** Requests of the workspace not answered yet, and the most there were at once. */
  open = 0;
  mostOpen = 0;

  readonly #held = new Map<string, Held>();
  readonly #links = new Map<string, { id: string; part: number; object: string; until: number }>();
  /** The tokens of the service principal taken now: when each expires, and its scope. */
  readonly #tokens = new Map<string, { until: number; scope: string }>();
  readonly #counts = new Map<string, number>();
  #minted = 0;
  #workspace: https.Server | undefined;
  #storage: https.Server | undefined;

  async start(): Promise<this> {
    const { key, cert } = this.certificate;
    const listen = (
      server: Seen["server"],
      handle: (request: http.IncomingMessage, body: string) => Reply,
    ) =>
      new Promise<https.Server>((resolve) => {
        const made = https.createServer({ key, cert }, (request, response) => {
          void this.#serve(server, request, response, handle);
        });
        made.listen(0, "127.0.0.1", () => resolve(made));
      });
    this.#workspace = await listen("workspace", (request, body) => this.#api(request, body));
    this.#storage = await listen("storage", (request) => this.#store(request));
    return this;
  }

  async stop(): Promise<void> {
    for (const server of [this.#workspace, this.#storage]) {
      server?.closeAllConnections();
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    }
  }

  /** Forgets what was sent and how it was to be answered, for the next test. */
  reset(): void {
    this.answer = () => ({ columns: [["one", "INT"]], rows: [["1"]] });
    this.interfere = () => undefined;
    this.link = (url) => url;
    this.part = undefined;
    this.rewrite = undefined;
    this.stateLast = false;
    this.cancels = true;
    this.readsHistory = false;
    this.others = () => [];
    this.tokenSeconds = 3600;
    this.linkMs = 15 * 60_000;
    for (const list of [this.broken, this.requests, this.statements, this.issued]) list.length = 0;
    for (const map of [this.#held, this.#links, this.#tokens, this.#counts]) map.clear();
    this.mostOpen = this.open;
  }

  get port(): number {
    return portOf(this.#workspace);
  }

  get storagePort(): number {
    return portOf(this.#storage);
  }

  /** Requests that hold `part` in their method and path. */
  count(part: string): number {
    return this.requests.filter((request) => request.includes(part)).length;
  }

  /** Whether a statement was cancelled. */
  cancelled(id: string): boolean {
    return this.#held.get(id)?.cancelled === true;
  }

  /** No longer takes the service principal's tokens. */
  revoke(): void {
    this.#tokens.clear();
  }

  async #serve(
    server: Seen["server"],
    request: http.IncomingMessage,
    response: http.ServerResponse,
    handle: (request: http.IncomingMessage, body: string) => Reply,
  ): Promise<void> {
    request.on("error", () => undefined);
    response.on("error", () => undefined);
    if (server === "workspace") {
      this.open += 1;
      this.mostOpen = Math.max(this.mostOpen, this.open);
      response.once("close", () => {
        this.open -= 1;
      });
    }
    const path = new URL(request.url ?? "/", "https://any").pathname;
    const method = request.method ?? "";
    // A result's path in storage names nothing the tests count by.
    const name = server === "storage" ? `${method} storage` : `${method} ${path}`;
    const earlier = this.#counts.get(name) ?? 0;
    this.#counts.set(name, earlier + 1);
    this.requests.push(name);
    const pieces: Buffer[] = [];
    for await (const piece of request as AsyncIterable<Buffer>) pieces.push(piece);
    const found = this.interfere({ server, method, path, earlier }) ?? {};
    if (found.hangUp === "before") {
      request.socket.destroy();
      return;
    }
    const own =
      found.status === undefined || found.done === true
        ? handle(request, Buffer.concat(pieces).toString("utf8"))
        : undefined;
    const reply =
      found.status === undefined && own !== undefined
        ? own
        : {
            status: found.status ?? 200,
            body: typeof found.body === "object" ? JSON.stringify(found.body) : (found.body ?? ""),
          };
    if (found.hangUp === "after") {
      request.socket.destroy();
      return;
    }
    if (found.late !== undefined) await new Promise((resolve) => setTimeout(resolve, found.late));
    const body = found.instead ?? this.rewrite?.(reply.body) ?? reply.body;
    const headers = { "Content-Type": "application/json", ...found.headers };
    if (found.hold === "body") {
      response.writeHead(reply.status, headers);
      response.write(body.slice(0, 1));
      return;
    }
    if (found.cutAt !== undefined) {
      response.writeHead(reply.status, { ...headers, "Content-Length": Buffer.byteLength(body) });
      response.write(body.slice(0, found.cutAt), () => request.socket.destroy());
      return;
    }
    response.writeHead(reply.status, headers).end(body);
  }

  /** Refuses a request, and keeps why where the reference does not allow it at all. */
  #refuse(refusal: Refusal, broken = false): Reply {
    if (broken) this.broken.push(refusal.message);
    return {
      status: refusal.status,
      body: JSON.stringify({ error_code: refusal.code, message: refusal.message }),
    };
  }

  #api(request: http.IncomingMessage, body: string): Reply {
    const url = new URL(request.url ?? "/", "https://any");
    if (url.pathname === "/oidc/v1/token") return this.#token(request, body);
    const wrong = (message: string, status = 400) =>
      this.#refuse({ status, code: "INVALID_PARAMETER_VALUE", message }, true);
    if (request.headers.host !== `${WORKSPACE}:${this.port}`) return wrong("Another host.");
    const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (token === undefined) return wrong("No token.", 401);
    const given = this.#tokens.get(token);
    if (token !== TOKEN && (given === undefined || given.until < Date.now())) {
      return this.#refuse({ status: 401, code: "UNAUTHENTICATED", message: "Invalid token." });
    }
    const history = url.pathname === "/api/2.0/sql/history/queries";
    const may =
      given === undefined
        ? !history || this.readsHistory
        : given.scope === (history ? "query-history:read" : "sql");
    if (!may) {
      const scope = history ? "query-history" : "sql";
      const message = `Provided token does not have required scopes: ${scope}`;
      return this.#refuse({ status: 403, code: "PERMISSION_DENIED", message });
    }
    if (history) {
      return request.method === "GET" ? this.#history(url) : wrong("Not a method.", 405);
    }
    const path = /^\/api\/2\.0\/sql\/statements(?:\/([\w-]+)(\/cancel|\/result\/chunks\/(\d+))?)?$/;
    const found = path.exec(url.pathname);
    if (found === null || url.search !== "") return wrong(`No such path: ${request.url}`, 404);
    const [, id, rest, part] = found;
    if (id === undefined) {
      return request.method === "POST" ? this.#start(request, body) : wrong("Not a method.", 405);
    }
    const held = this.#held.get(id);
    if (held === undefined) {
      return this.#refuse({ status: 404, code: "NOT_FOUND", message: `No statement ${id}.` });
    }
    if (rest === "/cancel") {
      if (request.method !== "POST") return wrong("Not a method.", 405);
      if (this.cancels) held.cancelled = true;
      return { status: 200, body: "{}" };
    }
    if (request.method !== "GET") return wrong("Not a method.", 405);
    if (part === undefined) return this.#state(held);
    if (this.#stateOf(held) !== "SUCCEEDED") return wrong("A part of a result there is not.");
    if (Number(part) >= this.#parts(held)) return wrong(`No part ${part}.`);
    return { status: 200, body: JSON.stringify(this.#part(held, Number(part))) };
  }

  /** The service principal's sign-in: `POST /oidc/v1/token`. */
  #token(request: http.IncomingMessage, body: string): Reply {
    const refuse = (status: number, error: string, description: string) => ({
      status,
      body: JSON.stringify({ error, error_description: description }),
    });
    if (
      request.method !== "POST" ||
      request.headers["content-type"] !== "application/x-www-form-urlencoded"
    ) {
      this.broken.push("A sign-in that is not a form.");
      return refuse(400, "invalid_request", "Not a form.");
    }
    const basic = /^Basic (\S+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
    if (Buffer.from(basic, "base64").toString("utf8") !== `${CLIENT_ID}:${CLIENT_SECRET}`) {
      return refuse(401, "invalid_client", "Client authentication failed");
    }
    const form = new URLSearchParams(body);
    if (form.get("grant_type") !== "client_credentials") {
      return refuse(400, "unsupported_grant_type", "Not a grant.");
    }
    const scope = form.get("scope") ?? "";
    if (scope !== "sql" && !(scope === "query-history:read" && this.readsHistory)) {
      return refuse(400, "invalid_scope", "Not a scope.");
    }
    this.#minted += 1;
    const token = `eyJ-token-${this.#minted}-of-the-principal`;
    this.issued.push(token);
    this.#tokens.set(token, { until: Date.now() + this.tokenSeconds * 1000, scope });
    return {
      status: 200,
      body: JSON.stringify({
        access_token: token,
        scope,
        token_type: "Bearer",
        expires_in: this.tokenSeconds,
      }),
    };
  }

  #start(request: http.IncomingMessage, body: string): Reply {
    const wrong = (message: string) =>
      this.#refuse({ status: 400, code: "INVALID_PARAMETER_VALUE", message }, true);
    if (request.headers["content-type"] !== "application/json") return wrong("Not JSON.");
    const sent = JSON.parse(body) as Record<string, unknown>;
    const unknown = Object.keys(sent).filter((field) => !FIELDS.has(field));
    if (unknown.length > 0) return wrong(`Unknown fields: ${unknown.join(", ")}`);
    const { statement, warehouse_id, disposition, format, wait_timeout } = sent;
    if (typeof statement !== "string" || statement.trim() === "") return wrong("No statement.");
    if (Buffer.byteLength(statement) > MOST_TEXT) return wrong("A statement of more than 16 MiB.");
    if (warehouse_id !== WAREHOUSE) {
      return this.#refuse({
        status: 404,
        code: "RESOURCE_DOES_NOT_EXIST",
        message: `SQL warehouse ${warehouse_id} does not exist.`,
      });
    }
    if (format !== "JSON_ARRAY") return wrong("Not a format these tests read.");
    if (disposition !== "INLINE" && disposition !== "EXTERNAL_LINKS") return wrong("disposition");
    const wait = /^(\d+)s$/.exec(String(wait_timeout));
    const seconds = Number(wait?.[1] ?? -1);
    if (seconds !== 0 && (seconds < 5 || seconds > 50)) return wrong("wait_timeout");
    for (const limit of ["row_limit", "byte_limit"]) {
      const value = sent[limit];
      if (value !== undefined && !(Number.isSafeInteger(value) && Number(value) > 0)) {
        return wrong(`${limit}: ${value}`);
      }
    }
    const parameters = (sent.parameters ?? []) as SentStatement["parameters"];
    const named = namedIn(statement);
    const bound = new Set<string>();
    for (const { name, type = "STRING", value, ...more } of parameters) {
      if (Object.keys(more).length > 0) return wrong("A parameter with other fields.");
      if (!named.has(name)) return wrong(`:${name} is not in the text.`);
      if (bound.has(name)) return wrong(`:${name} is bound twice.`);
      bound.add(name);
      const holds = TYPES[type];
      if (holds === undefined) return wrong(`No type ${type}.`);
      if (value != null && (typeof value !== "string" || !holds(value))) {
        return wrong(`${JSON.stringify(value)} is no ${type}.`);
      }
    }
    for (const name of named) if (!bound.has(name)) return wrong(`:${name} is bound to nothing.`);
    const id = `01ef${String(this.statements.length + 1).padStart(4, "0")}-5124-1922`;
    const taken: SentStatement = {
      id,
      text: statement,
      parameters,
      disposition,
      rowLimit: sent.row_limit as number | undefined,
      byteLimit: sent.byte_limit as number | undefined,
    };
    this.statements.push(taken);
    const outcome = this.answer(taken);
    const all = outcome.rows ?? [];
    let rows = taken.rowLimit === undefined ? all : all.slice(0, taken.rowLimit);
    while (taken.byteLimit !== undefined && sizeOf(rows) > taken.byteLimit) {
      rows = rows.slice(0, -1);
    }
    const large = disposition === "INLINE" && sizeOf(rows) > MOST_INLINE;
    this.#held.set(id, {
      sent: taken,
      at: Date.now(),
      outcome: large
        ? { fails: { code: "BAD_REQUEST", message: "Inline byte limit exceeded." } }
        : outcome,
      asked: 0,
      cancelled: false,
      rows,
      truncated: rows.length < all.length,
    });
    // Without waiting, only its id and that it waits its turn.
    return {
      status: 200,
      body: JSON.stringify({ statement_id: id, status: { state: "PENDING" } }),
    };
  }

  /** The newest queries of a warehouse, a page at a time: `GET /api/2.0/sql/history/queries`. */
  #history(url: URL): Reply {
    const wrong = (message: string) =>
      this.#refuse({ status: 400, code: "INVALID_PARAMETER_VALUE", message }, true);
    const asked = new Map(url.searchParams);
    const known = [
      "filter_by.warehouse_ids",
      "filter_by.query_start_time_range.start_time_ms",
      "max_results",
      "page_token",
    ];
    const other = [...asked.keys()].find((name) => !known.includes(name));
    if (other !== undefined) return wrong(`Unknown parameter: ${other}`);
    const number = (name: string, missing: number) => Number(asked.get(name) ?? missing);
    const from = number("filter_by.query_start_time_range.start_time_ms", 0);
    const most = number("max_results", 100);
    if (!Number.isSafeInteger(from)) return wrong("start_time_ms");
    if (!Number.isSafeInteger(most) || most < 1 || most > 1000) return wrong("max_results");
    const start = number("page_token", 0);
    const of = asked.get("filter_by.warehouse_ids") ?? WAREHOUSE;
    const all = [
      ...this.others().map((other) => ({ ...other, state: "SUCCEEDED" })),
      ...[...this.#held.values()]
        .filter(({ at }) => at >= from)
        .map((held) => ({ id: held.sent.id, text: held.sent.text, state: this.#stateOf(held) }))
        .reverse(),
    ].filter(() => of === WAREHOUSE);
    const statuses: Record<string, string> = { PENDING: "QUEUED", SUCCEEDED: "FINISHED" };
    const more = start + most < all.length;
    return {
      status: 200,
      body: JSON.stringify({
        res: all.slice(start, start + most).map(({ id, text, state }) => ({
          query_id: id,
          status: statuses[state] ?? state,
          query_text: text,
          warehouse_id: WAREHOUSE,
          is_final: state !== "PENDING" && state !== "RUNNING",
        })),
        ...(more ? { next_page_token: String(start + most) } : {}),
        has_next_page: more,
      }),
    };
  }

  /** The state a statement is in once it has been asked for `asked` times. */
  #stateOf({ outcome, asked, cancelled }: Held): string {
    const before = outcome.before ?? [];
    const last = before[before.length - 1];
    if (cancelled) return "CANCELED";
    const waiting = before[asked] ?? (outcome.forever ? (last ?? "RUNNING") : undefined);
    return waiting ?? (outcome.fails ? (outcome.fails.state ?? "FAILED") : "SUCCEEDED");
  }

  #parts(held: Held): number {
    const size = held.outcome.partRows ?? Math.max(1, held.rows.length);
    return Math.ceil(held.rows.length / size);
  }

  #state(held: Held): Reply {
    const state = this.#stateOf(held);
    held.asked += 1;
    const { outcome, sent, rows, truncated } = held;
    const status = {
      state,
      ...(state === "FAILED" || state === "CLOSED"
        ? {
            error: { error_code: outcome.fails?.code, message: outcome.fails?.message },
            ...(outcome.fails?.sqlState === undefined ? {} : { sql_state: outcome.fails.sqlState }),
          }
        : {}),
    };
    const parts = this.#parts(held);
    const chunks = Array.from({ length: parts }, (_, part) => this.#place(held, part));
    const answer =
      state === "SUCCEEDED"
        ? {
            manifest: {
              format: "JSON_ARRAY",
              schema: {
                column_count: outcome.columns?.length ?? 0,
                columns: (outcome.columns ?? []).map(([name, type], position) => ({
                  name,
                  position,
                  type_name: /^\w+/.exec(type)?.[0],
                  type_text: type,
                })),
              },
              total_chunk_count: parts,
              chunks: chunks.map(({ rows: own, ...place }) => ({
                ...place,
                ...(sent.disposition === "INLINE" ? {} : { byte_count: sizeOf(own) }),
              })),
              total_row_count: rows.length,
              truncated,
              ...outcome.manifest,
            },
            result: parts === 0 ? {} : this.#part(held, 0),
          }
        : {};
    const about = { statement_id: sent.id, status };
    return {
      status: 200,
      // The reference's samples are indented.
      body: this.stateLast
        ? JSON.stringify({ ...answer, ...about }, null, 2)
        : JSON.stringify({ ...about, ...answer }),
    };
  }

  /** Where one part of a result stands in it, and its rows. */
  #place(held: Held, part: number) {
    const size = held.outcome.partRows ?? Math.max(1, held.rows.length);
    const rows = held.rows.slice(part * size, (part + 1) * size);
    return { chunk_index: part, row_offset: part * size, row_count: rows.length, rows };
  }

  /** One part of a result: its rows, or a link to them. */
  #part(held: Held, part: number): object {
    const { rows, ...at } = this.#place(held, part);
    const next =
      part + 1 < this.#parts(held)
        ? {
            next_chunk_index: part + 1,
            next_chunk_internal_link: `/api/2.0/sql/statements/${held.sent.id}/result/chunks/${part + 1}`,
          }
        : {};
    const own = { ...at, ...next };
    const place = this.part?.(own) ?? own;
    if (held.sent.disposition === "INLINE") return { ...place, data_array: rows };
    const signature = `sig-${this.#links.size + 1}-of-a-link`;
    const until = Date.now() + this.linkMs;
    // An object for each part, whose name says nothing of which it is.
    const object = `/results/${held.sent.id}/${Buffer.from(`part ${part}`).toString("hex")}`;
    this.#links.set(signature, { id: held.sent.id, part, object, until });
    const url = `https://127.0.0.1:${this.storagePort}${object}?X-Signature=${signature}`;
    return {
      external_links: [
        {
          ...place,
          byte_count: sizeOf(rows),
          external_link: this.link(url),
          expiration: new Date(until).toISOString(),
        },
      ],
    };
  }

  /** Cloud storage: what a link leads to, for whoever has the link and nothing else. */
  #store(request: http.IncomingMessage): Reply {
    const refuse = (status: number, code: string) => ({
      status,
      body: `<?xml version="1.0"?><Error><Code>${code}</Code></Error>`,
    });
    if (request.headers.authorization !== undefined) {
      this.broken.push("Storage was sent a credential.");
      return refuse(400, "InvalidArgument");
    }
    if (request.method !== "GET") return refuse(405, "MethodNotAllowed");
    const url = new URL(request.url ?? "/", "https://any");
    const link = this.#links.get(url.searchParams.get("X-Signature") ?? "");
    if (link === undefined || link.until < Date.now()) return refuse(403, "AccessDenied");
    if (link.object !== url.pathname) return refuse(403, "SignatureDoesNotMatch");
    const { rows } = this.#place(this.#held.get(link.id) as Held, link.part);
    return { status: 200, body: JSON.stringify(rows) };
  }
}

interface Reply {
  status: number;
  body: string;
}
