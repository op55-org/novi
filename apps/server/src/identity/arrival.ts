import { NoviError, type SignInFailure, type SignInMethod, type TrialAnswer } from "@novi/core";
import { and, asc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { inTexts } from "../db/arrays.ts";
import { signInProviders } from "../db/schema.ts";
import { headerValues } from "../http/client-address.ts";
import type { AppEnv } from "../http/router.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import type { SignedIn } from "./accounts.ts";
import {
  clearSignedOutCookie,
  setSessionCookie,
  setSignedOutCookie,
  signedOutCookieName,
} from "./cookies.ts";
import {
  type Arrival,
  type ExternalIdentity,
  type PerRequestProvider,
  SignInError,
} from "./providers.ts";
import { endSession, type LiveSession } from "./sessions.ts";
import type { ProviderRow } from "./sign-in-providers.ts";
import {
  describeTrial,
  notOffered,
  notSetUp,
  type Refused,
  refusedSignIn,
  signInThrough,
  toldAs,
} from "./through.ts";

/**
 * Signing in through a provider that reads each request (a proxy that has
 * already signed people in), for every kind of provider that does so.
 *
 * - A session is still Novi's own. It begins when a page first asks who is
 *   signed in (`GET /auth/status`, the first question of every page), or
 *   when the person asks to go on (`continueThrough`), and nowhere else:
 *   what a request says never stands in for a session on another route, nor
 *   for a token.
 * - Every later request of that session is read again (`stillNames`). Once
 *   one does not name the session's person, whether it names someone else,
 *   no one, or did not come from where it may be believed, the session
 *   ends and the request is refused as one without.
 * - Someone who signed out stays signed out in that browser until they ask
 *   to go on: a cookie remembers it, since the next request says again who
 *   it is from.
 */

/** What this request carries, for a kind that reads it. */
const arrivalOf = (c: Context<AppEnv>): Arrival => ({
  fromTrustedProxy: c.get("fromTrustedProxy") === true,
  header: (name) => headerValues(c.env, c.req.raw.headers, name),
});

/** Who a request says it is from, by one provider's settings; null when that provider may not be used here. */
function readBy(
  services: Services,
  kind: PerRequestProvider,
  settings: ProviderRow["settings"],
  c: Context<AppEnv>,
): ExternalIdentity | null {
  // Asked again here, since what it depends on is the operator's to change.
  if (kind.cannotUse?.(services, settings)) return null;
  return kind.read(settings, arrivalOf(c));
}

/** The enabled providers that read requests, by name. */
async function enabledReaders(
  services: Services,
): Promise<{ row: ProviderRow; kind: PerRequestProvider }[]> {
  const types = services.signIn
    .kinds()
    .filter((kind) => kind.shape === "per-request")
    .map((kind) => kind.type);
  if (types.length === 0) return [];
  const rows = await services.db
    .select()
    .from(signInProviders)
    .where(and(eq(signInProviders.enabled, true), inTexts(signInProviders.type, types)))
    .orderBy(asc(signInProviders.name));
  return rows.flatMap((row) => {
    const kind = services.signIn.perRequest(row.type);
    return kind ? [{ row, kind }] : [];
  });
}

/** What the first provider that recognizes a request makes of it. */
interface Recognized {
  row: ProviderRow;
  /** Who it is from, or why what it says cannot be believed. */
  read: ExternalIdentity | SignInError;
}

async function recognize(
  services: Services,
  c: Context<AppEnv>,
  providerId?: string,
): Promise<Recognized | null> {
  for (const { row, kind } of await enabledReaders(services)) {
    if (providerId !== undefined && row.id !== providerId) continue;
    try {
      const read = readBy(services, kind, row.settings, c);
      if (read !== null) return { row, read };
    } catch (error) {
      if (!(error instanceof SignInError)) throw error;
      return { row, read: error };
    }
  }
  return null;
}

/** Signs in whoever a provider says a request is from, by its rules. */
async function signInRecognized(
  services: Services,
  c: Context<AppEnv>,
  { row, read }: Recognized,
): Promise<SignedIn | Refused> {
  const request = c.get("request");
  const result =
    read instanceof SignInError
      ? { failure: read.failure, byAddress: false }
      : await signInThrough(services, row.id, row.revision, read, request);
  if ("failure" in result) {
    services.logger.info("A request named someone a provider does not sign in.", {
      requestId: request.requestId,
      providerId: row.id,
      failure: result.failure,
    });
  }
  return result;
}

/** What a page that asks who is signed in finds, when no session answers. */
export interface Arrived {
  /** The session begun, its cookie set; null when none was. */
  signedIn: SignedIn | null;
  /** The provider that recognizes the request, offered on the sign-in page. */
  method: SignInMethod | null;
  refused: { provider: string; failure: SignInFailure } | null;
}

/** Begins a session for whoever a provider says the request is from, unless they signed out here. */
export async function arrive(services: Services, c: Context<AppEnv>): Promise<Arrived> {
  const nobody: Arrived = { signedIn: null, method: null, refused: null };
  const recognized = await recognize(services, c);
  if (!recognized) return nobody;
  const { row } = recognized;
  const method: SignInMethod = { id: row.id, name: row.name, shape: "per-request" };
  if (getCookie(c, signedOutCookieName(services.config.site.secure)) !== undefined) {
    return { ...nobody, method };
  }
  const result = await signInRecognized(services, c, recognized);
  if ("failure" in result) {
    return { ...nobody, method, refused: { provider: row.id, failure: toldAs(result) } };
  }
  setSessionCookie(c, services, result);
  return { ...nobody, signedIn: result };
}

/** Signs in whoever `providerId` says the request is from, because they asked to go on. */
export async function continueThrough(
  services: Services,
  c: Context<AppEnv>,
  providerId: string,
): Promise<SignedIn> {
  const recognized = await recognize(services, c, providerId);
  if (!recognized) throw notOffered();
  const result = await signInRecognized(services, c, recognized);
  if ("failure" in result) {
    throw recognized.read instanceof SignInError
      ? notSetUp(recognized.row.name)
      : refusedSignIn(recognized.row.name, result);
  }
  clearSignedOutCookie(c, services.config);
  return result;
}

/**
 * Has this browser stay signed out where a provider would sign its person
 * in again at the next request; nothing to do elsewhere.
 */
export async function staySignedOut(services: Services, c: Context<AppEnv>): Promise<void> {
  if (await recognize(services, c)) setSignedOutCookie(c, services.config);
}

/**
 * Whether a session goes on with this request. One begun through a
 * provider that reads requests does only while the request names the same
 * person; otherwise it ends here. Every other session does.
 */
export async function stillNames(
  services: Services,
  c: Context<AppEnv>,
  session: LiveSession,
): Promise<boolean> {
  const through = session.through;
  const kind = through ? services.signIn.perRequest(through.type) : undefined;
  if (!through || !kind) return true;
  let subject: string | null = null;
  try {
    subject = readBy(services, kind, through.settings, c)?.subject ?? null;
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
  }
  if (subject !== null && subject === through.subject) return true;
  await endSession(services.db, session.id);
  services.logger.info("A session ended: its request does not name its person.", {
    requestId: c.get("request").requestId,
    userId: session.userId,
  });
  return false;
}

/** Tries a saved provider on the administrator's own request, changing nothing. */
export async function tryArrival(
  services: Services,
  actor: Actor,
  row: ProviderRow,
  kind: PerRequestProvider,
  c: Context<AppEnv>,
): Promise<TrialAnswer> {
  const cannot = kind.cannotUse?.(services, row.settings);
  if (cannot) throw new NoviError("conflict", cannot);
  await audit(services, services.db, actor, {
    action: "sign-in-provider.try",
    entityType: "sign-in-provider",
    entityId: row.id,
  });
  try {
    const identity = kind.read(row.settings, arrivalOf(c));
    if (identity !== null) return await describeTrial(services, row, identity);
    return {
      status: "failed",
      failure: "refused",
      problem: null,
      said: "This request of yours names no one, or did not come from an address this provider believes.",
    };
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
    return {
      status: "failed",
      failure: error.failure,
      problem: error.problem,
      ...(error.said === null ? {} : { said: error.said }),
    };
  }
}
