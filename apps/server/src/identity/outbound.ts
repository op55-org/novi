import {
  createConnectContext,
  type HostLookup,
  isLoopbackName,
  OutboundError,
  prepareOutbound,
  SIGN_IN_CALLER,
  sendOutbound,
} from "@novi/connectors";

export { OutboundError, type OutboundProblem, outboundCause } from "@novi/connectors";

/**
 * Requests a sign-in provider's server makes to the provider (its
 * published settings, keys, tokens, and what it says of the person), sent
 * through the outbound module every outbound request uses
 * (`packages/connectors/src/outbound.ts`) as a sign-in provider's
 * (`SIGN_IN_CALLER`): held to the operator's host rules exactly as a data
 * source's connections are, to the address that was checked, with a time
 * limit and a size limit, and following no redirect. Plain `http` is
 * refused unless the operator allows it for this machine and the host is
 * `localhost` or a loopback address as written.
 */

export interface OutboundOptions {
  /** `NOVI_ALLOWED_HOSTS`: empty for any host but those Novi never reaches. */
  allowedHosts: readonly string[];
  /** Whether plain `http` is allowed to `localhost` or a loopback address (`NOVI_SIGN_IN_LOOPBACK_HTTP`). */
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

/** Whether a host as written in a URL names this machine: `localhost` or a loopback address. */
export function namesLoopback(hostname: string): boolean {
  return isLoopbackName(hostname);
}

/** Requests held to the host rules, limits, and protocols of `options`. */
export function createOutbound(options: OutboundOptions): Outbound {
  const context = createConnectContext({
    allowedHosts: options.allowedHosts,
    ...(options.lookup ? { lookup: options.lookup } : {}),
  });
  const rules = {
    caller: SIGN_IN_CALLER,
    resolveHost: context.resolveHost,
    loopbackHttp: options.loopbackHttp ? ("any" as const) : [],
  };

  return {
    async fetch(target, init = {}) {
      const prepared = await prepareOutbound(target, rules, init.signal);
      let answer: Awaited<ReturnType<typeof sendOutbound>>;
      try {
        answer = await sendOutbound(
          prepared,
          {
            method: init.method ?? "GET",
            headers: headersOf(init),
            body: bodyOf(init),
            signal: init.signal ?? null,
            timeoutMs: options.timeoutMs,
            maxBytes: options.maxBytes,
          },
          SIGN_IN_CALLER,
        );
      } catch (error) {
        // A stop is the sign-in's own time running out.
        if (error instanceof OutboundError && error.problem === "stopped") {
          throw new OutboundError(
            "timeout",
            prepared.host,
            `${prepared.host} did not answer in time.`,
          );
        }
        throw error;
      }
      const headers = new Headers();
      for (const [key, values] of Object.entries(answer.headers)) {
        for (const value of values) headers.append(key, value);
      }
      try {
        return new Response(answer.status === 204 || answer.status === 304 ? null : answer.body, {
          status: answer.status,
          headers,
        });
      } catch {
        throw new OutboundError(
          "unreachable",
          prepared.host,
          `${prepared.host} sent an answer Novi cannot read.`,
        );
      }
    },
    async reach(target) {
      await prepareOutbound(target, rules);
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
