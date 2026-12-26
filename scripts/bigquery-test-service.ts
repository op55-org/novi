import {
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  verify,
} from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

/**
 * A stand-in for BigQuery's REST API and Google's sign-in, answering in the
 * shapes the reference gives (`docs.cloud.google.com/bigquery/docs/reference/rest`,
 * and "Using OAuth 2.0 for Server to Server Applications"). It runs no SQL:
 * a test says what each statement answers, but for those that make and drop
 * a dataset, which it does. Nothing here has been checked
 * against the real service; what only that can settle is listed in
 * `docs/running.md` ("Google BigQuery").
 *
 * It is as strict as the reference:
 *
 * - The token request's signature, audience, times, and scope are checked,
 *   and each method takes only a token of a scope the reference names for it.
 * - A request's members are checked by name and by kind: a member it does not
 *   know is `invalid`, and so is a parameter with no value.
 * - A job is known by its project, its id, and its location, and is asked
 *   for in the location it ran in. One is made by the name its request gives
 *   (`jobs.insert`), and a second by that name is refused as a duplicate.
 * - A value is what its type says, and a page is asked for by a token it gave
 *   for that job, or is refused.
 *
 * A test makes it late, wrong, or lost with `next`, and changes what a
 * right answer says with `alters`.
 */

/** JSON as it is written: a member that is undefined is left out. */
export type Json = string | number | boolean | null | Json[] | JsonObject;
export type JsonObject = { [key: string]: Json | undefined };

/** A request it was sent, as it arrived. */
export interface Seen {
  /** The host the client named, without its port. */
  host: string;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: string;
  /** Whether the client closed it before it was answered. */
  closed: boolean;
}

/** A field of a schema as the API writes one (`TableFieldSchema`). */
export interface WireField {
  name: string;
  type: string;
  mode?: "NULLABLE" | "REQUIRED" | "REPEATED";
  description?: string;
  maxLength?: string;
  precision?: string;
  scale?: string;
  collation?: string;
  timestampPrecision?: string;
  rangeElementType?: { type: string };
  fields?: WireField[];
}

/** A cell as the API writes one: text, a record's cells, a list's items, or none. */
export type Cell = string | null | { f: { v: Cell }[] } | { v: Cell }[];

/** What a statement answers. */
export interface Answer {
  schema?: WireField[];
  rows?: readonly (readonly Cell[])[];
  /** How long it runs, in milliseconds; for ever, unless it is cancelled, when infinite. */
  runsFor?: number;
  /** How it fails: when it ends, in place of its rows, or `atStart`, so that there is no job. */
  fails?: { status?: number; reason: string; message: string; atStart?: true };
  bytesProcessed?: number;
  bytesBilled?: number;
  statementType?: string;
  /** Rows it says there are, where that is not how many it has. */
  totalRows?: number;
}

/** A table: the rest of its resource beside its schema. */
export interface StandInTable {
  schema: WireField[];
  more?: JsonObject;
}

export interface StandInDataset {
  location?: string;
  tables: Record<string, StandInTable>;
}

/** What it does with a request instead of answering it well. */
export interface Instead {
  /** Does what the request asks all the same, and says nothing of it: at once, or so many milliseconds later. */
  accepts?: true | number;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** Waits this long first, in milliseconds. */
  after?: number;
  /** Closes the connection: before any answer, or after this many bytes of the right one. */
  close?: true | number;
  /** Sends this many bytes of the right answer, and then nothing more. */
  stall?: number;
  /** Sends the right answer as this makes of its text. */
  rewrite?: (text: string) => string;
  /** Goes on sending blanks before the right answer, one every so many milliseconds, for ever. */
  drip?: number;
}

interface Job {
  project: string;
  id: string;
  location: string;
  answer: Answer;
  startedAt: number;
  cancelled: boolean;
  /** When a cancelled job is done, as `Date.now()` milliseconds. */
  doneAt: number;
  /** The tokens it gave for its pages, and the row each begins at. */
  tokens: Map<string, number>;
}

const SCOPE = "https://www.googleapis.com/auth/bigquery";
const READING = `${SCOPE}.readonly`;

/** The members of a `QueryRequest`, each with the kind of JSON it is. */
const QUERY_REQUEST: Record<string, string> = {
  query: "string",
  useLegacySql: "boolean",
  defaultDataset: "object",
  parameterMode: "string",
  queryParameters: "object",
  connectionProperties: "object",
  jobCreationMode: "string",
  timeoutMs: "number",
  jobTimeoutMs: "string",
  maximumBytesBilled: "string",
  maxResults: "number",
  labels: "object",
  formatOptions: "object",
  location: "string",
};
/** Those of a `JobConfiguration`, and of the `JobConfigurationQuery` within one. */
const JOB_CONFIGURATION: Record<string, string> = {
  dryRun: "boolean",
  jobTimeoutMs: "string",
  labels: "object",
  query: "object",
};
const JOB_QUERY: Record<string, string> = {
  query: "string",
  useLegacySql: "boolean",
  defaultDataset: "object",
  parameterMode: "string",
  queryParameters: "object",
  connectionProperties: "object",
  maximumBytesBilled: "string",
};

/** The types a value is bound as, and whether a text is a value of each. */
const PARAMETER_TYPES: Record<string, (text: string) => boolean> = {
  STRING: () => true,
  INT64: (text) => /^-?\d{1,19}$/.test(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text),
  FLOAT64: (text) => /^(?:-?\d+(?:\.\d+)?(?:e[-+]?\d+)?|nan|[-+]?inf(?:inity)?)$/i.test(text),
  NUMERIC: (text) => /^-?\d{1,29}(?:\.\d{1,9})?$/.test(text),
  BIGNUMERIC: (text) => /^-?\d{1,39}(?:\.\d{1,38})?$/.test(text),
  BOOL: (text) => /^(?:true|false)$/i.test(text),
  DATE: (text) => /^\d{4}-\d\d-\d\d$/.test(text),
  DATETIME: (text) => /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?$/.test(text),
  TIMESTAMP: (text) =>
    /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[-+]\d\d:\d\d| UTC)$/.test(text),
};

class Refusal extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string, message: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

const invalid = (message: string) => new Refusal(400, "invalid", message);

/** A key as Google gives one, and the public half it checks with; made once, since making one takes a while. */
let made: { key: Record<string, string>; publicKey: KeyObject } | undefined;
function serviceAccount() {
  if (made === undefined) {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    made = {
      key: {
        type: "service_account",
        project_id: "novi-test",
        private_key_id: "0123456789abcdef0123456789abcdef01234567",
        private_key: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        client_email: "novi@novi-test.iam.gserviceaccount.com",
        client_id: "100000000000000000001",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        universe_domain: "googleapis.com",
      },
      publicKey: createPublicKey(pair.publicKey.export({ type: "spki", format: "pem" })),
    };
  }
  return made;
}

export class BigqueryStandIn {
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #tokens = new Map<string, { scope: string; until: number }>();
  readonly #jobs = new Map<string, Job>();
  readonly #answers = new Map<string, Answer>();
  /** The tokens it gave for the pages of its lists, each with the list's path, and the name each begins at. */
  readonly #listed = new Map<string, number>();
  #instead: { matches: (seen: Seen) => boolean; what: Instead; times: number }[] = [];
  readonly #changes = new Set<(body: JsonObject, seen: Seen) => void>();
  /** Every request, in the order they arrived. */
  readonly seen: Seen[] = [];
  /** The most requests it was answering at once. */
  mostAtOnce = 0;
  #now = 0;
  /** Its projects, their datasets, and their tables. */
  readonly projects: Record<string, Record<string, StandInDataset>> = { "novi-test": {} };
  /** The most rows it puts in a page. */
  rowsPerPage = 1000;
  /** The most names it puts in a page of a listing. */
  namesPerPage = 2;
  /** How an answer is written as text: JSON leaves more than one way. */
  writes: (body: JsonObject) => string = (body) => JSON.stringify(body);
  /** Whether an answer's rows come before what describes them. */
  rowsFirst = false;
  /** How long a cancelled job takes to end, in milliseconds. */
  cancelTakes = 0;
  /** How long a token lasts, in seconds. */
  tokenLasts = 3600;
  /** Where statements run that name no place. */
  location = "US";

  constructor() {
    this.#server = createServer((request, response) => {
      this.#handle(request, response).catch(() => response.destroy());
    });
    this.#server.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
  }

  /** Listens on `port` of this machine, or on any free one. */
  async start(port = 0): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(port, "127.0.0.1", resolve);
    });
    return this;
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  /** Connections open to it now. */
  get connections(): number {
    return this.#sockets.size;
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  /** A service account's key it signs in, as the JSON text Google gives; `changes` replace its members. */
  key(changes: Record<string, string | undefined> = {}): string {
    return JSON.stringify({ ...serviceAccount().key, ...changes }, null, 2);
  }

  /** What the statement `text` answers, whatever its values. */
  answers(text: string, answer: Answer): void {
    this.#answers.set(text, answer);
  }

  /** Does `what` with the next request that `matches`, or the next `times`, in place of answering it. */
  next(matches: (seen: Seen) => boolean, what: Instead, times = 1): void {
    this.#instead.push({ matches, what, times });
  }

  /** Has every answer, refusals among them, changed by `change` before it is sent; until what it returns is called. */
  alters(change: (body: JsonObject, seen: Seen) => void): () => void {
    this.#changes.add(change);
    return () => this.#changes.delete(change);
  }

  /** Forgets every token, as Google does for a key that was replaced. */
  forgetTokens(): void {
    this.#tokens.clear();
  }

  /** Whether the job `id` still runs. */
  runs(id: string): boolean {
    const job = [...this.#jobs.values()].find((each) => each.id === id);
    return job !== undefined && !this.#isDone(job);
  }

  /** The jobs there are, by their ids, in the order they were made. */
  get jobs(): string[] {
    return [...this.#jobs.values()].map((job) => job.id);
  }

  /** The requests to one method, by a pattern of `METHOD path`. */
  to(pattern: RegExp): Seen[] {
    return this.seen.filter((each) => pattern.test(`${each.method} ${each.path}`));
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.#now += 1;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.#now);
    const url = new URL(request.url ?? "/", "http://stand-in");
    const pieces: Buffer[] = [];
    const seen: Seen = {
      host: (request.headers.host ?? "").replace(/:\d+$/, ""),
      method: request.method ?? "",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: request.headers,
      body: "",
      closed: false,
    };
    this.seen.push(seen);
    response.once("close", () => {
      this.#now -= 1;
      if (!response.writableFinished) seen.closed = true;
    });
    for await (const piece of request as AsyncIterable<Buffer>) pieces.push(piece);
    seen.body = Buffer.concat(pieces).toString("utf8");
    const instead = this.#instead.find((each) => each.matches(seen));
    if (instead !== undefined) {
      instead.times -= 1;
      if (instead.times === 0) this.#instead = this.#instead.filter((each) => each !== instead);
      const { accepts, after, close, stall, drip, rewrite, status, headers, body } = instead.what;
      if (accepts === true) this.#answer(seen);
      else if (accepts !== undefined) setTimeout(() => this.#answer(seen), accepts).unref();
      if (after !== undefined) await new Promise((resolve) => setTimeout(resolve, after));
      if (close === true) {
        request.socket.destroy();
        return;
      }
      if (drip !== undefined) {
        response.writeHead(200, { "content-type": "application/json" });
        const dripping = setInterval(() => response.write(" "), drip);
        response.once("close", () => clearInterval(dripping));
        return;
      }
      const part = close ?? stall;
      if (part !== undefined) {
        const whole = this.writes(this.#answer(seen).body);
        response.writeHead(200, {
          "content-type": "application/json",
          "content-length": whole.length,
        });
        response.write(whole.slice(0, part), () => {
          if (stall === undefined) request.socket.destroy();
        });
        return;
      }
      if (rewrite !== undefined) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(rewrite(this.writes(this.#answer(seen).body)));
        return;
      }
      if (status !== undefined || body !== undefined) {
        response.writeHead(status ?? 200, { "content-type": "application/json", ...headers });
        response.end(body ?? "");
        return;
      }
    }
    const { status, body } = this.#answer(seen);
    // Google ends its answers with a line's end.
    response.writeHead(status, { "content-type": "application/json; charset=UTF-8" });
    response.end(`${this.writes(body)}\n`);
  }

  #answer(seen: Seen): { status: number; body: JsonObject } {
    const answer = this.#rightAnswer(seen);
    for (const change of this.#changes) change(answer.body, seen);
    return answer;
  }

  #rightAnswer(seen: Seen): { status: number; body: JsonObject } {
    try {
      if (seen.host === "oauth2.googleapis.com") return this.#signIn(seen);
      return { status: 200, body: this.#api(seen) };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const { status, reason, message } = error;
      return { status, body: refusalBody(status, reason, message) };
    }
  }

  #signIn(seen: Seen): { status: number; body: JsonObject } {
    const refuse = (error: string, description: string) => ({
      status: 400,
      body: { error, error_description: description },
    });
    const form = new URLSearchParams(seen.body);
    if (
      seen.method !== "POST" ||
      seen.path !== "/token" ||
      seen.headers["content-type"] !== "application/x-www-form-urlencoded" ||
      form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer"
    ) {
      return refuse("unsupported_grant_type", "Invalid grant_type");
    }
    const [header = "", claims = "", signature = ""] = (form.get("assertion") ?? "").split(".");
    const parsed = JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as JsonObject;
    const { key, publicKey } = serviceAccount();
    const signed = verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${claims}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    );
    const head = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as JsonObject;
    if (!signed || head.alg !== "RS256" || head.kid !== key.private_key_id) {
      return refuse("invalid_grant", "Invalid JWT Signature.");
    }
    const { iss, aud, iat, exp, scope } = parsed;
    const now = Date.now() / 1000;
    if (iss !== key.client_email)
      return refuse("invalid_grant", "Invalid grant: account not found");
    if (aud !== "https://oauth2.googleapis.com/token")
      return refuse("invalid_grant", "Invalid JWT: Failed audience check.");
    if (
      typeof iat !== "number" ||
      typeof exp !== "number" ||
      exp - iat > 3600 ||
      Math.abs(now - iat) > 300
    ) {
      return refuse(
        "invalid_grant",
        "Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim.",
      );
    }
    if (scope !== SCOPE && scope !== READING) {
      return refuse("invalid_scope", "Invalid OAuth scope or ID token audience provided.");
    }
    const token = `ya29.stand-in-${randomUUID()}`;
    this.#tokens.set(token, { scope, until: Date.now() + this.tokenLasts * 1000 });
    return {
      status: 200,
      body: { access_token: token, expires_in: this.tokenLasts, token_type: "Bearer" },
    };
  }

  #api(seen: Seen): JsonObject {
    const token = this.#tokens.get((seen.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (token === undefined || token.until < Date.now()) {
      throw new Refusal(
        401,
        "unauthenticated",
        "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.",
      );
    }
    const parts = seen.path.split("/").slice(1).map(decodeURIComponent);
    if (parts[0] !== "bigquery" || parts[1] !== "v2" || parts[2] !== "projects") {
      throw new Refusal(404, "notFound", "Not Found");
    }
    const [project = "", kind = "", name = "", ...rest] = parts.slice(3);
    const datasets = this.projects[project];
    if (datasets === undefined) {
      throw new Refusal(404, "notFound", `Not found: Project ${project}`);
    }
    const method = `${seen.method} ${[kind, name === "" ? "" : "*", ...rest.map((part, index) => (index === 1 ? "*" : part))].filter((part) => part !== "").join("/")}`;
    // The scopes the reference lists for each method.
    const needsWhole = method.startsWith("POST jobs");
    if (needsWhole && token.scope !== SCOPE) {
      throw new Refusal(
        403,
        "insufficientPermissions",
        "Request had insufficient authentication scopes.",
      );
    }
    switch (method) {
      case "GET datasets":
        return this.#listing(seen, "datasets", Object.keys(datasets), (dataset) => ({
          kind: "bigquery#dataset",
          id: `${project}:${dataset}`,
          datasetReference: { projectId: project, datasetId: dataset },
          location: datasets[dataset]?.location ?? this.location,
        }));
      case "GET datasets/*":
        return {
          kind: "bigquery#dataset",
          datasetReference: { projectId: project, datasetId: name },
          location: this.#dataset(project, name).location ?? this.location,
        };
      case "GET datasets/*/tables": {
        const dataset = this.#dataset(project, name);
        return this.#listing(seen, "tables", Object.keys(dataset.tables), (table) => ({
          kind: "bigquery#table",
          id: `${project}:${name}.${table}`,
          tableReference: { projectId: project, datasetId: name, tableId: table },
          type: dataset.tables[table]?.more?.type ?? "TABLE",
        }));
      }
      case "GET datasets/*/tables/*": {
        const table = this.#dataset(project, name).tables[rest[1] ?? ""];
        if (table === undefined) {
          throw new Refusal(404, "notFound", `Not found: Table ${project}:${name}.${rest[1]}`);
        }
        return {
          kind: "bigquery#table",
          tableReference: { projectId: project, datasetId: name, tableId: rest[1] ?? "" },
          type: "TABLE",
          schema: { fields: table.schema as unknown as Json },
          ...table.more,
        };
      }
      case "POST queries":
        return this.#query(seen, project);
      case "GET queries/*": {
        const job = this.#job(seen, project, name);
        return this.#results(
          job,
          seen.query.pageToken,
          Number(seen.query.maxResults ?? "Infinity"),
        );
      }
      case "POST jobs":
        return this.#insert(seen, project);
      case "GET jobs/*":
        return this.#resource(this.#job(seen, project, name));
      case "POST jobs/*/cancel": {
        const job = this.#job(seen, project, name);
        if (!this.#isDone(job)) {
          job.cancelled = true;
          job.doneAt = Date.now() + this.cancelTakes;
        }
        return { kind: "bigquery#jobCancelResponse", job: this.#resource(job) };
      }
      default:
        throw new Refusal(404, "notFound", "Not Found");
    }
  }

  #dataset(project: string, name: string): StandInDataset {
    const dataset = this.projects[project]?.[name];
    if (dataset === undefined) {
      throw new Refusal(404, "notFound", `Not found: Dataset ${project}:${name}`);
    }
    return dataset;
  }

  /** A page of names, in the order they were made in: the reference promises none. */
  #listing(
    seen: Seen,
    member: "datasets" | "tables",
    names: readonly string[],
    item: (name: string) => JsonObject,
  ): JsonObject {
    const most = Math.min(this.namesPerPage, Number(seen.query.maxResults ?? "50"));
    const { pageToken } = seen.query;
    const from = pageToken === undefined ? 0 : this.#listed.get(`${seen.path} ${pageToken}`);
    if (from === undefined) throw invalid("Invalid value for: pageToken is not valid");
    const page = names.slice(from, from + most);
    const next = `${Buffer.from(`${member} ${from + most}`).toString("base64")}+/=`;
    if (from + most < names.length) this.#listed.set(`${seen.path} ${next}`, from + most);
    return {
      kind: `bigquery#${member.slice(0, -1)}List`,
      etag: "stand-in",
      ...(page.length === 0 ? {} : { [member]: page.map(item) }),
      ...(from + most < names.length ? { nextPageToken: next } : {}),
      ...(member === "tables" ? { totalItems: names.length } : {}),
    };
  }

  #job(seen: Seen, project: string, id: string): Job {
    // One that names no location is looked for in the two that are whole continents.
    const { location } = seen.query;
    const [job] = (location === undefined ? ["US", "EU"] : [location]).flatMap(
      (place) => this.#jobs.get(jobKey(project, place, id)) ?? [],
    );
    if (job === undefined) {
      throw new Refusal(404, "notFound", `Not found: Job ${project}:${id}`);
    }
    return job;
  }

  #isDone(job: Job): boolean {
    return job.cancelled
      ? Date.now() >= job.doneAt
      : Date.now() >= job.startedAt + (job.answer.runsFor ?? 0);
  }

  #answerTo(text: Json | undefined): Answer {
    if (typeof text !== "string") throw invalid("Required parameter is missing: query");
    const answer = this.#answers.get(text);
    if (answer === undefined) {
      throw new Refusal(400, "invalidQuery", `The stand-in was told no answer to: ${text}`);
    }
    return answer;
  }

  /** Makes a dataset where there is none by its name, or drops one, as a statement says. */
  #schemaStatement(project: string, text: Json | undefined): Answer | undefined {
    const [, verb, name = ""] = /^(CREATE|DROP) SCHEMA `(\w+)`/.exec(String(text)) ?? [];
    if (verb === undefined) return undefined;
    const datasets = this.projects[project] ?? {};
    const there = datasets[name] !== undefined;
    if (verb === "CREATE") {
      if (there) throw new Refusal(409, "duplicate", `Already Exists: Dataset ${project}:${name}`);
      datasets[name] = { tables: {} };
    } else {
      if (!there) throw new Refusal(404, "notFound", `Not found: Dataset ${project}:${name}`);
      delete datasets[name];
    }
    return { statementType: `${verb}_SCHEMA` };
  }

  /** Runs a statement and answers with its results, if it is done (`jobs.query`): its job has a name of the service's. */
  #query(seen: Seen, project: string): JsonObject {
    const body = JSON.parse(seen.body) as JsonObject;
    checkMembers(body, QUERY_REQUEST);
    checkQuery(body);
    checkLabels(body.labels);
    const job = this.#make(project, body, {
      jobId: `job_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      location: body.location,
    });
    // The real one waits `timeoutMs` for a job to end; this one answers at once with what there is.
    const results = this.#results(
      job,
      undefined,
      Number(body.maxResults ?? Number.POSITIVE_INFINITY),
    );
    return results.jobComplete === true
      ? {
          ...results,
          kind: "bigquery#queryResponse",
          totalBytesBilled: String(job.answer.bytesBilled ?? 0),
        }
      : results;
  }

  /** Makes a job, by the name its request gives, or plans one (`jobs.insert`). */
  #insert(seen: Seen, project: string): JsonObject {
    const body = JSON.parse(seen.body) as JsonObject;
    checkMembers(body, { jobReference: "object", configuration: "object" });
    const reference = (body.jobReference ?? {}) as JsonObject;
    checkMembers(reference, { projectId: "string", jobId: "string", location: "string" });
    if (reference.projectId !== project || !/^[\w-]{1,1024}$/.test(String(reference.jobId ?? ""))) {
      throw invalid("Invalid value for job reference: a project ID and a job ID are required.");
    }
    const configuration = (body.configuration ?? {}) as JsonObject;
    checkMembers(configuration, JOB_CONFIGURATION);
    const query = (configuration.query ?? {}) as JsonObject;
    checkMembers(query, JOB_QUERY);
    checkQuery(query);
    checkLabels(configuration.labels);
    if (configuration.dryRun === true) return this.#plan(query, project, reference);
    return this.#resource(this.#make(project, query, reference));
  }

  #make(project: string, query: JsonObject, reference: JsonObject): Job {
    const location = typeof reference.location === "string" ? reference.location : this.location;
    const id = String(reference.jobId);
    const key = jobKey(project, location, id);
    if (this.#jobs.has(key)) {
      throw new Refusal(409, "duplicate", `Already Exists: Job ${project}:${location}.${id}`);
    }
    let answer = this.#schemaStatement(project, query.query) ?? this.#answerTo(query.query);
    if (answer.fails?.atStart) throw refusalOf(answer.fails);
    const most = Number(query.maximumBytesBilled);
    if ((answer.bytesBilled ?? 0) > most) {
      // The job is made and ends at once, having read nothing.
      const message = `Query exceeded limit for bytes billed: ${most}. ${answer.bytesBilled} or higher required.`;
      answer = { fails: { reason: "bytesBilledLimitExceeded", message } };
    }
    const job: Job = {
      project,
      id,
      location,
      answer,
      startedAt: Date.now(),
      cancelled: false,
      doneAt: Number.POSITIVE_INFINITY,
      tokens: new Map(),
    };
    this.#jobs.set(key, job);
    return job;
  }

  #results(job: Job, pageToken: string | undefined, maxResults: number): JsonObject {
    const reference = { projectId: job.project, jobId: job.id, location: job.location };
    const kind = "bigquery#getQueryResultsResponse";
    if (!this.#isDone(job)) return { kind, jobReference: reference, jobComplete: false };
    if (job.cancelled) {
      throw new Refusal(499, "stopped", "Job execution was cancelled: User requested cancellation");
    }
    const { answer } = job;
    if (answer.fails !== undefined) throw refusalOf(answer.fails);
    const all = answer.rows ?? [];
    const from = pageToken === undefined ? 0 : job.tokens.get(pageToken);
    if (from === undefined) throw invalid("Invalid value for: pageToken is not valid");
    const to = Math.min(all.length, from + Math.min(this.rowsPerPage, maxResults));
    const rows = all.slice(from, to).map((row) => ({ f: row.map((v) => ({ v })) }));
    // Opaque, and written in letters a query has to write otherwise.
    const next = `${Buffer.from(`${job.id} ${to}?~`).toString("base64")}+/=`;
    if (to < all.length) job.tokens.set(next, to);
    const about: JsonObject = {
      kind,
      etag: "stand-in",
      schema: { fields: (answer.schema ?? []) as unknown as Json },
      jobReference: reference,
      totalRows: String(answer.totalRows ?? all.length),
      ...(to < all.length ? { pageToken: next } : {}),
    };
    const listed = rows.length === 0 ? {} : { rows: rows as unknown as Json };
    const after = {
      totalBytesProcessed: String(answer.bytesProcessed ?? 0),
      jobComplete: true,
      cacheHit: false,
    };
    return this.rowsFirst ? { ...listed, ...about, ...after } : { ...about, ...listed, ...after };
  }

  /** What a statement would do (a dry run): nothing runs, and no job is made. */
  #plan(query: JsonObject, project: string, reference: JsonObject): JsonObject {
    const answer = this.#answerTo(query.query);
    if (answer.fails !== undefined) throw refusalOf(answer.fails);
    return {
      kind: "bigquery#job",
      jobReference: { projectId: project, location: reference.location ?? this.location },
      status: { state: "DONE" },
      statistics: {
        totalBytesProcessed: String(answer.bytesProcessed ?? 0),
        query: {
          statementType: answer.statementType ?? "SELECT",
          totalBytesProcessed: String(answer.bytesProcessed ?? 0),
          schema: { fields: (answer.schema ?? []) as unknown as Json },
        },
      },
    };
  }

  #resource(job: Job): JsonObject {
    const done = this.#isDone(job);
    return {
      kind: "bigquery#job",
      jobReference: { projectId: job.project, jobId: job.id, location: job.location },
      status: { state: done ? "DONE" : "RUNNING" },
      statistics: {
        ...(done
          ? {
              query: {
                totalBytesProcessed: String(job.answer.bytesProcessed ?? 0),
                totalBytesBilled: String(job.answer.bytesBilled ?? 0),
                statementType: job.answer.statementType ?? "SELECT",
              },
            }
          : {}),
      },
    };
  }
}

/** A job's place among the others: a name is a job's own within its project and location. */
const jobKey = (project: string, location: string, id: string): string =>
  `${project}:${location.toUpperCase()}.${id}`;

const refusalOf = ({ status, reason, message }: NonNullable<Answer["fails"]>): Refusal =>
  new Refusal(status ?? 400, reason, message);

/** Refuses a member the reference does not name, and one of another kind of JSON than it says. */
function checkMembers(body: JsonObject, kinds: Record<string, string>): void {
  for (const [name, value] of Object.entries(body)) {
    const kind = kinds[name];
    if (kind === undefined) {
      throw invalid(`Invalid JSON payload received. Unknown name "${name}": Cannot find field.`);
    }
    if (typeof value !== kind) throw invalid(`Invalid value at '${name}', "${String(value)}"`);
  }
}

function checkLabels(labels: Json | undefined): void {
  for (const [name, value] of Object.entries((labels ?? {}) as JsonObject)) {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name) || !/^[a-z0-9_-]{0,63}$/.test(String(value))) {
      throw invalid(`Label ${name}:${String(value)} has invalid characters.`);
    }
  }
}

/** What the reference asks of a query, however it is asked. */
function checkQuery(query: JsonObject): void {
  if (query.useLegacySql !== false) throw invalid("The stand-in reads GoogleSQL only.");
  const parameters = query.queryParameters;
  if (parameters !== undefined) {
    if (query.parameterMode !== "NAMED" || !Array.isArray(parameters)) {
      throw invalid("Parameters are given by name.");
    }
    for (const parameter of parameters as JsonObject[]) {
      const type = (parameter.parameterType as JsonObject | undefined)?.type;
      const value = (parameter.parameterValue as JsonObject | undefined)?.value;
      if (
        typeof parameter.name !== "string" ||
        typeof type !== "string" ||
        typeof value !== "string" ||
        PARAMETER_TYPES[type]?.(value) !== true
      ) {
        throw invalid(`Invalid value for a parameter: ${JSON.stringify(parameter)}`);
      }
    }
  }
  for (const property of (query.connectionProperties ?? []) as JsonObject[]) {
    if (property.key !== "time_zone")
      throw invalid(`Unknown connection property ${String(property.key)}`);
  }
}

/** A refusal's body, as the API writes one. */
export const refusalBody = (status: number, reason: string, message: string): JsonObject => ({
  error: {
    code: status,
    message,
    errors: [{ message, domain: "global", reason }],
    status: status === 400 ? "INVALID_ARGUMENT" : "UNKNOWN",
  },
});
