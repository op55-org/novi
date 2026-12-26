import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { createGunzip } from "node:zlib";
import { NoviError } from "@novi/core";
import { unavailable } from "../../errors.ts";
import { checkedAgent } from "../../http-agent.ts";
import type { ConnectContext } from "../../types.ts";
import {
  lostOnTheWay,
  type Named,
  readStatus,
  requestFailure,
  ServerError,
  type Status,
  saysUnrun,
  serverFailure,
} from "./failures.ts";
import type { Secrets } from "./secrets.ts";
import type { Tokens } from "./sign-in.ts";

/**
 * Requests to an account's SQL API, on connections whose host is checked as
 * each is made (`checkedAgent`). No redirect is followed: an answer that is
 * one is refused as any other the API does not give.
 */

/** A pooled connection unused this long is closed, in milliseconds. */
const IDLE_SOCKET_MS = 5000;
/** How long an answer may take to begin; one to a statement sent on its own begins at once. */
const ANSWER_MS = 60_000;
/** How often a request is sent when it is lost on the way or Snowflake is too busy to take it. */
const ATTEMPTS = 5;
/** The wait before the second, in milliseconds, doubled before each one after. */
const FIRST_WAIT_MS = 250;
/** Statuses the API's reference says to send a request again on, after a wait. */
const PASSING = new Set([429, 500, 502, 503, 504]);
/** Connections kept for stopping statements, apart from the ones statements use. */
const STOPPING = 2;

/** The host of an account's SQL API: underscores are written as hyphens in it. */
export const hostOf = (account: string): string =>
  `${account.toLowerCase().replaceAll("_", "-")}.snowflakecomputing.com`;

export interface ApiOptions {
  host: string;
  port: number;
  /** Plain HTTP, for a stand-in on this machine only. */
  plain: boolean;
  ca: string | undefined;
  /** Connections at most, but for those that stop statements. */
  size: number;
  tokens: Tokens;
  named: Omit<Named, "secrets">;
  secrets: Secrets;
}

export interface Sent {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  signal: AbortSignal;
  /** The path of a request sent again; its own path unless it differs. */
  again?: string;
  /** Sent on the connections kept for stopping statements. */
  stops?: boolean;
  /** Whether 429 is an answer (a statement still runs) and not a refusal. */
  running?: boolean;
  /**
   * Aborted once what is asked for is no longer wanted. The request in flight
   * goes on, since only its answer says what came of it; it is not sent again,
   * however it ends, since that could start what was stopped.
   */
  stopped?: AbortSignal;
}

/** The error a request ends with when what it was for is over. */
const aborted = (): Error =>
  Object.assign(new Error("The request was aborted."), { name: "AbortError" });

/** The error of what is asked of a connection after it was closed. */
export const closed = (): NoviError => unavailable("This connection to Snowflake was closed.");

export class Api {
  readonly #options: ApiOptions;
  readonly #context: ConnectContext;
  readonly #agent: http.Agent;
  readonly #stopping: http.Agent;
  #closed = false;
  /** The host checked before the first request: a socket connects to an address without a lookup. */
  #checked: Promise<unknown> | undefined;

  constructor(options: ApiOptions, context: ConnectContext) {
    this.#options = options;
    this.#context = context;
    const agent = (size: number) =>
      checkedAgent(
        {
          port: options.port,
          tls: options.plain ? "disable" : "verify",
          ca: options.ca,
          size,
          idleMs: IDLE_SOCKET_MS,
        },
        context,
      );
    this.#agent = agent(options.size);
    this.#stopping = agent(STOPPING);
  }

  #about(): Named {
    const { named, secrets } = this.#options;
    return { ...named, secrets: secrets.texts };
  }

  /** What no answer may give back. */
  get secrets(): Secrets {
    return this.#options.secrets;
  }

  /** Reads a small answer of the API, without any token it repeats. */
  status(response: http.IncomingMessage): Promise<Status> {
    return readStatus(response, (text) => this.#options.tokens.strip(text));
  }

  /** Maps a failure to a `NoviError` a person can act on, with every secret removed. */
  translate(error: unknown, statement?: string): unknown {
    if (error instanceof NoviError) return error;
    if (this.#closed) return closed();
    if (error instanceof ServerError) return serverFailure(error.answer, this.#about(), statement);
    return requestFailure(error, this.#about(), (text) => this.#options.tokens.strip(text));
  }

  /** Sends a request once, and resolves with its answer once its head has arrived. */
  async #once(sent: Sent, path: string): Promise<http.IncomingMessage> {
    if (this.#closed) throw closed();
    const { host, port, plain, tokens } = this.#options;
    if (this.#checked === undefined) {
      const checked = this.#context.resolveHost(host, port);
      this.#checked = checked;
      // A name that was not found may be found the next time it is asked for.
      checked.catch(() => {
        this.#checked = undefined;
      });
    }
    await this.#checked;
    const { method, body, signal } = sent;
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      if (signal.aborted) {
        reject(aborted());
        return;
      }
      const request = (plain ? http : https).request({
        host,
        port,
        method,
        path,
        agent: sent.stops === true ? this.#stopping : this.#agent,
        headers: {
          Authorization: `Bearer ${tokens.token()}`,
          "X-Snowflake-Authorization-Token-Type": "KEYPAIR_JWT",
          Accept: "application/json",
          "User-Agent": "Novi/1.0",
          // Required of every request, one without a body included.
          "Content-Type": "application/json",
          ...(method === "GET" ? {} : { "Content-Length": payload?.length ?? 0 }),
        },
      });
      let answer: http.IncomingMessage | undefined;
      const abort = () => (answer === undefined ? request.destroy(aborted()) : answer.destroy());
      const late = setTimeout(
        () => request.destroy(Object.assign(new Error("No answer."), { code: "ETIMEDOUT" })),
        ANSWER_MS,
      );
      late.unref();
      signal.addEventListener("abort", abort, { once: true });
      request.once("close", () => {
        clearTimeout(late);
        signal.removeEventListener("abort", abort);
      });
      request.once("response", (response: http.IncomingMessage) => {
        clearTimeout(late);
        answer = response;
        // Its reader sees an error as it reads; an answer nobody reads any
        // more must not end the process when it is closed.
        response.on("error", () => undefined);
        resolve(response);
      });
      request.on("error", reject);
      request.end(payload);
    });
  }

  /**
   * Sends a request, again after a wait where it was lost on the way or
   * Snowflake was too busy, and resolves with an answer of status 200 or
   * 202. Rejects with a `ServerError` for any other, and with the last
   * failure once it was sent `ATTEMPTS` times or is no longer wanted.
   */
  async send(sent: Sent): Promise<http.IncomingMessage> {
    /** Whether the API may have taken it an earlier time: it was lost, or refused in no words of the API's. */
    let taken = false;
    for (let attempt = 1; ; attempt++) {
      let failure: unknown;
      try {
        const response = await this.#once(
          sent,
          attempt === 1 ? sent.path : (sent.again ?? sent.path),
        );
        const status = response.statusCode ?? 0;
        if (status === 200 || status === 202 || (status === 429 && sent.running === true)) {
          return response;
        }
        const refusal = new ServerError(await this.status(response));
        refusal.sentBefore = taken;
        failure = refusal;
      } catch (error) {
        failure = error;
      }
      const again =
        failure instanceof ServerError
          ? PASSING.has(failure.answer.status)
          : lostOnTheWay(failure) && !sent.signal.aborted;
      if (!again || attempt >= ATTEMPTS) throw failure;
      taken ||= !(failure instanceof ServerError && saysUnrun(failure.answer));
      // Between half the wait and all of it, so that runs refused together do not come back together.
      const wait = FIRST_WAIT_MS * 2 ** (attempt - 1) * (0.5 + Math.random() / 2);
      const signals = sent.stopped === undefined ? [sent.signal] : [sent.signal, sent.stopped];
      try {
        await pause(wait, undefined, { signal: AbortSignal.any(signals) });
      } catch (error) {
        // Stopped, now or before the wait: what the request ended with says what is known of it.
        throw sent.stopped?.aborted === true ? failure : error;
      }
    }
  }

  /** Closes every connection: requests in flight fail, and nothing more is sent. */
  close(): void {
    this.#closed = true;
    this.#agent.destroy();
    this.#stopping.destroy();
  }
}

/** The body of an answer, decompressed where the API compressed it (every partition after the first). */
export function bodyOf(response: http.IncomingMessage): Readable {
  if (response.headers["content-encoding"]?.toLowerCase() !== "gzip") return response;
  const body = createGunzip();
  // Destroys each when the other ends early; the reader of `body` sees why.
  pipeline(response, body, () => undefined);
  return body;
}
