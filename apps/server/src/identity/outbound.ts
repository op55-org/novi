import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { createConnectContext, type HostLookup } from "@novi/connectors";
import { isNoviError } from "@novi/core";

/**
 * Requests a sign-in provider's server makes to the provider (its
 * published settings, keys, tokens, and what it says of the person), held
 * to the operator's host rules exactly as a data source's connections are:
 * the host is resolved and checked by the same rules (`NOVI_ALLOWED_HOSTS`,
 * and the addresses Novi never reaches), and the request goes to the
 * address that was checked, so a second lookup cannot lead elsewhere. TLS
 * still checks the certificate against the host's name.
 *
 * Each request has a time limit and a size limit, and follows no redirect.
 * Plain `http` is refused unless the operator allows it for a loopback
 * address and the host is one.
 */

/** Why a request to a provider did not get an answer, in Novi's terms. */
export type OutboundProblem =
  /** The operator's host rules refuse the host. */
  | "refused"
  /** `http` where only `https` is allowed. */
  | "insecure"
  /** The host could not be found, or did not answer. */
  | "unreachable"
  /** It took longer than the time limit. */
  | "timeout"
  /** The answer was larger than the size limit. */
  | "too-large"
  /** It answered with a redirect, which is not followed. */
  | "redirect";

/**
 * A request to a provider that did not get an answer. Its message is
 * Novi's, written for an administrator; it holds the host's name and
 * nothing the provider sent.
 */
export class OutboundError extends Error {
  readonly problem: OutboundProblem;
  readonly host: string;
  constructor(problem: OutboundProblem, host: string, message: string) {
    super(message);
    this.name = "OutboundError";
    this.problem = problem;
    this.host = host;
  }
}

/** The first `OutboundError` an error was caused by, if any. */
export function outboundCause(error: unknown): OutboundError | null {
  for (let current = error, depth = 0; depth < 8; depth++) {
    if (current instanceof OutboundError) return current;
    if (typeof current !== "object" || current === null || !("cause" in current)) return null;
    current = current.cause;
  }
  return null;
}

export interface OutboundOptions {
  /** `NOVI_ALLOWED_HOSTS`: empty for any host but those Novi never reaches. */
  allowedHosts: readonly string[];
  /** Whether plain `http` is allowed to a loopback address (`NOVI_SIGN_IN_LOOPBACK_HTTP`). */
  loopbackHttp: boolean;
  /** The longest one request may take, in milliseconds. */
  timeoutMs: number;
  /** The most bytes an answer may hold. */
  maxBytes: number;
  /** Name resolution, for tests; the system's when absent. */
  lookup?: HostLookup;
}

/** What `fetch` takes here: what `openid-client` passes to a custom fetch. */
export interface OutboundInit {
  method?: string;
  headers?: Record<string, string> | Headers;
  body?: string | URLSearchParams | Uint8Array | ArrayBuffer | null | undefined;
  signal?: AbortSignal | null | undefined;
}

export type OutboundFetch = (url: string, init?: OutboundInit) => Promise<Response>;

/** Requests held to the host rules, and the check alone. */
export interface Outbound {
  fetch: OutboundFetch;
  /**
   * Throws the `OutboundError` a request to `url` would meet before it is
   * sent (a refused host, plain http), sending nothing.
   */
  reach(url: string): Promise<void>;
}

/** Whether an address (as the host rules format it) is a loopback address. */
export function isLoopback(address: string): boolean {
  return /^127\./.test(address) || address === "0:0:0:0:0:0:0:1" || address === "::1";
}

/** Whether a host as written in a URL names this machine: `localhost` or a loopback literal. */
export function namesLoopback(hostname: string): boolean {
  const name = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return name === "localhost" || name.endsWith(".localhost") || isLoopback(name);
}

/** Requests held to the host rules, limits, and protocols of `options`. */
export function createOutbound(options: OutboundOptions): Outbound {
  const context = createConnectContext({
    allowedHosts: options.allowedHosts,
    ...(options.lookup ? { lookup: options.lookup } : {}),
  });

  /** The URL, its host, and the address checked for it; throws what refuses it. */
  const prepare = async (target: string) => {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new OutboundError("unreachable", target, "This is not an address Novi can open.");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new OutboundError("insecure", host, `Novi reaches sign-in providers over https only.`);
    }
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    let checked: { address: string; family: 4 | 6 };
    try {
      checked = await context.resolveHost(host, port);
    } catch (error) {
      if (isNoviError(error) && error.code === "forbidden") {
        throw new OutboundError(
          "refused",
          host,
          `This server's operator does not let Novi reach ${host}. They can add it to NOVI_ALLOWED_HOSTS.`,
        );
      }
      throw new OutboundError(
        "unreachable",
        host,
        `Novi could not find the host ${host}. Check the address, and that Novi's server can look it up.`,
      );
    }
    if (url.protocol === "http:" && !(options.loopbackHttp && isLoopback(checked.address))) {
      throw new OutboundError(
        "insecure",
        host,
        `Novi reaches sign-in providers over https only. Use the https address of ${host}.`,
      );
    }
    return { url, host, checked };
  };

  return {
    async fetch(target, init = {}) {
      const { url, host, checked } = await prepare(target);
      return send(url, host, checked, init, options);
    },
    async reach(target) {
      await prepare(target);
    },
  };
}

function headersOf(init: OutboundInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (init.headers instanceof Headers) {
    init.headers.forEach((value, key) => {
      out[key] = value;
    });
  } else if (init.headers) {
    for (const [key, value] of Object.entries(init.headers)) out[key.toLowerCase()] = value;
  }
  // Answers are read as they are sent; a compressed one would need decoding.
  out["accept-encoding"] = "identity";
  return out;
}

function bodyOf(init: OutboundInit): Buffer | null {
  const body = init.body;
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

function send(
  url: URL,
  host: string,
  checked: { address: string; family: 4 | 6 },
  init: OutboundInit,
  options: OutboundOptions,
): Promise<Response> {
  const body = bodyOf(init);
  const headers = headersOf(init);
  if (body !== null) headers["content-length"] = String(body.length);
  // The address that was checked, whatever the name resolves to now.
  const lookup: LookupFunction = (_name, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [checked]);
    else callback(null, checked.address, checked.family);
  };
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (error: OutboundError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", onAbort);
      outgoing.destroy();
      reject(error);
    };
    const timer = setTimeout(
      () =>
        fail(
          new OutboundError(
            "timeout",
            host,
            `${host} did not answer within ${Math.round(options.timeoutMs / 1000)} seconds.`,
          ),
        ),
      options.timeoutMs,
    );
    const onAbort = () =>
      fail(new OutboundError("timeout", host, `${host} did not answer in time.`));
    init.signal?.addEventListener("abort", onAbort, { once: true });

    const outgoing = request(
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
            new OutboundError(
              "redirect",
              host,
              `${host} answered with a redirect to another address, which Novi does not follow. Check the address.`,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > options.maxBytes) {
            fail(
              new OutboundError(
                "too-large",
                host,
                `${host} sent more than Novi reads of a sign-in provider's answer (${Math.round(options.maxBytes / 1024)} KB).`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        incoming.on("error", () =>
          fail(new OutboundError("unreachable", host, `The connection to ${host} broke.`)),
        );
        incoming.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          init.signal?.removeEventListener("abort", onAbort);
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (value === undefined) continue;
            for (const each of Array.isArray(value) ? value : [value]) {
              responseHeaders.append(key, each);
            }
          }
          try {
            resolve(
              new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), {
                status,
                headers: responseHeaders,
              }),
            );
          } catch {
            reject(
              new OutboundError("unreachable", host, `${host} sent an answer Novi cannot read.`),
            );
          }
        });
      },
    );
    outgoing.on("error", () =>
      fail(
        new OutboundError(
          "unreachable",
          host,
          `Novi could not connect to ${host}. Check the address, and that Novi's server may reach it.`,
        ),
      ),
    );
    if (body !== null) outgoing.write(body);
    outgoing.end();
  });
}
