import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import { NoviError } from "@novi/core";
import {
  errorField,
  messageOf,
  networkMessage,
  redact,
  tlsMessage,
  unavailable,
} from "../../errors.ts";
import { checkedAgent } from "../../http-agent.ts";
import { MESSAGE_BYTES, readMessage } from "../../message.ts";
import { retryAfterSeconds } from "../../synced/fetch.ts";
import type { ConnectContext } from "../../types.ts";
import { type Scope, type ServiceAccount, type TokenAnswer, Tokens, tokenRequest } from "./auth.ts";
import { isBusy, readRefusal, ServiceError } from "./failures.ts";
import { TOKEN_HOST, TOKEN_PATH } from "./hosts.ts";
import { answerOf, type JsonObject, objectOf, SaidBack, UnreadableAnswer } from "./json.ts";
import { SILENCE_MS, StalledAnswer, whileItComes } from "./silence.ts";

/**
 * Requests to BigQuery's REST API and to Google's sign-in, each to an
 * address the operator's rules allow (`checkedAgent`), over TLS that is
 * always verified. No redirect is followed: a request carries a token, and
 * neither service answers with one.
 */

/** An answer read whole, not as rows: a table of ten thousand columns, a page of a listing. */
const ANSWER_BYTES = 16 * 1024 * 1024;
/** A pooled connection unused this long is closed, before Google's own limit (four minutes). */
const IDLE_SOCKET_MS = 60_000;
/** How many times a request is sent in all, where sending it again is safe. */
export const TRIES = 4;
/** The longest a request may take from its start to the end of its answer, where its caller sets no time of its own. */
const REQUEST_MS = 5 * 60_000;
/** The first wait before sending again, doubled for each after it, and the most waited, in milliseconds. */
const FIRST_WAIT_MS = 500;
const MOST_WAIT_MS = 8000;

/** Requests that stop a statement, and sign in: a capacity of their own, apart from the connections statements hold. */
const CONTROL_SOCKETS = 4;
/**
 * Requests that read the catalog at once: a table's columns are a request
 * each, and Google takes 100 a second of one account (quotas, "API
 * requests"), so these stay under it at a tenth of a second for each.
 */
export const CATALOG_SOCKETS = 8;

/**
 * Whose connections a request uses: a statement's, those that ask what a
 * statement read while its rows arrive, those kept for stopping and signing
 * in, or the listing's.
 */
export type Lane = "statements" | "totals" | "control" | "catalog";

export interface RestSettings {
  account: ServiceAccount;
  /** The API's host, one that is (`isApiHost`). */
  host: string;
  /** Statements at once, each with a connection. */
  size: number;
  /** The port, and whether it is spoken to without TLS, which only tests ask for. */
  port: number;
  plain: boolean;
}

export interface ApiRequest {
  method: "GET" | "POST";
  /** The path after `/bigquery/v2`, each part encoded (`path`). */
  path: string;
  query?: Readonly<Record<string, string | undefined>>;
  body?: JsonObject;
  scope: Scope;
  /** Closes the request, and ends its tries. */
  signal?: AbortSignal | undefined;
  /**
   * How long a request already sent goes on once the signal said to stop, in
   * milliseconds: its answer says whether there is something to stop. None
   * when absent.
   */
  graceMs?: number;
  /**
   * When the request is closed whether or not its answer has all arrived, as
   * epoch milliseconds; `REQUEST_MS` from its start when absent.
   */
  until?: number;
  /**
   * Whether the request may be sent again after any failure that passes, or
   * only where no part of it can have reached BigQuery: one that starts a
   * statement is asked about by its name instead.
   */
  again: "safe" | "unsent";
}

/**
 * An answer that began well, and the token its request carried: nothing it
 * says may hold it, whatever tokens replaced it meanwhile.
 */
export interface Answer {
  stream: http.IncomingMessage;
  token: string;
}

/** A path of the API, its parts encoded: a dataset's or a job's name is never read as more of the path. */
export const pathOf = (...parts: readonly string[]): string =>
  parts.map((part) => `/${encodeURIComponent(part)}`).join("");

/** Resolves after `ms`, or as soon as `signal` aborts; whoever waits checks which. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The error a request ends with when its signal closes it. */
const aborted = (): Error =>
  Object.assign(new Error("The request was stopped."), { name: "AbortError" });

/** A request no part of which was sent: it was stopped before, or got no token, and `why` says so. */
class NeverSent extends Error {
  readonly why: unknown;
  constructor(why: unknown = aborted()) {
    super("The request was not sent.");
    this.why = why;
  }
}

/** Failures of the way there that pass, after which a request that is safe to repeat is sent again. */
const PASSING = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED"]);

/** A request whose answer never began: which host it was for, the failure's code, and whether it may have arrived. */
class Unreached extends Error {
  readonly where: string;
  readonly code: string | undefined;
  /** Whether there was a connection to send it on. What a failure is called does not say: one that carried it ends by the same names. */
  readonly sent: boolean;
  constructor(where: string, error: unknown, sent: boolean) {
    super(messageOf(error));
    this.where = where;
    const code = errorField(error, "code");
    this.code = code === undefined ? undefined : String(code);
    this.sent = sent;
  }
}

/**
 * An answer that sends Novi to another address (`where` gave it). Google does
 * not, so it is somebody between who answered, and nothing says whether
 * BigQuery had the request.
 */
class SentElsewhere extends UnreadableAnswer {
  readonly where: string;
  constructor(where: string) {
    super("The answer is of another address.");
    this.where = where;
  }
}

/** One connection's way to BigQuery: its sockets, its tokens, and the requests it sends. */
export class Rest {
  readonly #settings: RestSettings;
  readonly #agents: Readonly<Record<Lane, http.Agent>>;
  readonly #tokens: Tokens;
  #closed = false;

  constructor(settings: RestSettings, context: ConnectContext) {
    this.#settings = settings;
    const agent = (size: number) =>
      checkedAgent(
        {
          port: settings.port,
          tls: settings.plain ? "disable" : "verify",
          size,
          idleMs: IDLE_SOCKET_MS,
        },
        context,
      );
    this.#agents = {
      statements: agent(settings.size),
      totals: agent(settings.size),
      control: agent(CONTROL_SOCKETS),
      catalog: agent(CATALOG_SOCKETS),
    };
    this.#tokens = new Tokens((scope) => this.#signIn(scope));
  }

  /** Everything that must never be shown: the key, and each token in use. */
  get secrets(): string[] {
    return [...this.#settings.account.secrets, ...this.#tokens.secrets];
  }

  /** Sends a request and resolves with its answer once it began well; a refusal rejects (`ServiceError`). */
  async open(lane: Lane, request: ApiRequest): Promise<Answer> {
    let renewed = false;
    for (let tried = 1; ; tried++) {
      let token = "";
      try {
        token = await this.#tokens.token(request.scope).catch((error: unknown) => {
          throw new NeverSent(error);
        });
        if (request.signal?.aborted) throw new NeverSent();
        return { stream: await this.#send(lane, request, token), token };
      } catch (error) {
        if (request.signal?.aborted || this.#closed) throw error;
        // A token may end before its time: its account's key was replaced, say. One other is asked for.
        if (error instanceof ServiceError && error.status === 401 && !renewed) {
          renewed = true;
          await this.#tokens.refused(request.scope, token);
          continue;
        }
        if (tried >= TRIES || !mayPass(error, request.again)) throw error;
        if (request.until !== undefined && Date.now() >= request.until) throw error;
        await pause(waitAfter(error, tried), request.signal);
        if (request.signal?.aborted) throw new NeverSent();
      }
    }
  }

  /** Sends a request and reads its whole answer, which is an object. */
  async json(lane: Lane, request: ApiRequest): Promise<JsonObject> {
    const { stream, token } = await this.open(lane, request);
    return readObject(stream, token);
  }

  #send(lane: Lane, request: ApiRequest, token: string): Promise<http.IncomingMessage> {
    const query = new URLSearchParams({ prettyPrint: "false" });
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) query.set(name, value);
    }
    return this.#exchange({
      agent: this.#agents[lane],
      host: this.#settings.host,
      method: request.method,
      path: `/bigquery/v2${request.path}?${query}`,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      body:
        request.body === undefined
          ? undefined
          : { type: "application/json", text: JSON.stringify(request.body) },
      signal: request.signal,
      graceMs: request.graceMs ?? 0,
      until: request.until ?? Date.now() + REQUEST_MS,
      secret: token,
    });
  }

  /** Asks for a token, again where the sign-in could not answer; a refusal is an answer. */
  async #signIn(scope: Scope): Promise<TokenAnswer> {
    const { account } = this.#settings;
    for (let tried = 1; ; tried++) {
      try {
        const answer = await this.#exchange({
          agent: this.#agents.control,
          host: TOKEN_HOST,
          method: "POST",
          path: TOKEN_PATH,
          headers: { Accept: "application/json" },
          body: {
            type: "application/x-www-form-urlencoded",
            text: tokenRequest(account, scope),
          },
          signal: undefined,
          graceMs: 0,
          until: Date.now() + REQUEST_MS,
          // What a refused sign-in says is only looked through, never shown (`refusal`).
          secret: "",
        });
        return { status: 200, body: await readObject(answer) };
      } catch (error) {
        if (!this.#closed && tried < TRIES && mayPass(error, "safe")) {
          await pause(waitAfter(error, tried));
          continue;
        }
        if (!(error instanceof ServiceError)) throw error;
        return { status: error.status, body: refusalBody(error.message) };
      }
    }
  }

  /** One request and the start of its answer, whatever is asked and of whom. */
  async #exchange(asked: {
    agent: http.Agent;
    host: string;
    method: string;
    path: string;
    headers: Record<string, string>;
    body: { type: string; text: string } | undefined;
    signal: AbortSignal | undefined;
    graceMs: number;
    until: number;
    /** What the request carries that a refusal may say back, and must not be read out of it. */
    secret: string;
  }): Promise<http.IncomingMessage> {
    if (this.#closed) throw closedError();
    const { signal } = asked;
    const payload = asked.body === undefined ? undefined : Buffer.from(asked.body.text, "utf8");
    const send = this.#settings.plain ? http.request : https.request;
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new NeverSent());
        return;
      }
      const request = send({
        host: asked.host,
        port: this.#settings.port,
        method: asked.method,
        path: asked.path,
        agent: asked.agent,
        headers: {
          ...asked.headers,
          ...(payload === undefined
            ? {}
            : {
                "Content-Type": asked.body?.type,
                "Content-Length": payload.length,
              }),
        },
      });
      let answer: http.IncomingMessage | undefined;
      let grace: NodeJS.Timeout | undefined;
      // Whether a connection was ready for the request, which goes out as soon as one is.
      let sent = false;
      request.once("socket", (socket: Socket & { secureConnecting?: boolean }) => {
        const ready = () => {
          sent = true;
        };
        if (!socket.connecting && socket.secureConnecting !== true) ready();
        else socket.once(this.#settings.plain ? "connect" : "secureConnect", ready);
      });
      // An answer that has all arrived gave its connection back, which may
      // carry another request: only one still arriving is closed.
      const end = (error: Error) => (answer ?? request).destroy(error);
      const silent = setTimeout(() => end(noAnswer()), SILENCE_MS);
      // However steadily an answer goes on arriving, it has a last moment.
      const whole = setTimeout(
        () => end(answer === undefined ? noAnswer() : new StalledAnswer("The answer went on.")),
        Math.max(0, asked.until - Date.now()),
      );
      const abort = () => {
        if (asked.graceMs === 0 || !sent) end(aborted());
        else grace = setTimeout(() => end(aborted()), asked.graceMs);
      };
      signal?.addEventListener("abort", abort, { once: true });
      request.once("close", () => {
        for (const timer of [silent, whole, grace]) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      });
      request.once("response", (response: http.IncomingMessage) => {
        clearTimeout(silent);
        answer = response;
        // Its reader sees an error as it reads; an answer nobody reads any
        // more must not end the process when it is closed.
        response.on("error", () => undefined);
        resolve(response);
      });
      request.on("error", (error) => {
        if (error instanceof NoviError) reject(error);
        else if (error.name === "AbortError") reject(sent ? error : new NeverSent(error));
        else reject(new Unreached(`${asked.host}:${this.#settings.port}`, error, sent));
      });
      request.end(payload);
    });
    const status = response.statusCode ?? 0;
    if (status === 200) return response;
    if (status >= 300 && status < 400) {
      response.destroy();
      throw new SentElsewhere(asked.host);
    }
    const head = await readMessage(whileItComes(response));
    const refused = readRefusal(head.text());
    const after = retryAfterSeconds(response.headers["retry-after"], Date.now());
    const message = redact(refused.message, [asked.secret], head.bytes > MESSAGE_BYTES);
    throw new ServiceError(status, refused.reason, message, {
      own: refused.own,
      bytes: head.bytes,
      retryAfterMs: after === null ? undefined : after * 1000,
    });
  }

  /** A failure of the way there, in words; undefined for one that is not. */
  wayFailure(failure: unknown): NoviError | undefined {
    const error = failure instanceof NeverSent ? failure.why : failure;
    if (error instanceof NoviError) return error;
    if (this.#closed) return closedError();
    if (error instanceof SentElsewhere) {
      return unavailable(
        `${error.where} answered by sending Novi to another address, which Google does not do and Novi does not follow. Check that this server reaches Google itself and not a proxy's page.`,
      );
    }
    if (error instanceof UnreadableAnswer) {
      return new NoviError(
        "datasource-unavailable",
        "BigQuery sent an answer Novi cannot read. Try again; if it happens again, check that this server reaches Google itself and not a proxy's page.",
      );
    }
    const { host, port } = this.#settings;
    const where = error instanceof Unreached ? error.where : `${host}:${port}`;
    if (error instanceof StalledAnswer) {
      return unavailable(
        "BigQuery stopped partway through its answer. Try again; if it happens again, check the network between this server and Google.",
      );
    }
    if (errorField(error, "code") === "ECONNRESET" || errorField(error, "code") === "EPIPE") {
      return unavailable(
        `The connection to ${where} was closed before the answer had arrived. Try again; if it happens again, check that a firewall lets this server through to it.`,
      );
    }
    if (tlsMessage(error) !== undefined) {
      return unavailable(
        `The certificate shown at ${where} is not one of Google's that this server trusts. A proxy that opens encrypted connections shows its own: ask for this address to be let through it unopened.`,
      );
    }
    const network = networkMessage(error, where);
    return network === undefined ? undefined : unavailable(network);
  }

  /** Closes every connection; requests in flight fail, and none starts. */
  close(): void {
    this.#closed = true;
    for (const agent of Object.values(this.#agents)) agent.destroy();
  }
}

/** The error of a request that got no answer in its time. */
const noAnswer = (): Error => Object.assign(new Error("No answer."), { code: "ETIMEDOUT" });

/** Whether a request was refused, and not one that BigQuery failed at or gave up, which it may have begun. */
export const isRefusal = (error: ServiceError): boolean =>
  error.status >= 400 && error.status < 499 && error.status !== 408;

/**
 * Whether a request that failed surely started nothing at BigQuery: it was
 * never sent, or BigQuery itself says that it refused it. One whose answer
 * was lost, that somebody else answered, or that failed within BigQuery may
 * have, and so has one refused for a job's own failure (`jobInternalError`),
 * which the reference gives one that was made.
 */
export function startedNothing(error: unknown): boolean {
  if (error instanceof ServiceError) {
    return error.own && isRefusal(error) && !error.reason.startsWith("job");
  }
  if (error instanceof Unreached) return !error.sent;
  return error instanceof NoviError || error instanceof NeverSent;
}

export const closedError = (): NoviError => unavailable("This connection to BigQuery was closed.");

/** Whether sending a request again may go better, and is allowed (`ApiRequest.again`). */
export function mayPass(error: unknown, again: ApiRequest["again"]): boolean {
  if (error instanceof ServiceError) {
    return again === "safe" && (isBusy(error) || error.status >= 500);
  }
  const passes = PASSING.has(String(errorField(error, "code")));
  return passes && (again === "safe" || startedNothing(error));
}

/** How long to wait before trying again: what the service asks, or a wait that doubles, a part of it by chance. */
export function waitAfter(error: unknown, tried: number): number {
  const asked = error instanceof ServiceError ? error.retryAfterMs : undefined;
  const doubled = FIRST_WAIT_MS * 2 ** (tried - 1);
  return Math.min(MOST_WAIT_MS, Math.max(asked ?? 0, doubled * (0.5 + Math.random() / 2)));
}

/** The body of a refused sign-in, where it is JSON. */
function refusalBody(text: string): JsonObject {
  try {
    return objectOf(JSON.parse(text));
  } catch {
    return {};
  }
}

/** A whole answer as an object; one that says back the token it was asked with is not one BigQuery sends. */
async function readObject(response: http.IncomingMessage, token?: string): Promise<JsonObject> {
  const pieces: Buffer[] = [];
  let held = 0;
  for await (const piece of whileItComes(response)) {
    held += piece.length;
    if (held > ANSWER_BYTES) {
      response.destroy();
      throw new UnreadableAnswer("The answer is too large.");
    }
    pieces.push(piece);
  }
  const text = Buffer.concat(pieces).toString("utf8");
  if (token !== undefined && text.includes(token)) throw new SaidBack();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UnreadableAnswer("The answer is not JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UnreadableAnswer("The answer is not an object.");
  }
  return answerOf(value);
}
