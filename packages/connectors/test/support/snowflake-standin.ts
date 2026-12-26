import { createHash, createPublicKey, type KeyObject, randomUUID, verify } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Writable } from "node:stream";
import { createGzip } from "node:zlib";

/**
 * A stand-in for Snowflake's SQL API, answering as its documentation says
 * (docs.snowflake.com/en/developer-guide/sql-api: "Reference", "Submitting
 * a request", "Handling responses", "Authenticating to the server"). Nothing
 * here has been checked against an account; what only one can settle is
 * listed in `docs/running.md` ("Snowflake").
 *
 * - `POST /api/v2/statements`, `GET /api/v2/statements/{handle}` with its
 *   `partition`, and `POST /api/v2/statements/{handle}/cancel`, with the
 *   statuses, codes, and bodies the reference shows; every partition after
 *   the first compressed.
 * - The token of each request, checked in full: its algorithm, its account,
 *   user, and fingerprint, its times (an hour at most, received within a
 *   minute), and its signature, each refused with the code the
 *   troubleshooting page gives.
 * - The headers, the parameters of the address, and the fields of the body:
 *   one the reference does not name is refused, as is a value bound that the
 *   statement has no `?` for, or a `?` without one.
 * - One statement for each `requestId`: sent again with `retry=true`, it is
 *   not run again.
 * - The session's parameters the API takes, `rows_per_resultset` and the
 *   formats of times honoured, and the statement's own `timeout`.
 *
 * It runs no SQL: what a statement answers is the test's to say (`Script`).
 */

export type Cell = string | null;

/** A column of an answer, as the API describes one. */
export interface StandInColumn {
  name: string;
  type: string;
  length?: number | null;
  precision?: number | null;
  scale?: number | null;
  nullable?: boolean;
}

/** What a statement answers. */
export type Scripted =
  | {
      columns: StandInColumn[];
      /** Its rows, by position; made as they are sent. */
      rows: readonly Cell[][] | { count: number; row: (index: number) => Cell[] };
      /** Rows in each partition; 10,000 unless said. */
      partitionRows?: number;
      /** How long it runs, in milliseconds; for ever with `Infinity`. */
      runsFor?: number;
      /** How often it is asked for before it is over, however soon that is. */
      asks?: number;
      /**
       * How long after it was accepted it starts, in milliseconds: until then
       * its handle is one the service does not find, to stop it included.
       */
      startsAfter?: number;
    }
  | { refusal: Refusal; runsFor?: number; asks?: number; startsAfter?: number };

export interface Refusal {
  code: string;
  sqlState?: string;
  message: string;
  /** 422 unless said. */
  status?: number;
}

/** A statement as it was submitted. */
export interface Submitted {
  statement: string;
  timeout?: number;
  database?: string;
  warehouse?: string;
  role?: string;
  bindings: { type: string; value: string | null }[];
  parameters: Record<string, unknown>;
}

export type Script = (submitted: Submitted) => Scripted | undefined;

/** A request as it arrived, before it is answered. */
export interface Arrived {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: string;
  /** The connection it came on, counted from 1. */
  connection: number;
}

/**
 * What a test does to a request instead of answering it: `reset` closes its
 * connection, `hold` never answers, and an answer is sent as it is.
 */
export type Fault =
  | "reset"
  | "hold"
  | { status: number; body?: unknown; headers?: Record<string, string> };

export interface StandInOptions {
  account: string;
  user: string;
  /** Public keys the user has, any of which signs in. */
  publicKeys: readonly KeyObject[];
  script: Script;
  /** Warehouses, databases, and roles the user may use. */
  warehouses?: readonly string[];
  databases?: readonly string[];
  roles?: readonly string[];
  /** The certificate to answer over TLS with; plain HTTP without one. */
  tls?: { cert: string; key: string };
  /** Asked of each request first. */
  fault?: (arrived: Arrived) => Fault | undefined | Promise<Fault | undefined>;
  /** Changes an answer's text before it is sent, for answers the API would not give; rows come in pieces. */
  rewrite?: (text: string, arrived: Arrived) => string;
  /** What a session says of itself other than what its statement was sent with. */
  session?: Partial<Record<"role" | "warehouse" | "database", Cell>>;
  /**
   * Answers the question of what a session is (`CURRENT_ROLE()`, …) apart
   * from the rest: neither it nor its requests are in `requests` and
   * `statements`, or given to `fault` and `rewrite`.
   */
  sessionsApart?: boolean;
  /** Sends every row a statement has, past the `rows_per_resultset` it was sent with. */
  ignoresRowLimit?: boolean;
  /**
   * The rows of a result at most (`ROWS_PER_RESULTSET`) as the account or
   * the user has it set, for a statement sent without a number of its own.
   */
  rowsPerResultset?: number;
  /** Milliseconds since the epoch, by the service's clock. */
  now?: () => number;
  port?: number;
}

/** `accepted`: its handle was given, and nothing else is known of it yet. */
type State = "accepted" | "running" | "done" | "cancelled" | "timeout";

interface Held {
  handle: string;
  requestId: string;
  submitted: Submitted;
  scripted: Scripted;
  tag: string | null;
  state: State;
  /** How often it was asked for. */
  asked: number;
  timers: NodeJS.Timeout[];
}

export interface StandIn {
  origin: string;
  port: number;
  requests: Arrived[];
  /** Statements that were run, in order: one sent again is there once. */
  statements: readonly Held[];
  /** The state of the last statement tagged `tag`; undefined for none. */
  stateOf(tag: string): State | undefined;
  /** Connections open now. */
  connections(): number;
  close(): Promise<void>;
}

const BINDING_TYPES = new Set([
  "FIXED",
  "REAL",
  "DECFLOAT",
  "TEXT",
  "BINARY",
  "BOOLEAN",
  "DATE",
  "TIME",
  "TIMESTAMP_TZ",
  "TIMESTAMP_LTZ",
  "TIMESTAMP_NTZ",
]);
/** The session parameters the API takes, and what each is in JSON. */
const PARAMETERS: Record<string, string> = {
  binary_output_format: "string",
  client_result_chunk_size: "number",
  date_output_format: "string",
  multi_statement_count: "string",
  query_tag: "string",
  rows_per_resultset: "number",
  time_output_format: "string",
  timestamp_ltz_output_format: "string",
  timestamp_ntz_output_format: "string",
  timestamp_output_format: "string",
  timestamp_tz_output_format: "string",
  timezone: "string",
  use_cached_result: "string",
};
const FIELDS = new Set([
  "statement",
  "timeout",
  "database",
  "schema",
  "warehouse",
  "role",
  "bindings",
  "parameters",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The parameter that says how a type of time is written. */
const FORMATS: Record<string, string> = {
  DATE: "date_output_format",
  TIME: "time_output_format",
  TIMESTAMP_NTZ: "timestamp_ntz_output_format",
  TIMESTAMP_LTZ: "timestamp_ltz_output_format",
  TIMESTAMP_TZ: "timestamp_tz_output_format",
};
const NANOSECONDS = 1_000_000_000n;

/**
 * A time as `format` asks for it. It is given as the API writes one that no
 * format is asked for: a day by its count since 1970, any other by its
 * seconds and their fraction, a `TIMESTAMP_TZ` with its offset in minutes,
 * 1440 more, after it. An element the stand-in does not know is the test's
 * mistake; text that is no time stays as it is.
 */
function timeIn(format: string, type: string, given: string): string {
  const match = /^(-?)(\d+)(?:\.(\d{1,9}))?(?: (\d+))?$/.exec(given);
  if (match === null) return given;
  const [, sign, whole = "0", fraction = "", zone = "1440"] = match;
  const unit = type === "DATE" ? 86_400n : 1n;
  const size = BigInt(whole) * unit * NANOSECONDS + BigInt(fraction.padEnd(9, "0"));
  const offset = Number(zone) - 1440;
  const at = (sign === "-" ? -size : size) + BigInt(offset * 60) * NANOSECONDS;
  const nanoseconds = ((at % NANOSECONDS) + NANOSECONDS) % NANOSECONDS;
  const date = new Date(Number((at - nanoseconds) / NANOSECONDS) * 1000);
  const digits = (value: number, width = 2) =>
    `${value < 0 ? "-" : ""}${String(Math.abs(value)).padStart(width, "0")}`;
  const elements: Record<string, string> = {
    UUUU: digits(date.getUTCFullYear(), 4),
    MM: digits(date.getUTCMonth() + 1),
    DD: digits(date.getUTCDate()),
    HH24: digits(date.getUTCHours()),
    MI: digits(date.getUTCMinutes()),
    SS: digits(date.getUTCSeconds()),
    FF9: digits(Number(nanoseconds), 9),
    TZH: `${offset < 0 ? "-" : "+"}${digits(Math.floor(Math.abs(offset) / 60))}`,
    TZM: digits(Math.abs(offset) % 60),
  };
  return format.replace(/[A-Z]+\d*/g, (element) => {
    const written = elements[element];
    if (written === undefined) throw new Error(`The stand-in writes no ${element}.`);
    return written;
  });
}

/** A request the API refuses, with what it answers. */
class Refused extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, code: string, message: string, rest: object = {}) {
    super(message);
    this.status = status;
    this.body = { code, message, ...rest };
  }
}
const invalid = (message: string) => new Refused(400, "390142", message);

const fingerprintOf = (key: KeyObject): string =>
  `SHA256:${createHash("sha256")
    .update(key.export({ type: "spki", format: "der" }))
    .digest("base64")}`;

/** `?` outside quotes and comments. */
function placeholders(statement: string): number {
  const bare = statement.replace(/'(?:[^'\\]|''|\\.)*'|"(?:[^"]|"")*"|--.*|\/\*[\s\S]*?\*\//g, "");
  return bare.split("?").length - 1;
}

/** Starts a stand-in on a port of this machine. */
export async function startStandIn(options: StandInOptions): Promise<StandIn> {
  const now = options.now ?? Date.now;
  const requests: Arrived[] = [];
  const statements: Held[] = [];
  /** Statements that ask what the session is, where they are kept apart. */
  const sessions: Held[] = [];
  const asksSession = (statement: string) => /\bCURRENT_VERSION\(\)/.test(statement);
  /** Whether a request is about one of those. */
  const isApart = ({ path, body }: Arrived): boolean =>
    options.sessionsApart === true &&
    (asksSession(body) || sessions.some((each) => path.includes(each.handle)));
  const everyHeld = () => [...statements, ...sessions];
  const sockets = new Map<Socket, number>();
  let connections = 0;

  const signedIn = (headers: IncomingMessage["headers"]): void => {
    const token = /^Bearer (\S+)$/.exec(headers.authorization ?? "")?.[1];
    if (token === undefined || headers["x-snowflake-authorization-token-type"] !== "KEYPAIR_JWT") {
      throw new Refused(401, "390303", "Invalid OAuth access token.");
    }
    // The token is repeated, as the documentation's own example of this error does.
    const refuse = (code: string, why: string) =>
      new Refused(401, code, `JWT token is invalid. [${why}] ${token}`);
    const [head = "", body = "", signature = ""] = token.split(".");
    let about: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      about = JSON.parse(Buffer.from(head, "base64url").toString());
      claims = JSON.parse(Buffer.from(body, "base64url").toString());
    } catch {
      throw refuse("390144", "unreadable");
    }
    if (about.alg !== "RS256" || about.typ !== "JWT") throw refuse("394305", "algorithm");
    const subject = String(claims.sub);
    const issuer = String(claims.iss);
    const [account, user, ...more] = subject.split(".");
    if (subject !== subject.toUpperCase() || more.length > 0) throw refuse("390144", "subject");
    const known = (options.account.split(".")[0] ?? "").toUpperCase();
    if (account !== known) throw refuse("394307", "account");
    if (user !== options.user.toUpperCase()) throw refuse("394300", "user");
    const { iat, exp } = claims;
    if (typeof iat !== "number" || typeof exp !== "number") throw refuse("394301", "times");
    const seconds = now() / 1000;
    if (exp - iat > 3600 || Math.abs(seconds - iat) > 60) throw refuse("394302", "issue time");
    if (exp <= seconds) throw refuse("394303", "expired");
    const key = options.publicKeys.find((each) => issuer === `${subject}.${fingerprintOf(each)}`);
    if (key === undefined) throw refuse("394304", "public key fingerprint");
    const signed = Buffer.from(`${head}.${body}`);
    if (!verify("RSA-SHA256", signed, key, Buffer.from(signature, "base64url"))) {
      throw refuse("394306", "signature");
    }
  };

  const submittedOf = (text: string): Submitted => {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text);
    } catch {
      throw invalid("Incoming request does not contain a valid payload.");
    }
    for (const field of Object.keys(body)) {
      if (!FIELDS.has(field)) throw invalid(`Unknown field ${field}.`);
    }
    const { statement, timeout, parameters = {}, bindings = {} } = body;
    if (typeof statement !== "string" || statement === "") throw invalid("No statement.");
    if (
      timeout !== undefined &&
      !(Number.isInteger(timeout) && Number(timeout) >= 0 && Number(timeout) <= 604_800)
    ) {
      throw invalid("Invalid timeout.");
    }
    for (const field of ["database", "schema", "warehouse", "role"]) {
      if (body[field] !== undefined && typeof body[field] !== "string") {
        throw invalid(`Invalid ${field}.`);
      }
    }
    for (const [name, value] of Object.entries(parameters as object)) {
      const type: string = typeof value;
      if (PARAMETERS[name] !== type) {
        throw invalid(`Unsupported parameter ${name}.`);
      }
    }
    const chunk = (parameters as Record<string, unknown>).client_result_chunk_size;
    if (chunk !== undefined && (Number(chunk) < 16 || Number(chunk) > 160)) {
      throw invalid("Invalid client_result_chunk_size.");
    }
    const bound = Object.entries(bindings as Record<string, { type: string; value: unknown }>);
    bound.forEach(([name, value], index) => {
      if (
        name !== String(index + 1) ||
        Object.keys(value).sort().join() !== "type,value" ||
        !BINDING_TYPES.has(value.type) ||
        !(value.value === null || typeof value.value === "string") ||
        (value.type === "FIXED" &&
          value.value !== null &&
          !/^-?\d{1,38}$/.test(String(value.value)))
      ) {
        throw invalid(`Invalid binding ${name}.`);
      }
    });
    if (bound.length !== placeholders(statement)) {
      throw new Refused(422, "002049", "SQL compilation error: error in the bind variables", {
        sqlState: "42601",
      });
    }
    return {
      ...(body as unknown as Submitted),
      parameters: parameters as Record<string, unknown>,
      bindings: bound.map(([, value]) => value as { type: string; value: string | null }),
    };
  };

  /** What the API says of a statement by itself, before what the test says of it. */
  const scriptedFor = (submitted: Submitted): Scripted => {
    const { roles, databases, warehouses } = options;
    if (submitted.role !== undefined && roles !== undefined && !roles.includes(submitted.role)) {
      return {
        refusal: {
          code: "390189",
          sqlState: "08001",
          message: `Role '${submitted.role}' specified in the connect string does not exist or not authorized.`,
        },
      };
    }
    if (asksSession(submitted.statement)) {
      const may = (given: string | undefined, allowed: readonly string[] | undefined) =>
        given !== undefined && (allowed === undefined || allowed.includes(given)) ? given : null;
      const session: Record<string, Cell> = {
        version: "9.40.1",
        role: submitted.role ?? "PUBLIC",
        warehouse: may(submitted.warehouse, warehouses),
        database: may(submitted.database, databases),
        ...options.session,
      };
      const names = [...submitted.statement.matchAll(/CURRENT_(\w+)\(\) AS "(\w+)"/g)];
      return {
        columns: names.map((match) => ({ name: match[2] ?? "", type: "TEXT" })),
        rows: [names.map((match) => session[(match[1] ?? "").toLowerCase()] ?? null)],
      };
    }
    return (
      options.script(submitted) ?? {
        refusal: {
          code: "001003",
          sqlState: "42000",
          message: `SQL compilation error:\nsyntax error line 1 at position 0 unexpected '${submitted.statement.split(/\s/)[0]}'.`,
        },
      }
    );
  };

  const statusOf = (held: Held, code: string, message: string, sqlState?: string) => ({
    code,
    ...(sqlState === undefined ? {} : { sqlState }),
    message,
    statementHandle: held.handle,
    statementStatusUrl: `/api/v2/statements/${held.handle}`,
  });

  const running = (held: Held) => ({
    status: 202,
    body: statusOf(
      held,
      "333334",
      "Asynchronous execution in progress. Use provided query id to perform query monitoring and management.",
    ),
  });

  const submit = (arrived: Arrived) => {
    for (const name of arrived.query.keys()) {
      if (!["requestId", "async", "nullable", "retry"].includes(name)) {
        throw invalid(`Unknown parameter ${name}.`);
      }
    }
    const requestId = arrived.query.get("requestId") ?? randomUUID();
    if (!UUID.test(requestId)) throw invalid("Invalid requestId.");
    if (arrived.query.get("async") !== "true") {
      throw new Error("The stand-in answers statements submitted with async=true only.");
    }
    const again = everyHeld().find((each) => each.requestId === requestId);
    if (again !== undefined && arrived.query.get("retry") === "true") return running(again);
    const submitted = submittedOf(arrived.body);
    const scripted = scriptedFor(submitted);
    const { query_tag: tag } = submitted.parameters;
    const held: Held = {
      handle: randomUUID(),
      requestId,
      submitted,
      scripted,
      tag: typeof tag === "string" ? tag : null,
      state: "running",
      asked: 0,
      timers: [],
    };
    (isApart(arrived) ? sessions : statements).push(held);
    const end = (state: State, after: number) => {
      if (!Number.isFinite(after)) return;
      const timer = setTimeout(() => {
        if (held.state === "running") held.state = state;
      }, after);
      timer.unref();
      held.timers.push(timer);
    };
    const { runsFor = 0, startsAfter = 0 } = scripted;
    const start = () => {
      held.state = runsFor === 0 ? "done" : "running";
      end("done", runsFor);
      if (submitted.timeout) end("timeout", submitted.timeout * 1000);
    };
    if (startsAfter === 0) start();
    else {
      held.state = "accepted";
      const timer = setTimeout(start, startsAfter);
      timer.unref();
      held.timers.push(timer);
    }
    return running(held);
  };

  const heldOf = (handle: string): Held => {
    const held = everyHeld().find((each) => each.handle === handle);
    if (held !== undefined && held.state !== "accepted") return held;
    throw new Refused(422, "000709", `Statement ${handle} not found`, {
      sqlState: "02000",
      statementHandle: handle,
    });
  };

  const cancel = (handle: string) => {
    const held = heldOf(handle);
    // Only what runs can be stopped; one that ended is refused as one that is not there.
    if (held.state !== "running") {
      throw new Refused(422, "000709", `Statement ${handle} not found`, {
        sqlState: "02000",
        statementHandle: handle,
      });
    }
    held.state = "cancelled";
    return { status: 200, body: statusOf(held, "000604", "SQL execution canceled", "57014") };
  };

  /** The end of a statement that has no rows to send, or its rows. */
  const ended = (held: Held): Exclude<Scripted, { refusal: Refusal }> => {
    const { scripted } = held;
    const failed = (code: string, sqlState: string, message: string, status = 422) =>
      new Refused(status, code, message, {
        sqlState,
        statementHandle: held.handle,
        createdOn: now(),
      });
    if (held.state === "cancelled") throw failed("000604", "57014", "SQL execution canceled");
    if (held.state === "timeout") {
      throw failed(
        "000630",
        "57014",
        `Statement reached its statement or warehouse timeout of ${held.submitted.timeout} second(s) and was canceled.`,
      );
    }
    if ("refusal" in scripted) {
      const { code, sqlState = "42000", message, status } = scripted.refusal;
      throw failed(code, sqlState, message, status);
    }
    return scripted;
  };

  /** Writes a partition of a statement's rows as fast as it is read. */
  const sendRows = async (
    held: Held,
    index: number,
    arrived: Arrived,
    response: ServerResponse,
  ) => {
    const scripted = ended(held);
    const all = "count" in scripted.rows ? scripted.rows.count : scripted.rows.length;
    const { rows } = scripted;
    const formats = scripted.columns.map((column) => {
      const type = column.type.toUpperCase();
      const format = held.submitted.parameters[FORMATS[type] ?? ""];
      return typeof format === "string" ? { format, type } : null;
    });
    const timed = formats.some((format) => format !== null);
    if (timed && held.submitted.parameters.timezone !== "UTC") {
      throw new Error("The stand-in writes instants on UTC only.");
    }
    const scriptedRow = (at: number): Cell[] =>
      "count" in rows ? rows.row(at) : [...(rows[at] ?? [])];
    const rowAt = (at: number): Cell[] =>
      timed
        ? scriptedRow(at).map((cell, index) => {
            const as = formats[index];
            return as && cell !== null ? timeIn(as.format, as.type, cell) : cell;
          })
        : scriptedRow(at);
    const most =
      options.ignoresRowLimit === true
        ? 0
        : Number(held.submitted.parameters.rows_per_resultset ?? options.rowsPerResultset ?? 0);
    const count = most > 0 ? Math.min(most, all) : all;
    const each = scripted.partitionRows ?? 10_000;
    const partitions = Math.max(1, Math.ceil(count / each));
    if (index >= partitions) throw invalid(`There is no partition ${index}.`);
    const from = index * each;
    const to = Math.min(count, from + each);
    const compressed = index > 0;
    response.writeHead(200, {
      "Content-Type": "application/json",
      ...(compressed ? { "Content-Encoding": "gzip" } : {}),
    });
    let out: Writable = response;
    if (compressed) {
      out = createGzip({ level: 1 });
      out.pipe(response);
      response.on("close", () => out.destroy());
    }
    out.on("error", () => undefined);
    const write = async (text: string) => {
      if (out.destroyed || response.destroyed) return false;
      const { rewrite } = options;
      const rewritten = rewrite === undefined || isApart(arrived) ? text : rewrite(text, arrived);
      if (out.write(rewritten)) return true;
      await new Promise<void>((resolve) => {
        const go = () => {
          out.off("drain", go);
          response.off("close", go);
          resolve();
        };
        out.on("drain", go);
        response.on("close", go);
      });
      return !(out.destroyed || response.destroyed);
    };
    const described = {
      resultSetMetaData: {
        numRows: count,
        format: "jsonv2",
        partitionInfo: Array.from({ length: partitions }, (_, at) => ({
          rowCount: Math.min(count, (at + 1) * each) - at * each,
          uncompressedSize: 0,
        })),
        rowType: scripted.columns.map((column) => ({
          database: "",
          schema: "",
          table: "",
          byteLength: null,
          length: null,
          precision: null,
          scale: null,
          nullable: true,
          collation: null,
          ...column,
        })),
      },
    };
    const head = index > 0 ? "{" : `${JSON.stringify(described).slice(0, -1)},`;
    let text = `${head}"data":[`;
    for (let at = from; at < to; at++) {
      text += (at === from ? "" : ",") + JSON.stringify(rowAt(at));
      if (text.length >= 64 * 1024) {
        if (!(await write(text))) return;
        text = "";
        // Others are answered while this one is written.
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    const tail =
      index > 0
        ? "]}"
        : `],${JSON.stringify(statusOf(held, "090001", "Statement executed successfully.", "00000")).slice(1)}`;
    if (await write(text + tail)) out.end();
  };

  const answer = async (arrived: Arrived, response: ServerResponse): Promise<void> => {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const given = typeof body === "string" ? body : JSON.stringify(body ?? {});
      const { rewrite } = options;
      const text = rewrite === undefined || isApart(arrived) ? given : rewrite(given, arrived);
      response.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(text),
        ...headers,
      });
      response.end(text);
    };
    const fault = isApart(arrived) ? undefined : await options.fault?.(arrived);
    if (fault === "hold") return;
    if (fault === "reset") {
      response.socket?.resetAndDestroy();
      return;
    }
    if (fault !== undefined) {
      send(fault.status, fault.body, fault.headers);
      return;
    }
    try {
      signedIn(arrived.headers);
      if (!arrived.headers["user-agent"]) throw invalid("No User-Agent.");
      if (!/application\/json|\*\/\*/.test(arrived.headers.accept ?? "")) {
        throw invalid("The API answers JSON only.");
      }
      if (arrived.headers["content-type"] !== "application/json") {
        throw new Refused(415, "391902", "Unsupported Content-Type.");
      }
      const [, handle, action] =
        /^\/api\/v2\/statements(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(arrived.path) ?? [];
      if (!arrived.path.startsWith("/api/v2/statements")) {
        throw new Refused(404, "390404", "Not found.");
      }
      if (arrived.method === "POST" && handle === undefined) {
        const { status, body } = submit(arrived);
        send(status, body);
      } else if (arrived.method === "POST" && handle !== undefined && action === "cancel") {
        const { status, body } = cancel(handle);
        send(status, body);
      } else if (arrived.method === "GET" && handle !== undefined && action === undefined) {
        const held = heldOf(handle);
        const { asks } = held.scripted;
        if (held.state === "running" && asks !== undefined && ++held.asked > asks) {
          held.state = "done";
        }
        if (held.state === "running") {
          const { status, body } = running(held);
          send(status, body);
          return;
        }
        await sendRows(held, Number(arrived.query.get("partition") ?? 0), arrived, response);
      } else {
        throw new Refused(405, "390405", "Method not allowed.");
      }
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      send(error.status, error.body);
    }
  };

  const listener = (request: IncomingMessage, response: ServerResponse) => {
    const pieces: Buffer[] = [];
    request.on("data", (piece: Buffer) => pieces.push(piece));
    request.on("error", () => undefined);
    response.on("error", () => undefined);
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://stand-in");
      const arrived: Arrived = {
        method: request.method ?? "",
        path: url.pathname,
        query: url.searchParams,
        headers: request.headers,
        body: Buffer.concat(pieces).toString("utf8"),
        connection: sockets.get(request.socket) ?? 0,
      };
      if (!isApart(arrived)) requests.push(arrived);
      answer(arrived, response).catch((error: unknown) => {
        // A mistake of the test's: said where the driver's error will show it.
        const message = error instanceof Error ? error.message : String(error);
        if (!response.headersSent) response.writeHead(418, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ code: "0", message: `The stand-in failed: ${message}` }));
      });
    });
  };
  const server =
    options.tls === undefined
      ? http.createServer(listener)
      : https.createServer({ cert: options.tls.cert, key: options.tls.key }, listener);
  server.on(options.tls === undefined ? "connection" : "secureConnection", (socket: Socket) => {
    sockets.set(socket, ++connections);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `${options.tls === undefined ? "http://127.0.0.1" : "https://localhost"}:${port}`,
    port,
    requests,
    statements,
    stateOf: (tag) => statements.findLast((each) => each.tag === tag)?.state,
    connections: () => sockets.size,
    close: () =>
      new Promise((resolve) => {
        for (const held of everyHeld()) for (const timer of held.timers) clearTimeout(timer);
        for (const socket of sockets.keys()) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** The public half of a private key, as the user has it in Snowflake. */
export const publicHalf = (privateKeyPem: string): KeyObject => createPublicKey(privateKeyPem);
