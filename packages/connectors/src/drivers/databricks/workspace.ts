import type http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import type { TLSSocket } from "node:tls";
import { NoviError } from "@novi/core";
import { trustedBeside } from "../../authorities.ts";
import { errorField, messageOf, networkMessage, tlsMessage, unavailable } from "../../errors.ts";
import { checkedAgent } from "../../http-agent.ts";
import { JsonRows, UnreadableAnswer } from "../../json-rows.ts";
import { engineText, HIDDEN_FROM, MESSAGE_BYTES, readMessage } from "../../message.ts";
import { OutboundError, openOutbound, prepareOutbound, STORAGE_CALLER } from "../../outbound.ts";
import { retryAfterSeconds } from "../../synced/fetch.ts";
import type { ConnectContext } from "../../types.ts";
import {
  endedEarly,
  FailedStatement,
  RefusedRequest,
  requestError,
  statementError,
  unreadable,
} from "./errors.ts";

/**
 * A Databricks workspace over HTTPS: its REST API, the tokens Novi signs
 * in with, and the cloud storage it gives links to. Always encrypted and
 * verified: each request carries a credential.
 */

/** How Novi signs in ("Authorize access to Databricks resources"). */
export type Credentials =
  | { kind: "token"; token: string }
  /** An OAuth service principal, whose secret is exchanged for tokens of an hour. */
  | { kind: "principal"; clientId: string; clientSecret: string };

export interface WorkspaceSettings {
  host: string;
  port: number;
  credentials: Credentials;
  /** An authority to trust beside the usual ones (PEM). */
  ca: string | undefined;
  /** Connections at most. */
  size: number;
}

/** A pooled connection unused this long is closed, before a load balancer's own idle limit. */
const IDLE_SOCKET_MS = 10_000;
/**
 * How long an answer may take: to begin, where it holds the rows of a run,
 * which has its own time limit, and to its last byte otherwise. The API
 * says reading a statement's state may take five seconds.
 */
const ANSWER_MS = 60_000;
/** How long the text of a refusal may take to arrive, once its headers have. */
const REFUSAL_MS = 5000;
/** How long the whole answer to a sign-in may take: whoever waits for the token waits for it. */
const SIGN_IN_MS = 90_000;
/** Connections for stopping statements, apart from those reading results. */
const CONTROL_CONNECTIONS = 2;
/** The most of a small answer (a token, the links to a result) that is read. */
const SMALL_ANSWER_BYTES = 4 * 1024 * 1024;
/**
 * The most of one part of a result that is read from storage. The service
 * makes parts of some tens of megabytes; what a question may read of its
 * rows is its own limit, far below.
 */
const PART_BYTES = 1024 * 1024 * 1024;
/** A token is renewed this long before it expires. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** How long after a token has expired an answer to a request that carried it may still come. */
const TOKEN_MARGIN_MS = 10 * 60_000;
/** How long a token is taken to live that does not say. */
const TOKEN_LIFE_MS = 60 * 60_000;
/**
 * What a token lets Novi do ("API scopes"): run statements and read their
 * results, or read the history of queries. A service principal's token is
 * asked for with the one scope a request needs, since a secret that may do
 * less gives none with a scope it does not have.
 */
type Scope = "sql" | "query-history:read";
/** How often a request the service is too busy for is sent, and the longest wait it is given in between. */
const TRIES = 6;
const LONGEST_WAIT_MS = 60_000;

/** A request to the workspace's API. */
export interface ApiRequest {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  /** Which connections it uses: those that read results, or those kept for stopping statements. */
  lane?: "results" | "control";
  /** What its token must allow; `sql` when absent. */
  scope?: Scope;
  /** Whether its answer must have arrived whole within `ANSWER_MS`, not its headers alone. */
  bounded?: boolean;
  /**
   * Told whether the service may have done what it asks: true once it goes
   * out on a connection that is up, and false again where the answer says
   * that it was not done (`RefusedRequest.declined`).
   */
  taken?: (maybe: boolean) => void;
}

/** The error a request ends with when its signal stops it. */
function aborted(): Error {
  return Object.assign(new Error("The request was aborted."), { name: "AbortError" });
}

/** Waits `ms`, holding nothing; rejects once `signal` aborts. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const BROKEN = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "ERR_STREAM_PREMATURE_CLOSE"]);

/**
 * Whether a connection broke under a request or its answer: what was asked
 * may have been done, and may be asked again where it changes nothing.
 */
const broken = (error: unknown): boolean => BROKEN.has(String(errorField(error, "code")));

/** The error for an answer that did not arrive in the time it is given. */
const slow = (): Error =>
  Object.assign(new Error("Databricks did not answer."), { code: "ETIMEDOUT" });

/** Whether an answer that had begun, the workspace's or its storage's, broke off before its end. */
export const brokeOff = (error: unknown): boolean =>
  broken(error) || (error instanceof OutboundError && error.problem === "unreachable");

export class Workspace {
  readonly #settings: WorkspaceSettings;
  readonly #context: ConnectContext;
  readonly #where: string;
  readonly #agents: { results: http.Agent; control: http.Agent };
  #closed = false;
  /**
   * The host checked once, before the first request: a socket checks a
   * name again as it connects, but connects to an address without a lookup.
   */
  #checked: Promise<void> | undefined;
  /** The service principal's tokens, or the requests for them, shared by whatever needs one. */
  readonly #tokens = new Map<Scope, Promise<{ value: string; renewAt: number }>>();
  /** The tokens given that an answer may still repeat, and until when it may (epoch milliseconds). */
  readonly #issued = new Map<string, number>();

  constructor(settings: WorkspaceSettings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
    this.#where = `${settings.host}:${settings.port}`;
    const agent = (size: number) =>
      checkedAgent(
        {
          port: settings.port,
          tls: "verify",
          ca: settings.ca === undefined ? undefined : trustedBeside(settings.ca).join("\n"),
          size,
          idleMs: IDLE_SOCKET_MS,
        },
        context,
      );
    this.#agents = { results: agent(settings.size), control: agent(CONTROL_CONNECTIONS) };
  }

  /** Whether it was closed, after which nothing more can be asked. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Everything no error may show: what Novi signs in with, as it is and as
   * the header of a sign-in carries it, and the tokens it was given; each
   * also in lower case, as a host and Unity Catalog's names are written, and
   * in upper case, as the service's codes are.
   */
  get #secrets(): string[] {
    const { credentials } = this.#settings;
    const own =
      credentials.kind === "token"
        ? [credentials.token]
        : // Without the padding that ends it, which an answer may leave out.
          [credentials.clientSecret, basicOf(credentials).replace(/=+$/, "")];
    const all = [...own, ...this.#issued.keys()];
    return [...new Set(all.flatMap((each) => [each, each.toLowerCase(), each.toUpperCase()]))];
  }

  /**
   * Text the service gave, or that repeats a name of its, as an error may
   * hold it: every secret hidden, and its length bounded.
   */
  shown = (text: string): string => engineText(text, this.#secrets);

  /** A failure as a `NoviError` a person can act on, with every secret removed. */
  translate = (error: unknown, position?: Parameters<typeof statementError>[2]): unknown => {
    if (error instanceof NoviError) return error;
    if (this.#closed) return unavailable("This connection to Databricks was closed.");
    if (error instanceof RefusedRequest) {
      return requestError(error, this.#settings.credentials.kind, this.#secrets);
    }
    if (error instanceof FailedStatement) return statementError(error, this.#secrets, position);
    if (error instanceof SyntaxError || error instanceof UnreadableAnswer) return unreadable();
    if (error instanceof OutboundError || error instanceof StorageRefused) {
      return storageError(error, this.shown);
    }
    const network = networkMessage(error, this.#where);
    if (network !== undefined) return unavailable(network);
    if (tlsMessage(error) !== undefined) {
      return unavailable(
        `Novi could not verify the certificate of ${this.#settings.host}. Check the address. If your network inspects encrypted traffic, paste its authority's certificate (CA certificate, under advanced options).`,
      );
    }
    const message = messageOf(error);
    if (/aborted|socket hang up/i.test(message)) return endedEarly();
    return unavailable(`Novi could not use Databricks: ${message}`, this.#secrets);
  };

  /** Checks the host and signs in, so that what fails there fails before a request is sent. */
  async ready(): Promise<void> {
    await this.#reachable();
    await this.#bearer("sql");
  }

  /**
   * Sends a request and resolves with its answer once it begins, with
   * status 200; a refusal rejects with `RefusedRequest`. A token the
   * service no longer accepts is renewed once, where Novi can. Aborting
   * `signal` closes the request's connection.
   */
  async open(request: ApiRequest, signal?: AbortSignal): Promise<http.IncomingMessage> {
    const payload =
      request.body === undefined ? undefined : Buffer.from(JSON.stringify(request.body), "utf8");
    const headers = {
      Accept: "application/json",
      ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
    };
    const scope = request.scope ?? "sql";
    for (let renewed = false; ; renewed = true) {
      const token = await this.#bearer(scope);
      const answer = await this.#send(request, payload, signal, {
        ...headers,
        Authorization: `Bearer ${token}`,
      });
      if (answer.statusCode === 200) return answer;
      const refusal = await readRefusal(answer, { reading: request.method === "GET" });
      request.taken?.(!refusal.declined);
      if (refusal.status !== 401 || renewed || this.#settings.credentials.kind === "token") {
        throw refusal;
      }
      // Another request may have renewed it already.
      const current = await this.#tokens.get(scope)?.catch(() => undefined);
      if (current?.value === token) this.#tokens.delete(scope);
    }
  }

  /**
   * `open`, again where the service was too busy, waiting as it asks and
   * holding no connection meanwhile; and for a request that changes nothing
   * (`GET`, or a stop, which may be asked for twice), where its connection
   * broke or the workspace was away. A statement is not started again after
   * either: it may be running.
   */
  async patiently(
    request: ApiRequest,
    signal?: AbortSignal,
    repeatable = request.method === "GET",
  ): Promise<http.IncomingMessage> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.open(request, signal);
      } catch (error) {
        const refusal = error instanceof RefusedRequest ? error : null;
        const again =
          refusal?.status === 429 || (repeatable && (refusal?.status === 503 || broken(error)));
        if (!again || attempt === TRIES || signal?.aborted) throw error;
        const wait = refusal?.waitMs ?? 500 * 2 ** (attempt - 1);
        await pause(Math.min(LONGEST_WAIT_MS, wait), signal);
      }
    }
  }

  /** A small answer of the API, whole, as JSON; the request is sent once. */
  async whole(request: ApiRequest, signal?: AbortSignal): Promise<unknown> {
    return readSmall(await this.open({ ...request, bounded: true }, signal));
  }

  /** The same, asked for as `patiently` does. */
  async json(request: ApiRequest, signal?: AbortSignal): Promise<unknown> {
    return readSmall(await this.patiently({ ...request, bounded: true }, signal));
  }

  /** Asks for what may be asked for twice, and waits until the answer has ended, whatever it says. */
  async tell(request: ApiRequest, signal?: AbortSignal): Promise<void> {
    await readMessage(await this.patiently({ ...request, bounded: true }, signal, true));
  }

  /**
   * One part of a result from the cloud storage `link` leads to, as it
   * arrives. The link is itself the credential: it is sent no other
   * ("Statement Execution API", `external_link`), and is never logged or
   * shown. The host is one the service names, so it is reached as storage
   * is (`STORAGE_CALLER`), and by a request of its own.
   */
  async storage(link: string, signal: AbortSignal): Promise<Readable> {
    // One that is none must not be quoted by what refuses it.
    if (!URL.canParse(link)) throw unreadable();
    const target = await prepareOutbound(
      link,
      { caller: STORAGE_CALLER, resolveHost: this.#context.resolveHost, loopbackHttp: [] },
      signal,
    );
    const answer = await openOutbound(target, {
      signal,
      timeoutMs: ANSWER_MS,
      maxBytes: PART_BYTES,
      ca: this.#settings.ca,
    });
    if (answer.status !== 200) {
      answer.body.destroy();
      throw new StorageRefused(answer.status, target.host);
    }
    const encoding = answer.headers["content-encoding"]?.[0]?.toLowerCase();
    if (encoding !== undefined && encoding !== "identity") {
      answer.body.destroy();
      throw unreadable();
    }
    return answer.body;
  }

  /** The token a request carries: the one given, or the service principal's, renewed as it runs out. */
  async #bearer(scope: Scope): Promise<string> {
    const { credentials } = this.#settings;
    if (credentials.kind === "token") return credentials.token;
    const held = this.#tokens.get(scope);
    if (held !== undefined) {
      const token = await held;
      if (Date.now() < token.renewAt) return token.value;
      if (this.#tokens.get(scope) === held) this.#tokens.delete(scope);
    }
    // Whoever comes first asks; the others wait for the same answer. A failed request is not kept.
    const asking = this.#tokens.get(scope);
    if (asking !== undefined) return (await asking).value;
    const asked = this.#signIn(credentials, scope);
    this.#tokens.set(scope, asked);
    asked.catch(() => {
      if (this.#tokens.get(scope) === asked) this.#tokens.delete(scope);
    });
    return (await asked).value;
  }

  /** Exchanges the service principal's secret for a token ("Manually generate OAuth M2M access tokens"). */
  async #signIn(
    credentials: Extract<Credentials, { kind: "principal" }>,
    scope: Scope,
  ): Promise<{ value: string; renewAt: number }> {
    const answer = await this.#send(
      { method: "POST", path: "/oidc/v1/token" },
      Buffer.from(`grant_type=client_credentials&scope=${encodeURIComponent(scope)}`, "utf8"),
      AbortSignal.timeout(SIGN_IN_MS),
      {
        Accept: "application/json",
        Authorization: `Basic ${basicOf(credentials)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    );
    if (answer.statusCode !== 200) throw await readRefusal(answer, { signingIn: true });
    const token = record(await readSmall(answer));
    const value = token.access_token;
    // One too short to be hidden is none: an error that repeated it would show it.
    if (typeof value !== "string" || value.length < HIDDEN_FROM) throw unreadable();
    const seconds = typeof token.expires_in === "number" ? token.expires_in : 0;
    const life = Math.max(0, seconds) * 1000;
    // Every token that may have been sent is kept out of errors for as long as it opens anything.
    const now = Date.now();
    for (const [old, until] of this.#issued) if (until < now) this.#issued.delete(old);
    this.#issued.set(value, now + (life || TOKEN_LIFE_MS) + TOKEN_MARGIN_MS);
    return { value, renewAt: Date.now() + Math.max(life - RENEW_BEFORE_MS, life / 2) };
  }

  /** Checks the workspace's host against the operator's rules, once. */
  async #reachable(): Promise<void> {
    if (this.#checked === undefined) {
      const { host, port } = this.#settings;
      const checking = this.#context.resolveHost(host, port).then(() => undefined);
      this.#checked = checking;
      // A name that could not be looked up may be found later.
      checking.catch(() => {
        this.#checked = undefined;
      });
    }
    await this.#checked;
  }

  /** Sends one request to the workspace, and resolves with its answer once its headers arrive. */
  async #send(
    request: ApiRequest,
    payload: Buffer | undefined,
    signal: AbortSignal | undefined,
    headers: Readonly<Record<string, string>>,
  ): Promise<http.IncomingMessage> {
    if (this.#closed) throw unavailable("This connection to Databricks was closed.");
    await this.#reachable();
    const { host, port } = this.#settings;
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      if (signal?.aborted) {
        reject(aborted());
        return;
      }
      const outgoing = https.request({
        host,
        port,
        method: request.method,
        path: request.path,
        agent: this.#agents[request.lane ?? "results"],
        headers: {
          ...headers,
          ...(payload === undefined ? {} : { "Content-Length": payload.length }),
        },
      });
      // Aborting closes the request until its answer arrives, then the
      // answer, whose connection is closed only if it has not all arrived:
      // one that has is back in the pool, and may carry another request.
      let answer: http.IncomingMessage | undefined;
      const abort = () => (answer === undefined ? outgoing.destroy(aborted()) : answer.destroy());
      const timer = setTimeout(() => (answer ?? outgoing).destroy(slow()), ANSWER_MS);
      timer.unref();
      // What is written before a connection is up stays here if it fails; after, it may have arrived.
      outgoing.once("socket", (socket: Socket) => {
        const up = () => request.taken?.(true);
        if (outgoing.reusedSocket || (socket as TLSSocket).authorized) up();
        else socket.once("secureConnect", up);
      });
      signal?.addEventListener("abort", abort, { once: true });
      outgoing.once("close", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      });
      outgoing.once("response", (response: http.IncomingMessage) => {
        if (request.bounded !== true) clearTimeout(timer);
        answer = response;
        // Its reader sees an error as it reads; an answer nobody reads any
        // more must not end the process when it is closed.
        response.on("error", () => undefined);
        resolve(response);
      });
      outgoing.on("error", reject);
      outgoing.end(payload);
    });
  }

  close(): void {
    this.#closed = true;
    this.#agents.results.destroy();
    this.#agents.control.destroy();
  }
}

/** Cloud storage that did not hand over what a link leads to: its status, and its host. */
export class StorageRefused extends Error {
  readonly status: number;
  readonly host: string;
  constructor(status: number, host: string) {
    super(`${host} answered ${status}.`);
    this.name = "StorageRefused";
    this.status = status;
    this.host = host;
  }
}

/** How to read results where the storage that holds them cannot be reached. */
const THROUGH_WORKSPACE =
  "or choose to read results through the workspace in the data source's settings, which hands over at most 25 MB of one.";

/**
 * What a person is told where a result could not be fetched from storage,
 * whose host the service named: it is said as `shown` gives it.
 */
function storageError(
  error: OutboundError | StorageRefused,
  shown: (text: string) => string,
): NoviError {
  const host = shown(error.host);
  if (error instanceof StorageRefused) {
    return unavailable(
      `Databricks left this result in cloud storage at ${host}, which answered ${error.status} instead of handing it over. Check that Novi's server may read from it (a storage firewall may let in only some networks), ${THROUGH_WORKSPACE}`,
    );
  }
  const why = shown(error.message).replace(/\.?$/, ".");
  switch (error.problem) {
    case "refused":
      return new NoviError(
        "forbidden",
        `Databricks left this result in cloud storage at ${host}. ${why} Allow that host, ${THROUGH_WORKSPACE}`,
      );
    case "insecure":
    case "redirect":
    case "too-large":
      return unreadable();
    default:
      return unavailable(
        `Databricks left this result in cloud storage at ${host}, which Novi could not read it from: ${why} Let Novi's server reach that host, ${THROUGH_WORKSPACE}`,
      );
  }
}

/** What a service principal's sign-in carries in its `Authorization` header, after `Basic`. */
const basicOf = ({ clientId, clientSecret }: Extract<Credentials, { kind: "principal" }>): string =>
  Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");

/** A value as an object's fields; one of none where it is not an object. */
export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The longest row read past that is no row of a result anybody asked for. */
const PAST_ROW_BYTES = 32 * 1024 * 1024;

/**
 * An answer's whole document, without the rows of a result where it has
 * some, which are read past. It is read as the answers with rows are
 * (`JsonRows`): one that names something twice says one thing to one reader
 * and another to the next, and is no answer.
 */
export async function readDocument(answer: Readable, documentBytes: number): Promise<unknown> {
  const rows = new JsonRows(answer, { rows: ["result", "data_array"], documentBytes });
  try {
    for (;;) {
      const row = await rows.next(PAST_ROW_BYTES);
      if (row === null) break;
      if (typeof row !== "string") throw unreadable();
      // An answer that is no JSON says nothing, wherever it is none.
      JSON.parse(row);
    }
    return await rows.rest();
  } finally {
    rows.destroy();
  }
}

/** A small answer's document. */
const readSmall = (answer: http.IncomingMessage): Promise<unknown> =>
  readDocument(answer, SMALL_ANSWER_BYTES);

/**
 * The refusal an answer carries: `{"error_code": …, "message": …}` from the
 * API, `{"error": …, "error_description": …}` from its sign-in, or a page
 * of a server in between. At most `MESSAGE_BYTES` of it are kept, and one
 * that does not end within `REFUSAL_MS` is a refusal without its words.
 * `reading`: whether the request read what a statement started before gave;
 * `signingIn`: whether it was the sign-in's.
 */
async function readRefusal(
  answer: http.IncomingMessage,
  request: { reading?: boolean; signingIn?: boolean },
): Promise<RefusedRequest> {
  const status = answer.statusCode ?? 0;
  const seconds = retryAfterSeconds(answer.headers["retry-after"], Date.now());
  const waitMs = seconds === null ? null : seconds * 1000;
  const late = setTimeout(() => answer.destroy(slow()), REFUSAL_MS);
  late.unref();
  const head = await readMessage(answer as AsyncIterable<Buffer>).catch(() => null);
  clearTimeout(late);
  if (head === null) return new RefusedRequest({ ...request, status, message: "", waitMs });
  const text = head.text().trim();
  if (head.bytes > MESSAGE_BYTES) {
    return new RefusedRequest({ ...request, status, message: text, waitMs, bytes: head.bytes });
  }
  try {
    const body = record(await readDocument(Readable.from([Buffer.from(text)]), MESSAGE_BYTES));
    const own = errorField(body, "error_code");
    const code = own ?? errorField(body, "error");
    const message = errorField(body, "message") ?? errorField(body, "error_description");
    if (code !== undefined || message !== undefined) {
      return new RefusedRequest({
        ...request,
        status,
        own: own !== undefined,
        code: String(code ?? ""),
        message: String(message ?? code),
        waitMs,
      });
    }
  } catch {
    // No JSON, or none to go by: its text.
  }
  return new RefusedRequest({ ...request, status, message: text, waitMs });
}
