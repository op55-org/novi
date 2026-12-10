import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { createGunzip } from "node:zlib";
import { isNoviError, NoviError } from "@novi/core";
import type { ConnectContext } from "../types.ts";
import { throttled } from "./errors.ts";
import type { ServiceRequest, ServiceResponse, SyncedContext } from "./types.ts";

/**
 * Requests a synced source makes to its service, held to the rules every
 * data source's connections are: the host is resolved and checked by the
 * operator's rules (`ConnectContext.resolveHost`), and the request goes to
 * the address that was checked, so a second lookup cannot lead elsewhere;
 * TLS still checks the certificate against the host's name. A service is
 * reached on a private network only where the operator names it.
 *
 * - `https` only; plain `http` to a loopback address only where the
 *   operator allows it (a stand-in on the same machine, for trying).
 * - No redirect is followed: an answer that sends Novi elsewhere fails.
 * - A time limit per request, and a bound on the body as received and as
 *   decompressed.
 * - The service's requests to wait are honored. A `Retry-After` on any
 *   answer delays the next request by that much; a `429` or `503` is sent
 *   again after its `Retry-After` (or 5, 10, 20 seconds without one), up to
 *   `maxWaitMs` of waiting for one request; a longer wait is thrown as
 *   `throttled`, which stops the sync until then. When the service says
 *   little of its allowance remains (`X-RateLimit-Remaining` under a tenth
 *   of `X-RateLimit-Limit`), requests are spaced a second apart.
 */

export interface ServiceFetchOptions {
  /**
   * A service at a loopback address may be reached, over plain `http` too
   * (the operator's choice, for a stand-in on the same machine). Other
   * private addresses still need the operator's host rules.
   */
  loopbackHttp?: boolean | undefined;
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
function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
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

/** Whether an address (as the host rules format it) is a loopback address. */
function isLoopback(address: string): boolean {
  return /^127\./.test(address) || address === "0:0:0:0:0:0:0:1" || address === "::1";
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
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new NoviError("datasource-unavailable", "This is not an address Novi can open.");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new NoviError("datasource-unavailable", "Novi reaches services over https only.");
    }
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    // A loopback name, where the operator allows a service on this machine.
    const loopback = options.loopbackHttp === true && (host === "localhost" || isLoopback(host));
    const checked = await context.resolveHost(host, port, { privateAllowed: loopback });
    if (loopback && !isLoopback(checked.address)) {
      throw new NoviError(
        "forbidden",
        `${host} does not lead to this machine, so Novi does not reach it as a service on a private network.`,
      );
    }
    if (url.protocol === "http:" && !(options.loopbackHttp && isLoopback(checked.address))) {
      throw new NoviError(
        "datasource-unavailable",
        `Novi reaches services over https only. Use the https address of ${host}.`,
      );
    }
    let backoff = 5_000;
    let waited = 0;
    for (let send = 1; ; send++) {
      await waitTurn(host, request.signal);
      options.onRequest?.();
      const response = await sendOnce(url, host, checked, request, timeoutMs);
      const asked = retryAfterSeconds(response.headers["retry-after"], now());
      if (asked !== null) {
        notBefore = Math.max(notBefore, now() + asked * 1000);
        waitAskedBy = host;
      }
      const limit = Number(response.headers["x-ratelimit-limit"]);
      const remaining = Number(response.headers["x-ratelimit-remaining"]);
      if (limit > 0 && Number.isFinite(remaining) && remaining < limit / 10) {
        notBefore = Math.max(notBefore, now() + 1_000);
      }
      if (response.status !== 429 && response.status !== 503) return response;
      // Refused for the service's allowance, or it is overloaded: send again after the wait.
      const wait = asked !== null ? asked * 1000 : backoff;
      backoff *= 2;
      if (send >= MAX_SENDS || waited + wait > maxWaitMs) {
        throw throttled(
          wait / 1000,
          response.status === 429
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

/** Sends one request to the checked address and reads its answer within the limits. */
function sendOnce(
  url: URL,
  host: string,
  checked: { address: string; family: 4 | 6 },
  init: ServiceRequest,
  timeoutMs: number,
): Promise<ServiceResponse> {
  const maxBytes = init.maxBytes ?? DEFAULT_MAX_BYTES;
  const body = init.body === undefined ? null : Buffer.from(init.body, "utf8");
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(init.headers ?? {})) headers[key.toLowerCase()] = value;
  headers["accept-encoding"] = "gzip";
  if (body !== null) headers["content-length"] = String(body.length);
  // The address that was checked, whatever the name resolves to now.
  const lookup: LookupFunction = (_name, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [checked]);
    else callback(null, checked.address, checked.family);
  };
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise<ServiceResponse>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      init.signal.removeEventListener("abort", onAbort);
      outgoing.destroy();
      reject(error);
    };
    const timer = setTimeout(
      () =>
        fail(
          new NoviError(
            "datasource-unavailable",
            `${host} did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
          ),
        ),
      timeoutMs,
    );
    const onAbort = () =>
      fail(
        isNoviError(init.signal.reason)
          ? init.signal.reason
          : new NoviError("query-cancelled", "The sync was stopped."),
      );
    if (init.signal.aborted) {
      queueMicrotask(onAbort);
    } else {
      init.signal.addEventListener("abort", onAbort, { once: true });
    }

    const outgoing = send(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port === "" ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        headers,
        lookup,
        // No agent: each request connects anew to the address checked for it.
        agent: false,
      },
      (incoming: IncomingMessage) => {
        const status = incoming.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          incoming.resume();
          fail(
            new NoviError(
              "datasource-unavailable",
              `${host} answered with a redirect to another address, which Novi does not follow. Check the address, and that the credentials are accepted there.`,
            ),
          );
          return;
        }
        const encoding = String(incoming.headers["content-encoding"] ?? "").toLowerCase();
        const stream = encoding === "gzip" ? incoming.pipe(createGunzip()) : incoming;
        const chunks: Buffer[] = [];
        let size = 0;
        const tooLarge = () =>
          fail(
            new NoviError(
              "datasource-unavailable",
              `${host} sent an answer larger than Novi reads at once (${Math.round(maxBytes / (1024 * 1024))} MB).`,
            ),
          );
        let received = 0;
        incoming.on("data", (chunk: Buffer) => {
          // What arrives is bounded too, before it is decompressed.
          received += chunk.length;
          if (received > maxBytes) tooLarge();
        });
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            tooLarge();
            return;
          }
          chunks.push(chunk);
        });
        stream.on("error", () =>
          fail(
            new NoviError("datasource-unavailable", `The connection to ${host} broke. Sync again.`),
          ),
        );
        stream.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          init.signal.removeEventListener("abort", onAbort);
          const out: Record<string, string> = {};
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (value === undefined) continue;
            out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
          }
          resolve({ status, headers: out, text: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    outgoing.on("error", (error: NodeJS.ErrnoException) => {
      const certificate =
        typeof error.code === "string" &&
        /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(error.code);
      fail(
        new NoviError(
          "datasource-unavailable",
          certificate
            ? `Novi could not verify ${host}'s certificate. Check the address; a server signed by its own authority needs that authority trusted by Novi's server.`
            : `Novi could not connect to ${host}. Check the address, and that Novi's server may reach it.`,
        ),
      );
    });
    if (body !== null) outgoing.write(body);
    outgoing.end();
  });
}
