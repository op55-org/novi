import {
  isNoviError,
  isStorable,
  newId,
  type SignInFailure,
  safeReturnPath,
  type TrialAnswer,
  type TrialProblem,
} from "@novi/core";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { OLDER_SERVER_MESSAGE } from "../db/database.ts";
import { DB_NOW, interval } from "../db/now.ts";
import { type SignInPurpose, signInProviders, signInTransactions } from "../db/schema.ts";
import type { AppEnv } from "../http/router.ts";
import { hashToken, newToken } from "../platform/tokens.ts";
import { audit } from "../services/audit.ts";
import type { Actor, RequestInfo, Services } from "../services.ts";
import type { SignedIn } from "./accounts.ts";
import {
  bindingCookieName,
  clearBindingCookie,
  setBindingCookie,
  setSessionCookie,
} from "./cookies.ts";
import { type ExternalIdentity, type RedirectProvider, SignInError } from "./providers.ts";
import {
  type Attempt,
  addressKey,
  giveBackAttempt,
  PROVIDER_CALLBACK_PER_ADDRESS,
  PROVIDER_START_PER_ADDRESS,
  takeAttempt,
} from "./rate-limit.ts";
import {
  callbackUrl,
  configOf,
  findProvider,
  type ProviderRow,
  secretsLost,
} from "./sign-in-providers.ts";
import type { UserSubject } from "./subject.ts";
import {
  believable,
  changedSinceRead,
  describeTrial,
  notOffered,
  notReached,
  notSetUp,
  type Refused,
  signInThrough,
  toldAs,
} from "./through.ts";
import { isWayIn } from "./ways-in.ts";

/**
 * Signing in through a provider that redirects, for every kind of
 * provider. Each attempt is a sign-in transaction:
 *
 * 1. **Start** (`POST`, under the cross-site rule of every change) makes a
 *    random `state`, `nonce`, and PKCE verifier, and a random value set as
 *    a cookie on this browser. The transaction keeps a hash of the state,
 *    the nonce, the verifier sealed, the path to return to, a hash of the
 *    cookie, and the provider's revision. It lasts ten minutes.
 * 2. **Callback** (`GET /auth/<slug>/callback`) finds the transaction by
 *    its state, requires this browser's cookie to match, and marks it used
 *    in one statement, before anything is sent to the provider: two
 *    callbacks with one state cannot both go on. The provider's
 *    implementation then checks what came back and exchanges it.
 * 3. Who it is decides the rest (`admission.ts`), in one transaction with
 *    the session it starts.
 *
 * A trial is the same attempt begun by an administrator, which signs no
 * one in: its callback hands what the provider sent to the administrator's
 * page, which completes it through the API (`completeTrial`) and is shown
 * what came back, once.
 *
 * Nothing the provider or the callback's query sent is shown, logged, or
 * stored: failures are told in Novi's words for their kind.
 */

/** How long an attempt may take, from start to callback. */
export const ATTEMPT_LIFETIME_MS = 10 * 60_000;

/** The longest `state` a callback is read with; Novi's are 43 characters. */
const MAX_STATE = 512;

const sealedVerifier = (id: string) => ({ entity: "sign-in-transaction", id, field: "verifier" });

function implementationOf(services: Services, row: ProviderRow): RedirectProvider | null {
  return services.signIn.redirect(row.type) ?? null;
}

/** An attempt begun: where to send the browser, and its binding cookie. */
export interface Begun {
  redirectUrl: string;
  state: string;
  binding: string;
}

/**
 * Begins an attempt at `providerId`. A sign-in needs it to be a way in
 * (`isWayIn`); a trial, by an administrator (`userId`), only saved.
 */
export async function beginAttempt(
  services: Services,
  input: {
    providerId: string;
    purpose: SignInPurpose;
    userId: string | null;
    next: string | undefined;
    request: RequestInfo;
    /** The provider's revision it is meant for, where that is known: another is refused. */
    revision?: number;
  },
): Promise<Begun> {
  // Counted here and given back when the attempt ends in a sign-in: what is limited is what failed.
  await takeAttempt(services, PROVIDER_START_PER_ADDRESS, addressKey(input.request.ipAddress));
  const row = await findProvider(services.db, input.providerId);
  const implementation = row ? implementationOf(services, row) : null;
  if (!row || !implementation || (input.purpose === "sign-in" && !isWayIn(services, row))) {
    throw notOffered();
  }
  if (input.revision !== undefined && input.revision !== row.revision) {
    throw changedSinceRead(row.name);
  }
  if (secretsLost(services, row)) {
    services.logger.warn(
      "A sign-in through a provider could not begin: its saved secret cannot be read with this server's secret key.",
      { requestId: input.request.requestId, providerId: row.id },
    );
    throw notSetUp(row.name);
  }
  const state = newToken();
  const nonce = newToken();
  // 43 characters of the unreserved set: a PKCE verifier as RFC 7636 asks.
  const verifier = newToken();
  const binding = newToken();
  const id = newId(services.clock.now().getTime());
  let redirectUrl: string;
  try {
    ({ redirectUrl } = await implementation.begin(services, configOf(services, row), {
      state,
      nonce,
      verifier,
      redirectUri: callbackUrl(services, row.slug),
    }));
  } catch (error) {
    const failure = error instanceof SignInError ? error.failure : "unreachable";
    services.logger.info("A sign-in through a provider could not begin.", {
      requestId: input.request.requestId,
      providerId: row.id,
      failure,
    });
    throw failure === "unreachable" ? notReached(row.name) : notSetUp(row.name);
  }
  await services.db.insert(signInTransactions).values({
    id,
    providerId: row.id,
    purpose: input.purpose,
    userId: input.userId,
    providerRevision: row.revision,
    stateHash: hashToken(state),
    nonce,
    verifier: services.secrets.seal(verifier, sealedVerifier(id)),
    returnTo: safeReturnPath(input.next) ?? "/",
    bindingHash: hashToken(binding),
    // On the database's clock, as the callback judges it.
    createdAt: DB_NOW,
    expiresAt: sql`${DB_NOW} + ${interval(ATTEMPT_LIFETIME_MS)}`,
  });
  return { redirectUrl, state, binding };
}

/** Sets the cookie that binds an attempt begun here to this browser. */
export function bindAttempt(c: Context<AppEnv>, services: Services, begun: Begun): void {
  setBindingCookie(
    c,
    services.config,
    begun.state,
    begun.binding,
    Math.floor(ATTEMPT_LIFETIME_MS / 1000),
  );
}

type TransactionRow = typeof signInTransactions.$inferSelect;

/**
 * Marks the attempt with this state used, if this browser's cookie is its
 * own and it is live: one statement, so of two callbacks at once only one
 * gets it. Otherwise says why not, having changed nothing.
 */
async function consume(
  services: Services,
  providerId: string,
  state: string,
  binding: string | undefined,
): Promise<TransactionRow | SignInFailure> {
  const stateHash = hashToken(state);
  if (binding !== undefined && binding.length <= 128) {
    const [row] = await services.db
      .update(signInTransactions)
      .set({ consumedAt: DB_NOW })
      .where(
        and(
          eq(signInTransactions.stateHash, stateHash),
          eq(signInTransactions.providerId, providerId),
          eq(signInTransactions.bindingHash, hashToken(binding)),
          isNull(signInTransactions.consumedAt),
          gt(signInTransactions.expiresAt, DB_NOW),
        ),
      )
      .returning();
    if (row) return row;
  }
  const [found] = await services.db
    .select({
      providerId: signInTransactions.providerId,
      consumedAt: signInTransactions.consumedAt,
      expired: sql<boolean>`${signInTransactions.expiresAt} <= ${DB_NOW}`,
    })
    .from(signInTransactions)
    .where(eq(signInTransactions.stateHash, stateHash));
  if (!found || found.providerId !== providerId) return "expired";
  if (found.consumedAt !== null) return "used";
  if (found.expired) return "expired";
  return "other-browser";
}

/** Where a failed sign-in sends the browser: the sign-in page, which says what happened. */
function failedAt(failure: SignInFailure, providerId: string | null, next: string | null): string {
  const query = new URLSearchParams({ failed: failure });
  if (providerId) query.set("provider", providerId);
  if (next && next !== "/") query.set("next", next);
  return `/auth/sign-in?${query}`;
}

/** Where a trial's callback sends the administrator back to: the provider's page. */
const trialPage = (providerId: string) => `/admin/sign-in/${providerId}`;

/** Mounts the callback every redirect provider sends the browser back to. */
export function mountSignInCallback(app: Hono<AppEnv>, services: Services): void {
  app.get("/auth/:slug/callback", (c) => callback(services, c));
}

async function callback(services: Services, c: Context<AppEnv>): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const request = c.get("request");
  const slug = c.req.param("slug") ?? "";
  const url = new URL(c.req.url);
  const query = url.searchParams;
  let providerId: string | null = null;
  const fail = (failure: SignInFailure, problem: TrialProblem | null, to: string) => {
    services.logger.info("A sign-in through a provider did not sign anyone in.", {
      requestId: request.requestId,
      providerId,
      failure,
      problem,
    });
    return c.redirect(to, 303);
  };

  // Nothing is counted until this browser's cookie matches a live attempt: before that, a
  // callback costs a lookup, and one a page elsewhere sends counts nowhere it could fill.
  // No provider has a name the database cannot hold; anyone may ask for one.
  const [provider] = isStorable(slug)
    ? await services.db.select().from(signInProviders).where(eq(signInProviders.slug, slug))
    : [];
  if (!provider) return fail("unavailable", null, failedAt("unavailable", null, null));
  providerId = provider.id;
  const state = query.get("state");
  if (state === null || state === "" || state.length > MAX_STATE) {
    return fail("expired", null, failedAt("expired", provider.id, null));
  }
  const binding = getCookie(c, bindingCookieName(services.config.site.secure, state));
  const consumed = await consume(services, provider.id, state, binding);
  clearBindingCookie(c, services.config, state);
  if (typeof consumed === "string") {
    // A trial's failure goes back to the page that ran it, when the attempt says it was one.
    const [found] = await services.db
      .select({ purpose: signInTransactions.purpose })
      .from(signInTransactions)
      .where(eq(signInTransactions.stateHash, hashToken(state)));
    const to =
      found?.purpose === "trial"
        ? `${trialPage(provider.id)}?trial-failed=${consumed}`
        : failedAt(consumed, provider.id, null);
    return fail(consumed, null, to);
  }
  const trial = consumed.purpose === "trial";
  const failTo = (failure: SignInFailure) =>
    trial
      ? `${trialPage(provider.id)}?trial-failed=${failure}`
      : failedAt(failure, provider.id, consumed.returnTo);
  // From here the work costs: the code's exchange and the checks. A failure stays counted.
  let counted: Attempt;
  try {
    counted = await takeAttempt(
      services,
      PROVIDER_CALLBACK_PER_ADDRESS,
      addressKey(request.ipAddress),
    );
  } catch (error) {
    if (isNoviError(error) && error.code === "rate-limited") {
      return fail("rate-limited", null, failTo("rate-limited"));
    }
    throw error;
  }
  if (consumed.providerRevision !== provider.revision) {
    return fail("changed", null, failTo("changed"));
  }
  const implementation = implementationOf(services, provider);
  if (!implementation || (!trial && !isWayIn(services, provider))) {
    return fail("unavailable", null, failTo("unavailable"));
  }
  if (trial) {
    // The administrator's page completes it, through the API, as the administrator who began it.
    await counted.giveBack();
    return c.redirect(
      `${trialPage(provider.id)}#trial=${encodeURIComponent(url.search.slice(1))}`,
      303,
    );
  }

  let signedIn: SignedIn | Refused;
  try {
    const said = await implementation.complete(services, configOf(services, provider), {
      callbackUrl: new URL(`${callbackUrl(services, provider.slug)}${url.search}`),
      state,
      nonce: consumed.nonce,
      verifier: services.secrets.open(consumed.verifier, sealedVerifier(consumed.id)),
    });
    const identity = believable(said);
    signedIn = await signInThrough(
      services,
      provider.id,
      consumed.providerRevision,
      identity,
      request,
    );
  } catch (error) {
    if (error instanceof SignInError)
      return fail(error.failure, error.problem, failTo(error.failure));
    // A browser is never left on an error's JSON: the sign-in page says to start again.
    if (isNoviError(error)) {
      // Refused because a newer release upgraded the database since this attempt began (its
      // transactions are fenced from the migration's commit): said in the words every request
      // to this server gets once it has looked, not as a sign-in to start again here.
      if (error.code === "unavailable") {
        await services.schema.refresh();
        if (services.schema.needs() !== null) return c.text(OLDER_SERVER_MESSAGE, 503);
      }
      services.logger.warn("A sign-in through a provider could not be completed.", {
        requestId: request.requestId,
        providerId,
        code: error.code,
      });
      return fail("interrupted", null, failTo("interrupted"));
    }
    throw error;
  }
  if ("failure" in signedIn) {
    services.logger.info("A sign-in through a provider was refused by its rules.", {
      requestId: request.requestId,
      providerId,
      failure: signedIn.failure,
    });
    const told = toldAs(signedIn);
    return fail(told, null, failTo(told));
  }
  await counted.giveBack();
  await giveBackAttempt(services, PROVIDER_START_PER_ADDRESS, addressKey(request.ipAddress));
  setSessionCookie(c, services, signedIn);
  return c.redirect(consumed.returnTo, 303);
}

/** Begins a trial of a saved provider, as it was at `revision`, by an administrator. */
export function beginTrial(
  services: Services,
  subject: UserSubject,
  providerId: string,
  revision: number,
  request: RequestInfo,
): Promise<Begun> {
  return beginAttempt(services, {
    providerId,
    purpose: "trial",
    userId: subject.userId,
    next: undefined,
    request,
    revision,
  });
}

/**
 * Completes a trial: the attempt must be this administrator's, its
 * callback come, and not completed before; it is deleted in the statement
 * that finds it, so what it shows is shown once. Nothing is written but
 * an audit event saying a trial was run.
 */
export async function completeTrial(
  services: Services,
  actor: Actor & { subject: UserSubject },
  providerId: string,
  response: string,
): Promise<TrialAnswer> {
  const params = new URLSearchParams(response.replace(/^[?#]/, ""));
  const state = params.get("state");
  const failed = (
    failure: SignInFailure,
    problem: TrialProblem | null = null,
    said: string | null = null,
  ): TrialAnswer => ({ status: "failed", failure, problem, ...(said === null ? {} : { said }) });
  if (state === null || state.length > MAX_STATE) return failed("expired");
  const [attempt] = await services.db
    .delete(signInTransactions)
    .where(
      and(
        eq(signInTransactions.stateHash, hashToken(state)),
        eq(signInTransactions.providerId, providerId),
        eq(signInTransactions.purpose, "trial"),
        eq(signInTransactions.userId, actor.subject.userId),
        isNotNull(signInTransactions.consumedAt),
        gt(signInTransactions.expiresAt, DB_NOW),
      ),
    )
    .returning();
  if (!attempt) return failed("expired");
  const row = await findProvider(services.db, providerId);
  const implementation = row ? implementationOf(services, row) : null;
  if (!row || !implementation) return failed("unavailable");
  if (row.revision !== attempt.providerRevision) return failed("changed");
  await audit(services, services.db, actor, {
    action: "sign-in-provider.try",
    entityType: "sign-in-provider",
    entityId: providerId,
  });
  let identity: ExternalIdentity;
  try {
    const said = await implementation.complete(services, configOf(services, row), {
      callbackUrl: new URL(`${callbackUrl(services, row.slug)}?${params}`),
      state,
      nonce: attempt.nonce,
      verifier: services.secrets.open(attempt.verifier, sealedVerifier(attempt.id)),
    });
    identity = believable(said);
  } catch (error) {
    if (error instanceof SignInError) {
      services.logger.info("A trial of a sign-in provider did not sign anyone in.", {
        requestId: actor.request?.requestId,
        providerId,
        failure: error.failure,
        problem: error.problem,
      });
      return failed(error.failure, error.problem, error.said);
    }
    throw error;
  }
  return describeTrial(services, row, identity);
}
