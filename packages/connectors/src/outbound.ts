import { type ClientRequest, request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { createConnection, type LookupFunction, type Socket } from "node:net";
import { rootCertificates } from "node:tls";
import { createGunzip } from "node:zlib";
import { isNoviError } from "@novi/core";
import { formatAddress, parseAddress, unwrapAddress } from "./addresses.ts";
import type { ConnectContext } from "./types.ts";

/**
 * Requests Novi's server sends to a service over HTTP: a sign-in provider
 * (its settings, keys, tokens), a synced source's service, and the storage
 * a data source's service gives links to. Every such request goes through
 * here, held to the operator's host rules exactly as
 * a data source's connections are: the host is resolved and checked once
 * (`ConnectContext.resolveHost`), and the request goes to the address that
 * was checked, so a second lookup cannot lead elsewhere; TLS still checks
 * the certificate against the host's name. No redirect is followed; each
 * request has a time limit and a bound on its answer.
 *
 * What each caller may reach is stated here and nowhere else:
 *
 * | Caller | Reaches by default | The operator adds | Plain `http` | Compressed answers | The service's waits |
 * | --- | --- | --- | --- | --- | --- |
 * | Sign-in providers (`SIGN_IN_CALLER`) | Any host but those Novi never reaches, private networks included (a provider is often internal) | `NOVI_ALLOWED_HOSTS` narrows it to its list | To `localhost` or a loopback address, any port, with `NOVI_SIGN_IN_LOOPBACK_HTTP=true` | Not asked for | Not honoured |
 * | Synced sources' services (`SERVICE_CALLER`) | Public addresses | Private hosts and networks named in `NOVI_ALLOWED_HOSTS`; the loopback addresses and ports named in `NOVI_SYNC_LOOPBACK_HTTP` | To the loopback addresses and ports named in `NOVI_SYNC_LOOPBACK_HTTP` | gzip, bounded after decompressing too | Honoured (`createServiceFetch`) |
 * | The storage a data source's service leaves results in (`STORAGE_CALLER`) | Public addresses | Private hosts and networks named in `NOVI_ALLOWED_HOSTS` | Nowhere | Not asked for | Not honoured |
 *
 * For every caller, this machine is reached only by a loopback address or
 * `localhost` as written: a name that resolves to a loopback address is
 * refused, so no DNS record can turn a request toward the server's own
 * ports. A refusal names the host as given, never the address a name
 * resolved to.
 */

/** Who sends requests out, and the rules that differ between them. */
export interface OutboundCaller {
  /** What is reached, in an administrator's words: "sign-in providers", "services". */
  reaching: string;
  /** Whether a private network address is reached without the operator naming it in `NOVI_ALLOWED_HOSTS`. */
  privateByDefault: boolean;
  /** Whether answers may come gzip-compressed; the bound holds before and after decompressing. */
  decompress: boolean;
  /** Whether the service's requests to wait are honoured (by `createServiceFetch`, above this module). */
  honorsWaits: boolean;
}

/** A sign-in provider's server. */
export const SIGN_IN_CALLER: OutboundCaller = {
  reaching: "sign-in providers",
  privateByDefault: true,
  decompress: false,
  honorsWaits: false,
};

/** A synced source's service. */
export const SERVICE_CALLER: OutboundCaller = {
  reaching: "services",
  privateByDefault: false,
  decompress: true,
  honorsWaits: true,
};

/**
 * The storage a data source's service leaves large results in and gives
 * links to: hosts the service names, not the administrator, so a private
 * one is reached only where the operator names it.
 */
export const STORAGE_CALLER: OutboundCaller = {
  reaching: "the storage a data source's results arrive by",
  privateByDefault: false,
  decompress: false,
  honorsWaits: false,
};

/**
 * A place on this machine the operator opens to plain `http`: `localhost`
 * or a loopback address (as a URL writes it, without brackets), and a port.
 */
export interface LoopbackPlace {
  host: string;
  port: number;
}

/**
 * Where plain `http` may go: every port of `localhost` and the loopback
 * addresses (`"any"`), or only the places listed. Nowhere when empty.
 */
export type LoopbackHttp = "any" | readonly LoopbackPlace[];

/**
 * A host as loopback places are compared: read as a URL reads it (`127.1`
 * is `127.0.0.1`, `[0:0:0:0:0:0:0:1]` is `[::1]`), and an address then as
 * the one Novi connects to (`::ffff:127.0.0.1` is `127.0.0.1`). The
 * operator's list and a request's address are both read this way, so a
 * place matches every way of writing it.
 */
function placeHost(hostname: string): string {
  const name = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const bytes = parseAddress(name);
  return bytes === null ? name : formatAddress(unwrapAddress(bytes));
}

/**
 * Reads a list of loopback places (`NOVI_SYNC_LOOPBACK_HTTP`):
 * `127.0.0.1:3241, localhost:8080, [::1]:9000`, separated by commas.
 * Throws an `Error` saying which entry it cannot read.
 */
export function parseLoopbackPlaces(text: string): LoopbackPlace[] {
  const places: LoopbackPlace[] = [];
  for (const entry of text.split(",").map((each) => each.trim())) {
    if (entry === "") continue;
    const found = /^(\[[^\]]+\]|[^:[\]/@?#\\]+):(\d{1,5})$/.exec(entry);
    let host = "";
    try {
      host = found?.[1] ? new URL(`http://${found[1]}/`).hostname.replace(/^\[|\]$/g, "") : "";
    } catch {
      // Not a host a URL can hold: refused below.
    }
    const port = Number(found?.[2]);
    if (!isLoopbackName(host) || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(
        `"${entry}" is not a loopback address or localhost with a port, such as 127.0.0.1:3241.`,
      );
    }
    places.push({ host, port });
  }
  return places;
}

/** Whether an address as text is a loopback address (127/8, ::1, or 127/8 mapped into IPv6). */
export function isLoopbackAddress(address: string): boolean {
  const bytes = parseAddress(address.replace(/^\[|\]$/g, ""));
  if (bytes === null) return false;
  const plain = unwrapAddress(bytes);
  return plain.length === 4
    ? plain[0] === 127
    : plain.every((byte, index) => byte === (index === 15 ? 1 : 0));
}

/** Whether a host as written names this machine: `localhost` or a loopback address. */
export function isLoopbackName(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  return name === "localhost" || isLoopbackAddress(name);
}

/** Why a request did not get an answer, in Novi's terms. */
export type OutboundProblem =
  /** The operator's host rules refuse the host. */
  | "refused"
  /** `http` where only `https` is allowed. */
  | "insecure"
  /** The host could not be found or reached, the connection broke, or its certificate was not trusted. */
  | "unreachable"
  /** It took longer than the time limit. */
  | "timeout"
  /** The answer was larger than the bound. */
  | "too-large"
  /** It answered with a redirect, which is not followed. */
  | "redirect"
  /** The request's signal aborted it. */
  | "stopped";

/**
 * A request that did not get an answer. Its message is Novi's, written for
 * an administrator: it names the host as given and nothing the service sent.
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

/** What a caller's requests are held to. */
export interface OutboundRules {
  caller: OutboundCaller;
  /** The operator's host rules (`NOVI_ALLOWED_HOSTS`), as every connection's. */
  resolveHost: ConnectContext["resolveHost"];
  /** Where plain `http` may go on this machine. */
  loopbackHttp: LoopbackHttp;
}

/** A request's target, resolved and checked: send it with `sendOutbound`. */
export interface OutboundTarget {
  url: URL;
  /** The host as given, for messages. */
  host: string;
  /** The address that was checked; the request goes there and nowhere else. */
  checked: { address: string; family: 4 | 6 };
}

/**
 * Resolves and checks `target` against `rules`, sending nothing. Throws
 * the `OutboundError` that refuses it: a host the rules refuse, plain
 * `http` where it may not go, a name that leads to this machine.
 */
export async function prepareOutbound(
  target: string,
  rules: OutboundRules,
  signal?: AbortSignal | null,
): Promise<OutboundTarget> {
  const { caller } = rules;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new OutboundError("unreachable", target, "This is not an address Novi can open.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new OutboundError("insecure", host, `Novi reaches ${caller.reaching} over https only.`);
  }
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  const onThisMachine = isLoopbackName(host);
  const opened =
    onThisMachine &&
    (rules.loopbackHttp === "any" ||
      rules.loopbackHttp.some(
        (place) => place.port === port && placeHost(place.host) === placeHost(host),
      ));
  const checked = await checkedAddress(host, port, rules, opened, signal);
  if (url.protocol === "http:" && !opened) {
    throw new OutboundError(
      "insecure",
      host,
      `Novi reaches ${caller.reaching} over https only. Use the https address of ${host}.`,
    );
  }
  return { url, host, checked };
}

/** One request to send to a checked target. */
export interface OutboundSend {
  method?: string | undefined;
  /** Header names in lower case. */
  headers?: Readonly<Record<string, string>> | undefined;
  body?: Buffer | null | undefined;
  signal?: AbortSignal | null | undefined;
  /** The longest the whole answer may take, in milliseconds. */
  timeoutMs: number;
  /** The most bytes the answer may hold, as received and as decompressed. */
  maxBytes: number;
  /** An authority to trust beside those Node trusts (PEM), for a certificate one of its own signed. */
  ca?: string | undefined;
}

/** An answer: its status, headers (names in lower case, each with its values), and body. */
export interface OutboundAnswer {
  status: number;
  headers: Record<string, string[]>;
  body: Buffer;
}

const megabytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${Math.round(bytes / (1024 * 1024))} MB`
    : `${Math.round(bytes / 1024)} KB`;

/**
 * Sends one request to the address `prepareOutbound` checked and reads its
 * answer within the limits. A redirect, an answer past the bound, a broken
 * connection (a compressed answer cut off included), the time limit, and
 * the signal each end it with an `OutboundError`.
 */
export function sendOutbound(
  target: OutboundTarget,
  send: OutboundSend,
  caller: OutboundCaller,
): Promise<OutboundAnswer> {
  const { host } = target;
  const signal = send.signal ?? null;

  if (signal?.aborted)
    return Promise.reject(new OutboundError("stopped", host, "The request was stopped."));
  return new Promise<OutboundAnswer>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: OutboundError) => {
      if (settled) return;
      finish();
      outgoing.destroy();
      reject(error);
    };
    const timer = setTimeout(
      () =>
        fail(
          new OutboundError(
            "timeout",
            host,
            `${host} did not answer within ${Math.round(send.timeoutMs / 1000)} seconds.`,
          ),
        ),
      send.timeoutMs,
    );
    const onAbort = () => fail(new OutboundError("stopped", host, "The request was stopped."));
    signal?.addEventListener("abort", onAbort, { once: true });
    const broke = () =>
      fail(new OutboundError("unreachable", host, `The connection to ${host} broke.`));

    const outgoing = launch(
      target,
      send,
      caller.decompress ? "gzip" : "identity",
      (incoming) => {
        const tooLarge = () =>
          fail(
            new OutboundError(
              "too-large",
              host,
              `${host} sent more than Novi reads of one answer (${megabytes(send.maxBytes)}).`,
            ),
          );
        const encoding = String(incoming.headers["content-encoding"] ?? "").toLowerCase();
        const stream =
          caller.decompress && encoding === "gzip" ? incoming.pipe(createGunzip()) : incoming;
        // What arrives is bounded too, before it is decompressed.
        let received = 0;
        incoming.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > send.maxBytes) tooLarge();
        });
        // A connection that ends before the answer does: piping does not pass it on to the decompressor.
        incoming.on("error", broke);
        incoming.on("close", () => {
          if (!incoming.complete) broke();
        });
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > send.maxBytes) {
            tooLarge();
            return;
          }
          chunks.push(chunk);
        });
        stream.on("error", broke);
        stream.on("end", () => {
          if (settled) return;
          finish();
          resolve({ ...headOf(incoming), body: Buffer.concat(chunks) });
        });
      },
      fail,
    );
  });
}

/** An answer read as it arrives: its status and headers, and its body as the service sends it. */
export interface OutboundStream extends Omit<OutboundAnswer, "body"> {
  /**
   * What the reader has not read waits at the service, so the reader
   * bounds what is held; destroying it closes the connection. It fails if
   * the connection breaks before its end.
   */
  body: IncomingMessage;
}

/**
 * Sends one request to the address `prepareOutbound` checked and resolves
 * once its answer begins, for an answer too large to hold whole. A
 * redirect, a connection that fails, and an answer that does not begin
 * within the time limit each reject with an `OutboundError`; the signal
 * ends the request, and the body's reading after it.
 */
export function openOutbound(
  target: OutboundTarget,
  send: Omit<OutboundSend, "maxBytes">,
): Promise<OutboundStream> {
  const { host } = target;
  const signal = send.signal ?? null;
  const stopped = () => new OutboundError("stopped", host, "The request was stopped.");
  if (signal?.aborted) return Promise.reject(stopped());
  return new Promise<OutboundStream>((resolve, reject) => {
    let body: IncomingMessage | undefined;
    const off = () => signal?.removeEventListener("abort", onAbort);
    const end = (error: OutboundError) => {
      clearTimeout(timer);
      off();
      if (body === undefined) outgoing.destroy();
      else body.destroy(error);
      reject(error);
    };
    const onAbort = () => end(stopped());
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () =>
        end(
          new OutboundError(
            "timeout",
            host,
            `${host} did not answer within ${Math.round(send.timeoutMs / 1000)} seconds.`,
          ),
        ),
      send.timeoutMs,
    );
    const outgoing = launch(
      target,
      send,
      "identity",
      (incoming) => {
        clearTimeout(timer);
        body = incoming;
        incoming.once("close", off);
        // Its reader sees an error as it reads; one nobody reads any more ends nothing else.
        incoming.on("error", () => undefined);
        resolve({ ...headOf(incoming), body: incoming });
      },
      end,
    );
  });
}

/** An answer's status, and its headers by names in lower case, each with its values. */
function headOf(incoming: IncomingMessage): Omit<OutboundAnswer, "body"> {
  const headers: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue;
    headers[key.toLowerCase()] = Array.isArray(value) ? value : [value];
  }
  return { status: incoming.statusCode ?? 0, headers };
}

/**
 * Sends a request to the address that was checked for it. `answered` is
 * given the answer once it begins; `fail` why there is none: a redirect,
 * which is not followed, or a connection that failed, which may be after
 * the answer began.
 */
function launch(
  target: OutboundTarget,
  send: Omit<OutboundSend, "maxBytes">,
  encoding: "gzip" | "identity",
  answered: (incoming: IncomingMessage) => void,
  fail: (error: OutboundError) => void,
): ClientRequest {
  const { url, host, checked } = target;
  const body = send.body ?? null;
  const headers: Record<string, string> = { ...send.headers, "accept-encoding": encoding };
  if (body !== null) headers["content-length"] = String(body.length);
  // The address that was checked, whatever the name resolves to now.
  const lookup: LookupFunction = (_name, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [checked]);
    else callback(null, checked.address, checked.family);
  };
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  const outgoing = request(
    {
      protocol: url.protocol,
      hostname: host,
      port: url.port === "" ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method: send.method ?? "GET",
      headers,
      lookup,
      // No agent: each request connects anew to the address checked for it.
      agent: false,
      ...(send.ca === undefined ? {} : { ca: [...rootCertificates, send.ca] }),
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
      answered(incoming);
    },
  );
  outgoing.on("error", (error: NodeJS.ErrnoException) => {
    const certificate =
      typeof error.code === "string" &&
      /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(error.code);
    fail(
      new OutboundError(
        "unreachable",
        host,
        certificate
          ? `Novi could not verify ${host}'s certificate. Check the address; a server signed by its own authority needs that authority trusted by Novi's server.`
          : `Novi could not connect to ${host}. Check the address, and that Novi's server may reach it.`,
      ),
    );
  });
  if (body !== null) outgoing.write(body);
  outgoing.end();
  return outgoing;
}

/** Resolve exactly once for HTTP and socket clients alike. */
async function checkedAddress(
  host: string,
  port: number,
  rules: OutboundRules,
  opened: boolean,
  signal?: AbortSignal | null,
  alternatives = false,
) {
  const { caller } = rules;
  const onThisMachine = isLoopbackName(host);
  let checked: Awaited<ReturnType<ConnectContext["resolveHost"]>>;
  const stopped = () => new OutboundError("stopped", host, "The request was stopped.");
  if (signal?.aborted) throw stopped();
  let stop = () => {};
  try {
    const resolving = rules.resolveHost(host, port, {
      privateAllowed: caller.privateByDefault || opened,
      alternatives,
    });
    // System name lookups cannot be cancelled. Stop waiting and discard a late address.
    checked = signal
      ? await new Promise((resolve, reject) => {
          stop = () => reject(stopped());
          signal.addEventListener("abort", stop, { once: true });
          if (signal.aborted) stop();
          resolving.then(resolve, reject);
        })
      : await resolving;
  } catch (error) {
    if (signal?.aborted) throw stopped();
    if (isNoviError(error) && error.code === "forbidden") {
      throw new OutboundError(
        "refused",
        host,
        caller.privateByDefault
          ? `This server's operator does not let Novi reach ${host}. They can add it to NOVI_ALLOWED_HOSTS.`
          : error.message,
      );
    }
    throw new OutboundError(
      "unreachable",
      host,
      isNoviError(error)
        ? error.message
        : `Novi could not find the host ${host}. Check the address, and that Novi's server can look it up.`,
    );
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  if (
    [checked, ...(checked.alternatives ?? [])].some(
      ({ address }) => isLoopbackAddress(address) !== onThisMachine,
    )
  ) {
    throw new OutboundError(
      "refused",
      host,
      onThisMachine
        ? `${host} does not lead to this machine, so Novi does not reach it as a service on this machine.`
        : `${host} leads to this machine, which Novi reaches only by a loopback address or localhost.`,
    );
  }

  return checked;
}

/**
 * Connect a protocol client to the checked address. The caller owns the
 * socket and supplies a deadline signal covering DNS through the last byte.
 * TLS clients must check the original host, even for a connection upgraded
 * after the protocol greeting.
 */
export async function outboundSocket(
  host: string,
  port: number,
  rules: Pick<OutboundRules, "caller" | "resolveHost">,
  signal: AbortSignal,
): Promise<Socket> {
  const checked = await checkedAddress(
    host,
    port,
    { ...rules, loopbackHttp: [] },
    false,
    signal,
    true,
  );
  let failure: unknown;
  for (const { address, family } of [checked, ...(checked.alternatives ?? [])]) {
    signal.throwIfAborted();
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = createConnection({ host: address, family, port, signal });
        socket.once("error", reject);
        socket.once("connect", () => resolve(socket));
      });
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}
