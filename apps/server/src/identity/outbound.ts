import {
  createConnectContext,
  type HostLookup,
  isLoopbackName,
  OutboundError,
  prepareOutbound,
  SIGN_IN_CALLER,
  sendOutbound,
} from "@novi/connectors";
import type { Services } from "../services.ts";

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
  /** The longest one request may take, from looking its host up to the end of its answer, in milliseconds. */
  timeoutMs: number;
  /** The most bytes an answer may hold. */
  maxBytes: number;
  /** Name resolution, for tests; the system's when absent. */
  lookup?: HostLookup;
}

/**
 * What `fetch` takes here: plain values, the same for every kind. A kind
 * whose library calls a fetch of its own translates in its folder.
 */
export interface OutboundInit {
  /** `GET` when absent. */
  method?: string;
  headers?: Readonly<Record<string, string>>;
  body?: string | Uint8Array | null;
  signal?: AbortSignal | null;
}

export type OutboundFetch = (url: string, init?: OutboundInit) => Promise<Response>;

/** Requests held to the host rules, and the check alone. */
export interface Outbound {
  fetch: OutboundFetch;
  /**
   * Throws the `OutboundError` a request to `url` would meet before it is
   * sent (a refused host, plain http, a name that cannot be looked up
   * within the limit), sending nothing.
   */
  reach(url: string): Promise<void>;
}

/** Whether a host as written in a URL names this machine: `localhost` or a loopback address. */
export function namesLoopback(hostname: string): boolean {
  return isLoopbackName(hostname);
}

/** The limits a kind sets on its own requests; the rest are the operator's. */
export type OutboundLimits = Pick<OutboundOptions, "timeoutMs" | "maxBytes" | "lookup">;

/** A kind's requests to a provider, held to this server's host rules and the kind's `limits`. */
export function outboundFor(services: Pick<Services, "config">, limits: OutboundLimits): Outbound {
  return createOutbound({
    allowedHosts: services.config.allowedHosts,
    loopbackHttp: services.config.signInLoopbackHttp,
    ...limits,
  });
}

/**
 * Whether a provider's address may be one: `https`, or plain `http` to
 * this machine as written where the operator allows it. An address a
 * browser is sent to is held to it as one Novi's server reads is.
 */
export function mayReach(services: Pick<Services, "config">, url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && services.config.signInLoopbackHttp && namesLoopback(url.hostname))
  );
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

  /**
   * Runs `work` with a signal that aborts at the time limit, or with
   * `stop`: one limit for all of it, since a name lookup has none of its
   * own. What it stops is told as a timeout.
   */
  async function limited<T>(
    stop: AbortSignal | null,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), options.timeoutMs);
    try {
      return await work(stop === null ? limit.signal : AbortSignal.any([stop, limit.signal]));
    } catch (error) {
      if (!(error instanceof OutboundError) || error.problem !== "stopped") throw error;
      const { host } = error;
      throw new OutboundError(
        "timeout",
        host,
        limit.signal.aborted
          ? `${host} did not answer within ${Math.round(options.timeoutMs / 1000)} seconds.`
          : // The sign-in's own time ran out.
            `${host} did not answer in time.`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    fetch: (target, init = {}) =>
      limited(init.signal ?? null, async (signal) => {
        const prepared = await prepareOutbound(target, rules, signal);
        const answer = await sendOutbound(
          prepared,
          {
            method: init.method ?? "GET",
            headers: lowerCased(init.headers ?? {}),
            body: bytesOf(init.body),
            signal,
            timeoutMs: options.timeoutMs,
            maxBytes: options.maxBytes,
          },
          SIGN_IN_CALLER,
        );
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
      }),
    reach: (target) =>
      limited(null, async (signal) => {
        await prepareOutbound(target, rules, signal);
      }),
  };
}

/** A body as the bytes sent; text as UTF-8. */
function bytesOf(body: OutboundInit["body"]): Buffer | null {
  if (body === undefined || body === null) return null;
  return typeof body === "string"
    ? Buffer.from(body, "utf8")
    : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

/** Headers with their names as Node sends and compares them. */
const lowerCased = (headers: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
