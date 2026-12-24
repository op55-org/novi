import {
  isNoviError,
  NoviError,
  newId,
  type SignInFailure,
  safeReturnPath,
  type TrialAnswer,
  type TrialProblem,
} from "@novi/core";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { olderServerMessage } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import { DB_NOW, interval } from "../db/now.ts";
import { type SignInPurpose, signInProviders, signInTransactions } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { AppEnv } from "../http/router.ts";
import { hashToken, newToken } from "../platform/tokens.ts";
import { audit } from "../services/audit.ts";
import { callPart } from "../services/parts.ts";
import type { Actor, RequestInfo, Services } from "../services.ts";
import type { SignedIn } from "./accounts.ts";
import { applyPlan, describePlan, planSignIn } from "./admission.ts";
import {
  bindingCookieName,
  clearBindingCookie,
  setBindingCookie,
  setSessionCookie,
} from "./cookies.ts";
import { confirmDeliveryAddress } from "./delivery.ts";
import { type ExternalIdentity, type RedirectProvider, SignInError } from "./providers.ts";
import {
  type Attempt,
  addressKey,
  giveBackAttempt,
  PROVIDER_CALLBACK_PER_ADDRESS,
  PROVIDER_START_PER_ADDRESS,
  takeAttempt,
} from "./rate-limit.ts";
import { createSession } from "./sessions.ts";
import {
  callbackUrl,
  configOf,
  findProvider,
  type ProviderRow,
  providerCall,
  rulesOf,
} from "./sign-in-providers.ts";
import type { UserSubject } from "./subject.ts";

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

/** Said when a provider's own part of Novi fails without a reason. */
const NOT_THROUGH =
  "Novi could not sign anyone in through this provider. If it goes on, ask whoever runs Novi to look at its log.";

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
 * Begins an attempt at `providerId`. A sign-in needs it enabled; a trial,
 * by an administrator (`userId`), only saved.
 */
export async function beginAttempt(
  services: Services,
  input: {
    providerId: string;
    purpose: SignInPurpose;
    userId: string | null;
    next: string | undefined;
    request: RequestInfo;
  },
): Promise<Begun> {
  // Counted here and given back when the attempt ends in a sign-in: what is limited is what failed.
  await takeAttempt(services, PROVIDER_START_PER_ADDRESS, addressKey(input.request.ipAddress));
  const row = await findProvider(services.db, input.providerId);
  const implementation = row ? implementationOf(services, row) : null;
  if (!row || !implementation || (input.purpose === "sign-in" && !row.enabled)) {
    throw new NoviError(
      "not-found",
      "This way of signing in is not available. Reload the page to see the ways there are.",
    );
  }
  const state = newToken();
  const nonce = newToken();
  // 43 characters of the unreserved set: a PKCE verifier as RFC 7636 asks.
  const verifier = newToken();
  const binding = newToken();
  const id = newId(services.clock.now().getTime());
  const config = configOf(services, row);
  const attempt = { state, nonce, verifier };
  const call = providerCall(
    implementation,
    [...Object.values(config.secrets), state, nonce, verifier],
    NOT_THROUGH,
  );
  let redirectUrl: string;
  try {
    ({ redirectUrl } = await callPart(services, call, () =>
      implementation.begin(services, config, {
        ...attempt,
        redirectUri: callbackUrl(services, row.slug),
      }),
    ));
  } catch (error) {
    const failure = error instanceof SignInError ? error.failure : "unreachable";
    services.logger.info("A sign-in through a provider could not begin.", {
      requestId: input.request.requestId,
      providerId: row.id,
      failure,
    });
    throw new NoviError(
      "unavailable",
      failure === "unreachable"
        ? `Novi could not reach ${row.name}. Try again in a moment, and tell an administrator if it goes on.`
        : `${row.name} is not set up so that Novi can sign people in with it. Tell an administrator.`,
    );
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

/**
 * Who the provider says came back, from its implementation. What the
 * callback's query holds is as sealed as the provider's secrets are: a code
 * in it is worth a sign-in until it is exchanged.
 */
function completeAttempt(
  services: Services,
  implementation: RedirectProvider,
  row: ProviderRow,
  attempt: TransactionRow,
  { state, search }: { state: string; search: string },
): Promise<ExternalIdentity> {
  const config = configOf(services, row);
  const { nonce } = attempt;
  const verifier = services.secrets.open(attempt.verifier, sealedVerifier(attempt.id));
  const came = new URL(`${callbackUrl(services, row.slug)}${search}`);
  const sealed = [...Object.values(config.secrets), ...came.searchParams.values(), nonce, verifier];
  return callPart(services, providerCall(implementation, sealed, NOT_THROUGH), () =>
    implementation.complete(services, config, { callbackUrl: came, state, nonce, verifier }),
  );
}

/** Where a failed sign-in sends the browser: the sign-in page, which says what happened. */
function failedAt(failure: SignInFailure, providerId: string | null, next: string | null): string {
  const query = new URLSearchParams({ failed: failure });
  if (providerId) query.set("provider", providerId);
  if (next && next !== "/") query.set("next", next);
  return `/auth/sign-in?${query}`;
}

/**
 * Refusals by a provider's rules of who gets in, which the person is told
 * alike: whether an account has their address must not show in the words
 * (an administrator's trial shows each as it is).
 */
const ADMISSION_REFUSALS: ReadonlySet<SignInFailure> = new Set([
  "not-admitted",
  "account-exists",
  "already-connected",
  "unverified-email",
  "domain-not-named",
]);

/** What the person is told of a refused sign-in. */
function toldAs(failure: SignInFailure, byAddress: boolean): SignInFailure {
  return ADMISSION_REFUSALS.has(failure) || (failure === "deactivated" && byAddress)
    ? "not-admitted"
    : failure;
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
  const [provider] = await services.db
    .select()
    .from(signInProviders)
    .where(eq(signInProviders.slug, slug));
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
  if (!implementation || (!trial && !provider.enabled)) {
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
    const identity = await completeAttempt(services, implementation, provider, consumed, {
      state,
      search: url.search,
    });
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
        const needs = services.schema.needs();
        if (needs !== null) return c.text(olderServerMessage(needs), 503);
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
    const told = toldAs(signedIn.failure, signedIn.byAddress);
    return fail(told, null, failTo(told));
  }
  await counted.giveBack();
  await giveBackAttempt(services, PROVIDER_START_PER_ADDRESS, addressKey(request.ipAddress));
  setSessionCookie(c, services, signedIn);
  return c.redirect(consumed.returnTo, 303);
}

/** A sign-in its provider's rules refused, and whether the refusal turned on an account found by address. */
interface Refused {
  failure: SignInFailure;
  byAddress: boolean;
}

/**
 * Decides and acts on a sign-in in one transaction with its session, the
 * provider's row held so it cannot be turned off or changed meanwhile. A
 * first sign-in made twice at once meets the other's account or identity
 * and is decided again.
 */
async function signInThrough(
  services: Services,
  providerId: string,
  revision: number,
  identity: Parameters<typeof planSignIn>[2],
  request: RequestInfo,
): Promise<SignedIn | Refused> {
  const refused = (failure: SignInFailure, byAddress = false): Refused => ({ failure, byAddress });
  for (let round = 0; ; round++) {
    try {
      return await transaction(services.db, async (tx) => {
        const [row] = await tx
          .select()
          .from(signInProviders)
          .where(eq(signInProviders.id, providerId))
          .for("share");
        if (!row?.enabled) return refused("unavailable");
        if (row.revision !== revision) return refused("changed");
        const rules = rulesOf(row);
        const plan = await planSignIn(tx, rules, identity, { lock: true });
        if (!plan.admitted) return refused(plan.failure, plan.byAddress);
        const userId = await applyPlan(services, tx, rules, identity, plan, request);
        await confirmDeliveryAddress(tx, userId, plan.verifiedEmail);
        const started = await createSession(
          services,
          tx,
          userId,
          row.id,
          request,
          row.sessionHours * 60 * 60_000,
        );
        await audit(
          services,
          tx,
          { subject: { type: "user", userId }, request },
          {
            action: "session.sign-in",
            entityType: "user",
            entityId: userId,
            details: { method: row.id, account: plan.account.kind },
          },
        );
        return { userId, ...started };
      });
    } catch (error) {
      // The other's account or identity, made meanwhile (also when wrapped in a `conflict`).
      if (round < 2 && isUniqueViolation(error)) continue;
      throw error;
    }
  }
}

/** Begins a trial of a saved provider by an administrator. */
export function beginTrial(
  services: Services,
  subject: UserSubject,
  providerId: string,
  request: RequestInfo,
): Promise<Begun> {
  return beginAttempt(services, {
    providerId,
    purpose: "trial",
    userId: subject.userId,
    next: undefined,
    request,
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
  const failed = (failure: SignInFailure, problem: TrialProblem | null = null): TrialAnswer => ({
    status: "failed",
    failure,
    problem,
  });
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
  let identity: Parameters<typeof planSignIn>[2];
  try {
    identity = await completeAttempt(services, implementation, row, attempt, {
      state,
      search: `?${params}`,
    });
  } catch (error) {
    if (error instanceof SignInError) {
      services.logger.info("A trial of a sign-in provider did not sign anyone in.", {
        requestId: actor.request?.requestId,
        providerId,
        failure: error.failure,
        problem: error.problem,
      });
      return failed(error.failure, error.problem);
    }
    throw error;
  }
  const rules = rulesOf(row);
  const plan = await planSignIn(services.db, rules, identity, { lock: false });
  return {
    status: "signed-in",
    identity: {
      subject: identity.subject,
      email: identity.email,
      emailVerified: identity.emailVerified,
      name: identity.name,
    },
    claims: Object.entries(identity.claims)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => ({ name, value })),
    decision: await describePlan(services.db, rules, plan),
  };
}
