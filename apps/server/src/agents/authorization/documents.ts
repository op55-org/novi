import {
  APP_DOCUMENT_CALLER,
  createConnectContext,
  type HostLookup,
  type LoopbackPlace,
  OutboundError,
  prepareOutbound,
  sendOutbound,
} from "@novi/connectors";
import { NoviError } from "@novi/core";
import type { Clock } from "../../platform/clock.ts";
import type { Logger } from "../../platform/logger.ts";
import {
  type AppClaim,
  claimedName,
  readClaim,
  usableAddresses,
  wantsCodes,
  wantsRefresh,
} from "./metadata.ts";

/**
 * Apps identified by a document at an `https` address (OAuth Client ID
 * Metadata Document, which the 2025-11-25 and 2026-07-28 revisions name):
 * the address is the app's identifier, and what is read there says what it
 * is called and where people may be sent back to.
 *
 * The address is chosen by whoever asks, so reading it is held to what the
 * outbound module holds such requests to (`APP_DOCUMENT_CALLER`: public
 * addresses alone, the address that was checked, no redirect), to a few
 * seconds and a few kilobytes, and is counted by its caller before it is
 * sent. Whatever goes wrong is told in one way, so an answer says nothing
 * of what is at an address; the log says what it was.
 */

/** The longest an app's document may take to arrive. */
export const DOCUMENT_TIMEOUT_MS = 5_000;

/** The most bytes a document may hold: what the specification recommends (5 kilobytes). */
export const DOCUMENT_BYTES = 5 * 1024;

/** How long a document that says nothing of it is kept, and the bounds of what one may ask. */
const KEPT_MS = { usual: 5 * 60_000, least: 60_000, most: 60 * 60_000 };

/** Documents one server keeps at once. */
const KEPT_AT_ONCE = 200;

/** The longest address of a document. */
const MAX_DOCUMENT_ADDRESS = 500;

/** What an app's document says, as far as Novi uses it. */
export interface AppDocument {
  address: string;
  name: string;
  redirectUris: string[];
  /** Whether it asks for refresh tokens. */
  refreshes: boolean;
}

export interface AppDocuments {
  /**
   * The document at `address` (`isDocumentAddress`). `beforeRequest` runs
   * before anything is sent, and not when the document is kept from before:
   * it counts the request, or refuses it.
   */
  read(address: string, beforeRequest: () => Promise<void>): Promise<AppDocument>;
}

export interface AppDocumentOptions {
  /** `NOVI_ALLOWED_HOSTS`: empty for any public host. */
  allowedHosts: readonly string[];
  /** This installation's own origin, which is no app. */
  site: string;
  clock: Clock;
  logger: Logger;
  /** Places on this machine documents may be read from, for tests; none otherwise. */
  loopback?: readonly LoopbackPlace[];
  /** Name resolution, for tests; the system's when absent. */
  lookup?: HostLookup;
  /** The longest a document may take, for tests; `DOCUMENT_TIMEOUT_MS` otherwise. */
  timeoutMs?: number;
}

/**
 * Whether a client's identifier has the form of a document's address: an
 * `https` address written in its one normal form, with a path, and without
 * a fragment, a user name, or a password. Identifiers are compared
 * character for character, so one that could be written two ways is refused.
 */
export function isDocumentAddress(clientId: string): boolean {
  if (clientId.length > MAX_DOCUMENT_ADDRESS || !clientId.startsWith("https://")) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  return (
    url.href === clientId &&
    url.pathname !== "/" &&
    !clientId.includes("#") &&
    url.username === "" &&
    url.password === ""
  );
}

/** Why a document cannot be used, for the log: Novi's words, never the document's. */
class Unusable extends Error {}

/** The document's parts Novi uses, or why it cannot. */
function documentOf(address: string, claim: AppClaim | null): AppDocument {
  if (claim === null) throw new Unusable("It is not the document of an app.");
  if (claim.client_id !== address) throw new Unusable("It names another identifier.");
  if (claim.client_secret !== undefined) throw new Unusable("It holds a secret.");
  if (!wantsCodes(claim)) throw new Unusable("It does not sign people in by codes.");
  // An app lists every way it can prove itself, or the one it uses; Novi asks for none.
  const ways = claim.token_endpoint_auth_methods_supported ?? [
    claim.token_endpoint_auth_method ?? "none",
  ];
  if (!ways.includes("none")) throw new Unusable("It proves itself in a way Novi does not take.");
  const name = claimedName(claim.client_name);
  if (name === null) throw new Unusable("It gives no name.");
  const redirectUris = usableAddresses(claim.redirect_uris);
  if (redirectUris.length === 0) throw new Unusable("It names no address Novi sends people to.");
  return { address, name, redirectUris, refreshes: wantsRefresh(claim) };
}

/** How long an answer may be kept, by its `Cache-Control`, within `KEPT_MS`; 0 when it may not be. */
function keptFor(headers: Record<string, string[]>): number {
  const control = (headers["cache-control"] ?? []).join(",").toLowerCase();
  if (/\bno-(?:store|cache)\b/.test(control)) return 0;
  const age = /\bmax-age=(\d{1,10})\b/.exec(control);
  if (!age) return KEPT_MS.usual;
  return Math.min(KEPT_MS.most, Math.max(KEPT_MS.least, Number(age[1]) * 1000));
}

export function createAppDocuments(options: AppDocumentOptions): AppDocuments {
  const { resolveHost } = createConnectContext({
    allowedHosts: options.allowedHosts,
    ...(options.lookup ? { lookup: options.lookup } : {}),
  });
  const rules = {
    caller: APP_DOCUMENT_CALLER,
    resolveHost,
    loopbackHttp: options.loopback ?? [],
  };
  const site = new URL(options.site).host;
  const timeoutMs = options.timeoutMs ?? DOCUMENT_TIMEOUT_MS;
  /** What was read, by address, the oldest first; never a failure, nor a document that cannot be used. */
  const kept = new Map<string, { document: AppDocument; until: number }>();

  async function fetched(address: string): Promise<{ document: AppDocument; keepMs: number }> {
    if (new URL(address).host === site) throw new Unusable("It is an address of this site.");
    // One limit for the whole request, finding the host included.
    const signal = AbortSignal.timeout(timeoutMs);
    const target = await prepareOutbound(address, rules, signal);
    if (target.url.protocol !== "https:") throw new Unusable("It is not at an https address.");
    const answer = await sendOutbound(
      target,
      {
        headers: { accept: "application/json" },
        signal,
        timeoutMs,
        maxBytes: DOCUMENT_BYTES,
      },
      APP_DOCUMENT_CALLER,
    );
    if (answer.status !== 200) throw new Unusable(`It answered with status ${answer.status}.`);
    const type = answer.headers["content-type"]?.[0] ?? "";
    if (!/^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/i.test(type)) {
      throw new Unusable("It is not sent as JSON.");
    }
    let json: unknown;
    try {
      json = JSON.parse(answer.body.toString("utf8"));
    } catch {
      throw new Unusable("It is not JSON.");
    }
    return {
      document: documentOf(address, readClaim(json)),
      keepMs: keptFor(answer.headers),
    };
  }

  return {
    async read(address, beforeRequest) {
      const now = options.clock.now().getTime();
      const held = kept.get(address);
      if (held && held.until > now) return held.document;
      kept.delete(address);
      await beforeRequest();
      let read: Awaited<ReturnType<typeof fetched>>;
      try {
        read = await fetched(address);
      } catch (error) {
        const known = error instanceof Unusable || error instanceof OutboundError;
        const problem = error instanceof OutboundError ? error.problem : undefined;
        options.logger[known ? "info" : "warn"]("An app's document could not be used.", {
          host: new URL(address).host,
          // Nothing but its time running out stops one.
          problem: problem === "stopped" ? "timeout" : problem,
          reason: error instanceof Unusable ? error.message : undefined,
          ...(known ? {} : { error }),
        });
        throw new NoviError(
          "unavailable",
          `Novi could not check the app at ${new URL(address).host}, so nothing was sent to it. Try again in a moment. If it goes on, tell an administrator.`,
        );
      }
      if (read.keepMs > 0) {
        if (kept.size >= KEPT_AT_ONCE) {
          const oldest = kept.keys().next().value;
          if (oldest !== undefined) kept.delete(oldest);
        }
        kept.set(address, { document: read.document, until: now + read.keepMs });
      }
      return read.document;
    },
  };
}
