import { isNoviError, NoviError } from "@novi/core";
import { engineText, MessageHead } from "../message.ts";
import {
  type LoopbackHttp,
  OutboundError,
  prepareOutbound,
  SERVICE_CALLER,
  sendOutbound,
} from "../outbound.ts";
import type { ConnectContext } from "../types.ts";
import { throttled, waitSeconds } from "./errors.ts";
import type { ServiceRequest, ServiceResponse, SyncedContext } from "./types.ts";

/**
 * Requests a synced source makes to its service, sent through the outbound
 * module (`outbound.ts`) as a service's (`SERVICE_CALLER`): the host is
 * resolved and checked by the operator's rules, and the request goes to
 * the address that was checked; a service is reached on a private network
 * only where the operator names it, and on this machine only at the
 * loopback addresses and ports the operator opens.
 *
 * - `https` only; plain `http` only to those loopback places (a stand-in
 *   on the same machine, for trying).
 * - No redirect is followed: an answer that sends Novi elsewhere fails.
 * - A time limit per request, and a bound on the body as received and as
 *   decompressed.
 * - The service's requests to wait are honored. A `Retry-After` on any
 *   answer delays the next request by that much; a `429` or `503`, or an
 *   answer the kind's `waitFor` says is one in the service's own words, is
 *   sent again after its `Retry-After` (or 5, 10, 20 seconds without one), up to
 *   `maxWaitMs` of waiting for one request; a longer wait is thrown as
 *   `throttled`, which stops the sync until then. When the service says
 *   little of its allowance remains (`X-RateLimit-Remaining` under a tenth
 *   of `X-RateLimit-Limit`), requests are spaced a second apart.
 */

export interface ServiceFetchOptions {
  /**
   * The places on this machine a service may be at, reached over plain
   * `http` too (`NOVI_SYNC_LOOPBACK_HTTP`, for a stand-in on the same
   * machine): none when absent. Other private addresses still need the
   * operator's host rules.
   */
  loopbackHttp?: LoopbackHttp | undefined;
  /** The longest one request may take, in milliseconds; 2 minutes when absent. */
  timeoutMs?: number | undefined;
  /** The longest a sync waits in place for the service, in milliseconds; 1 minute when absent. */
  maxWaitMs?: number | undefined;
  /** Told of every request sent, for the sync's record. */
  onRequest?: (() => void) | undefined;
  /** Waiting, for tests. */
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  /** The clock, for tests: epoch milliseconds. */
  now?: (() => number) | undefined;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_WAIT_MS = 60_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** Sends of one request that the service refused for its allowance, at most. */
const MAX_SENDS = 4;

/** Waits `ms`, ending early with the signal's reason when it aborts. */
export function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Seconds a `Retry-After` header asks for (a number of seconds, or an HTTP
 * date); null when there is none or it cannot be read.
 */
export function retryAfterSeconds(value: string | undefined, now: number): number | null {
  if (value === undefined) return null;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, (at - now) / 1000);
}

/** The fetch a kind's connection is given (`SyncedContext`), over `context`'s host rules. */
export function createServiceFetch(
  context: Pick<ConnectContext, "resolveHost">,
  options: ServiceFetchOptions = {},
): SyncedContext["fetch"] {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const sleep = options.sleep ?? sleepFor;
  const now = options.now ?? Date.now;
  /** Not before this time (epoch milliseconds): the service asked to wait. */
  let notBefore = 0;
  /** Who asked to wait, for the message when the wait is too long. */
  let waitAskedBy = "";

  const waitTurn = async (host: string, signal: AbortSignal) => {
    const wait = notBefore - now();
    if (wait <= 0) return;
    if (wait > maxWaitMs) {
      throw throttled(
        wait / 1000,
        `${waitAskedBy || host} asked Novi to wait ${Math.ceil(wait / 1000)} seconds before its next request. The sync goes on after that.`,
      );
    }
    await sleep(wait, signal);
  };

  return async (target, request) => {
    const prepared = await prepareOutbound(
      target,
      {
        caller: SERVICE_CALLER,
        resolveHost: context.resolveHost,
        loopbackHttp: options.loopbackHttp ?? [],
      },
      request.signal,
    ).catch((error: unknown) => {
      throw serviceError(error, request.signal);
    });
    const { host } = prepared;
    let backoff = 5_000;
    let waited = 0;
    for (let send = 1; ; send++) {
      await waitTurn(host, request.signal);
      options.onRequest?.();
      const response = await sendOnce(prepared, request, timeoutMs);
      // A wait the service names is held to a day, as every wait is (`waitSeconds`).
      const named = retryAfterSeconds(response.headers["retry-after"], now());
      const asked = named === null ? null : waitSeconds(named);
      if (asked !== null) {
        notBefore = Math.max(notBefore, now() + asked * 1000);
        waitAskedBy = host;
      }
      const limit = Number(response.headers["x-ratelimit-limit"]);
      const remaining = Number(response.headers["x-ratelimit-remaining"]);
      if (limit > 0 && Number.isFinite(remaining) && remaining < limit / 10) {
        notBefore = Math.max(notBefore, now() + 1_000);
      }
      const why =
        response.status === 429
          ? "allowance"
          : response.status === 503
            ? "busy"
            : (request.waitFor?.(response) ?? null);
      if (why === null) return response;
      // Refused for the service's allowance, or it is overloaded: send again after the wait.
      const wait = asked !== null ? asked * 1000 : backoff;
      backoff *= 2;
      if (send >= MAX_SENDS || waited + wait > maxWaitMs) {
        throw throttled(
          wait / 1000,
          why === "allowance"
            ? `${host} refused Novi's requests for now: the account has used its allowance. The sync goes on once ${host} allows it again.`
            : `${host} is busy and asked Novi to come back later. The sync goes on after a wait.`,
        );
      }
      waited += wait;
      notBefore = Math.max(notBefore, now() + wait);
      waitAskedBy = host;
    }
  };
}

/** What an `OutboundError` is to a sync: a `NoviError` in the same words. */
function serviceError(error: unknown, signal: AbortSignal): unknown {
  if (!(error instanceof OutboundError)) return error;
  if (error.problem === "stopped") {
    return isNoviError(signal.reason)
      ? signal.reason
      : new NoviError("query-cancelled", "The sync was stopped.");
  }
  return new NoviError(
    error.problem === "refused" ? "forbidden" : "datasource-unavailable",
    error.message,
  );
}

/**
 * An answer's body as text. A refusal's is a message, kept as an engine's
 * is (`engineText`): its head, and how long it was.
 */
function answerText(status: number, body: Buffer): string {
  if (status < 400) return body.toString("utf8");
  const head = new MessageHead();
  head.add(body);
  return engineText(head.text(), [], head.bytes);
}

/** Sends one request to the checked address and reads its answer within the limits. */
async function sendOnce(
  prepared: Awaited<ReturnType<typeof prepareOutbound>>,
  init: ServiceRequest,
  timeoutMs: number,
): Promise<ServiceResponse> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(init.headers ?? {})) headers[key.toLowerCase()] = value;
  try {
    const answer = await sendOutbound(
      prepared,
      {
        method: init.method ?? "GET",
        headers,
        body: init.body === undefined ? null : Buffer.from(init.body, "utf8"),
        signal: init.signal,
        timeoutMs,
        maxBytes: init.maxBytes ?? DEFAULT_MAX_BYTES,
      },
      SERVICE_CALLER,
    );
    const out: Record<string, string> = {};
    for (const [key, values] of Object.entries(answer.headers)) out[key] = values.join(", ");
    return { status: answer.status, headers: out, text: answerText(answer.status, answer.body) };
  } catch (error) {
    throw serviceError(error, init.signal);
  }
}
