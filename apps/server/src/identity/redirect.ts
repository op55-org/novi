import {
  isNoviError,
  NoviError,
  newId,
  type SignInFailure,
  safeReturnPath,
  type TrialAnswer,
} from "@novi/core";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { type Executor, olderServerMessage, rowsOf } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import { DB_CLOCK, DB_NOW, interval } from "../db/now.ts";
import {
  type SignInPurpose,
  signInAnswers,
  signInProviders,
  signInTransactions,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { BodyTooLarge, bodyText, checkBodyLength } from "../http/body.ts";
import type { AppEnv } from "../http/router.ts";
import { hashToken, newToken } from "../platform/tokens.ts";
import { audit } from "../services/audit.ts";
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
import {
  type ExternalIdentity,
  type ProviderAnswer,
  type RedirectProvider,
  type SignInAttempt,
  SignInError,
} from "./providers.ts";
import {
  type Attempt,
  addressKey,
  giveBackAttempt,
  PROVIDER_CALLBACK_PER_ADDRESS,
  PROVIDER_START_PER_ADDRESS,
  PROVIDER_UNASKED_PER_ADDRESS,
  type RateLimit,
  takeAttempt,
} from "./rate-limit.ts";
import { createSession } from "./sessions.ts";
import {
  addressesOf,
  cannotReturn,
  configOf,
  findProvider,
  type ProviderRow,
  publishedMetadata,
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
 * 2. **Callback** (`/auth/<slug>/callback`, a `GET` whose query holds the
 *    answer or a `POST` whose form does, as the kind says) finds the
 *    transaction by its state, requires this browser's cookie to match,
 *    and marks it used in one statement, before anything is sent to the
 *    provider: two callbacks with one state cannot both go on. The
 *    provider's implementation then checks what came back and exchanges it.
 * 3. Who it is decides the rest (`admission.ts`), in one transaction with
 *    the session it starts and the record of an answer good for one use.
 *
 * An answer nobody here asked for, to a sign-in started at the provider,
 * has no transaction and no browser it is bound to. It is taken only from
 * a kind and a provider whose settings allow it, is good for one use on
 * any server, and leads to the home page whatever it says.
 *
 * A trial is the same attempt begun by an administrator, which signs no
 * one in: its callback hands what the provider sent to the administrator's
 * page, which completes it through the API (`completeTrial`) and is shown
 * what came back, once. A posted form is too long for an address: it waits
 * sealed in the trial's transaction, which completing it deletes.
 *
 * Nothing else the provider or the callback sent is shown, logged, or
 * stored: failures are told in Novi's words for their kind.
 */

/** How long an attempt may take, from start to callback. */
export const ATTEMPT_LIFETIME_MS = 10 * 60_000;

/** A `state` as `newToken` makes them. Anything else names no attempt begun here, live or not. */
const STATE = /^[A-Za-z0-9_-]{43}$/;

/** The largest form a provider's page may have the browser post, in bytes; a kind may read less. */
export const ANSWER_LIMIT_BYTES = 512 * 1024;

const NO_FORM: ProviderAnswer["form"] = new Map();

const sealedVerifier = (id: string) => ({ entity: "sign-in-transaction", id, field: "verifier" });
const sealedAnswer = (id: string) => ({ entity: "sign-in-transaction", id, field: "answer" });

function implementationOf(services: Services, row: ProviderRow): RedirectProvider | null {
  return services.signIn.redirect(row.type) ?? null;
}

/** An attempt begun: where to send the browser, and its binding cookie. */
export interface Begun {
  redirectUrl: string;
  state: string;
  binding: string;
  /** Whether the answer comes as a form posted from the provider's site. */
  posted: boolean;
}

const notSetUp = (name: string) =>
  new NoviError(
    "unavailable",
    `${name} is not set up so that Novi can sign people in with it. Tell an administrator.`,
  );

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
  const cannot = cannotReturn(services, implementation);
  if (cannot !== null) {
    throw input.purpose === "trial" ? new NoviError("conflict", cannot) : notSetUp(row.name);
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
    }));
  } catch (error) {
    const failure = error instanceof SignInError ? error.failure : "unreachable";
    services.logger.info("A sign-in through a provider could not begin.", {
      requestId: input.request.requestId,
      providerId: row.id,
      failure,
    });
    if (failure !== "unreachable") throw notSetUp(row.name);
    throw new NoviError(
      "unavailable",
      `Novi could not reach ${row.name}. Try again in a moment, and tell an administrator if it goes on.`,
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
  return { redirectUrl, state, binding, posted: implementation.answers.by === "form" };
}

/** Sets the cookie that binds an attempt begun here to this browser. */
export function bindAttempt(c: Context<AppEnv>, services: Services, begun: Begun): void {
  setBindingCookie(c, services.config, begun.state, begun.binding, {
    maxAgeSeconds: Math.floor(ATTEMPT_LIFETIME_MS / 1000),
    crossSitePost: begun.posted,
  });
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

/**
 * Mounts the callback every redirect provider sends the browser back to,
 * and what a kind publishes about Novi's side to providers of its own.
 */
export function mountSignInCallback(app: Hono<AppEnv>, services: Services): void {
  app.on(["GET", "POST"], "/auth/:slug/callback", (c) => callback(services, c));
  app.get("/auth/:slug/metadata", async (c) => {
    const published = await publishedMetadata(services, c.req.param("slug"));
    if (published === null) return c.text("Not found", 404);
    return c.body(published.body, 200, { "Content-Type": published.contentType });
  });
}

/** Ends a callback that signed no one in: logs why, and sends the browser on. */
type Fail = (failure: SignInFailure, problem: string | null, to: string) => Response;

async function callback(services: Services, c: Context<AppEnv>): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const request = c.get("request");
  const slug = c.req.param("slug") ?? "";
  const url = new URL(c.req.url);
  const posted = c.req.method === "POST";

  // Nothing is counted until this browser's cookie matches a live attempt: before that, a
  // callback costs a lookup, and one a page elsewhere sends counts nowhere it could fill.
  const [found] = await services.db
    .select({
      provider: signInProviders,
      now: sql<Date>`${DB_NOW}`.mapWith(signInProviders.createdAt),
    })
    .from(signInProviders)
    .where(eq(signInProviders.slug, slug));
  const fail: Fail = (failure, problem, to) => {
    services.logger.info("A sign-in through a provider did not sign anyone in.", {
      requestId: request.requestId,
      providerId: found?.provider.id ?? null,
      failure,
      problem,
    });
    return c.redirect(to, 303);
  };
  if (!found) return fail("unavailable", null, failedAt("unavailable", null, null));
  const provider = found.provider;
  const refuse = (failure: SignInFailure) =>
    fail(failure, null, failedAt(failure, provider.id, null));
  const implementation = implementationOf(services, provider);
  if (!implementation) return refuse("unavailable");
  const { answers } = implementation;
  // A kind's answers come one way. A callback opened again after a form was posted to it is a GET.
  if ((answers.by === "form") !== posted) return refuse("expired");
  const form = posted ? await postedForm(c) : NO_FORM;
  if (form === null) return refuse("invalid-response");
  const answer = {
    url: new URL(`${addressesOf(services, provider.slug).callback}${url.search}`),
    form,
  };
  const state = answers.by === "form" ? form.get(answers.state) : url.searchParams.get("state");
  if (!state || !STATE.test(state)) {
    if (answers.by === "query") return refuse("expired");
    // It answers nothing begun here: it was started at the provider.
    if (!provider.enabled) return refuse("unavailable");
    if (implementation.startsThere?.(provider.settings) !== true) {
      return refuse("started-elsewhere");
    }
    const counted = await countReturn(services, PROVIDER_UNASKED_PER_ADDRESS, request);
    if (counted === null) return refuse("rate-limited");
    return finish(services, c, implementation, provider, fail, {
      answer: { ...answer, at: found.now },
      attempt: null,
      revision: provider.revision,
      returnTo: "/",
      counted,
    });
  }

  const binding = getCookie(c, bindingCookieName(services.config.site.secure, state));
  const consumed = await consume(services, provider.id, state, binding);
  clearBindingCookie(c, services.config, state);
  if (typeof consumed === "string") {
    // A trial's failure goes back to the page that ran it, when the attempt says it was one.
    const [row] = await services.db
      .select({ purpose: signInTransactions.purpose })
      .from(signInTransactions)
      .where(eq(signInTransactions.stateHash, hashToken(state)));
    const to =
      row?.purpose === "trial"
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
  const counted = await countReturn(services, PROVIDER_CALLBACK_PER_ADDRESS, request);
  if (counted === null) return fail("rate-limited", null, failTo("rate-limited"));
  if (consumed.providerRevision !== provider.revision) {
    return fail("changed", null, failTo("changed"));
  }
  if (!trial && !provider.enabled) return fail("unavailable", null, failTo("unavailable"));
  if (trial) {
    // The administrator's page completes it, through the API, as the administrator who began it.
    await counted.giveBack();
    let handed = url.search.slice(1);
    if (posted) {
      await services.db
        .update(signInTransactions)
        .set({ answer: sealForm(services, consumed.id, form) })
        .where(eq(signInTransactions.id, consumed.id));
      handed = new URLSearchParams({ state }).toString();
    }
    return c.redirect(`${trialPage(provider.id)}#trial=${encodeURIComponent(handed)}`, 303);
  }
  return finish(services, c, implementation, provider, fail, {
    answer: { ...answer, at: consumed.consumedAt ?? found.now },
    attempt: attemptOf(services, consumed, state),
    revision: consumed.providerRevision,
    returnTo: consumed.returnTo,
    counted,
  });
}

/**
 * The fields of a form the browser posted, or null when the body is not
 * one: another content type, over the limit, cut short, or a field twice,
 * which two readers could read differently.
 */
async function postedForm(c: Context<AppEnv>): Promise<ProviderAnswer["form"] | null> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(type)) return null;
  let text: string | null;
  try {
    checkBodyLength(c.req.raw, ANSWER_LIMIT_BYTES);
    text = await bodyText(c, ANSWER_LIMIT_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLarge) return null;
    throw error;
  }
  if (text === null) return null;
  const form = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(text)) {
    if (form.has(name)) return null;
    form.set(name, value);
  }
  return form;
}

const sealForm = (services: Services, id: string, form: ProviderAnswer["form"]): string =>
  services.secrets.seal(JSON.stringify([...form]), sealedAnswer(id));

/** The form kept with a trial, or an empty one where its answer came in the query. */
function openForm(services: Services, row: TransactionRow): ProviderAnswer["form"] {
  if (row.answer === null) return NO_FORM;
  return new Map(
    JSON.parse(services.secrets.open(row.answer, sealedAnswer(row.id))) as [string, string][],
  );
}

/** The random values of the attempt in `row`, whose state is `state`. */
const attemptOf = (services: Services, row: TransactionRow, state: string): SignInAttempt => ({
  state,
  nonce: row.nonce,
  verifier: services.secrets.open(row.verifier, sealedVerifier(row.id)),
});

/** Counts one return from a provider against `limit`, or null when the address is over it. */
async function countReturn(
  services: Services,
  limit: RateLimit,
  request: RequestInfo,
): Promise<Attempt | null> {
  try {
    return await takeAttempt(services, limit, addressKey(request.ipAddress));
  } catch (error) {
    if (isNoviError(error) && error.code === "rate-limited") return null;
    throw error;
  }
}

/** Checks an answer, signs its person in if the provider's rules let them, and sends the browser on. */
async function finish(
  services: Services,
  c: Context<AppEnv>,
  implementation: RedirectProvider,
  provider: ProviderRow,
  fail: Fail,
  arrival: {
    answer: ProviderAnswer;
    /** Null for an answer nobody here asked for. */
    attempt: SignInAttempt | null;
    /** The provider's revision the sign-in holds for. */
    revision: number;
    returnTo: string;
    /** What this return was counted as; given back when it signs someone in. */
    counted: Attempt;
  },
): Promise<Response> {
  const request = c.get("request");
  const { attempt, returnTo } = arrival;
  const failTo = (failure: SignInFailure) => failedAt(failure, provider.id, returnTo);
  let signedIn: SignedIn | Refused;
  try {
    const identity = await implementation.complete(
      services,
      configOf(services, provider),
      arrival.answer,
      attempt,
    );
    if (attempt === null && !identity.once) {
      throw new Error("A kind took an answer nobody asked for and did not say how it is used up.");
    }
    signedIn = await signInThrough(services, provider.id, arrival.revision, identity, request);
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
        providerId: provider.id,
        code: error.code,
      });
      return fail("interrupted", null, failTo("interrupted"));
    }
    throw error;
  }
  if ("failure" in signedIn) {
    services.logger.info("A sign-in through a provider was refused by its rules.", {
      requestId: request.requestId,
      providerId: provider.id,
      failure: signedIn.failure,
    });
    const told = toldAs(signedIn.failure, signedIn.byAddress);
    return fail(told, null, failTo(told));
  }
  await arrival.counted.giveBack();
  if (attempt !== null) {
    await giveBackAttempt(services, PROVIDER_START_PER_ADDRESS, addressKey(request.ipAddress));
  }
  setSessionCookie(c, services, signedIn);
  return c.redirect(returnTo, 303);
}

/** A sign-in its provider's rules refused, and whether the refusal turned on an account found by address. */
interface Refused {
  failure: SignInFailure;
  byAddress: boolean;
}

/**
 * Uses up an answer good for one use (`ExternalIdentity.once`), or says why
 * it is not: used already, here or on another server, or its time over. Two
 * at once meet at the row: the second waits for the first's transaction and
 * then finds it. Its time is judged again by the statement that records it,
 * since the checks judged it when the callback began, which may be long
 * ago: past its end its record may be gone, and it would pass for unused.
 */
async function useOnce(
  executor: Executor,
  providerId: string,
  once: NonNullable<ExternalIdentity["once"]>,
): Promise<"used" | "expired" | null> {
  const answerHash = hashToken(once.id);
  const until = sql`${once.until.toISOString()}::timestamptz`;
  const recorded = await executor
    .insert(signInAnswers)
    .select(
      sql`select ${providerId}::uuid, ${answerHash}::text, ${until} where ${until} > ${DB_CLOCK}`,
    )
    .onConflictDoNothing()
    .returning({ providerId: signInAnswers.providerId });
  if (recorded.length > 0) return null;
  const [found] = await executor
    .select({ providerId: signInAnswers.providerId })
    .from(signInAnswers)
    .where(and(eq(signInAnswers.providerId, providerId), eq(signInAnswers.answerHash, answerHash)));
  return found ? "used" : "expired";
}

/** Whether `end` is past on the database's clock as it runs. */
async function isPast(executor: Executor, end: Date): Promise<boolean> {
  const [row] = rowsOf(
    await executor.execute(sql`select ${end.toISOString()}::timestamptz <= ${DB_CLOCK} as past`),
  );
  return row?.past === true;
}

/**
 * Decides and acts on a sign-in in one transaction with its session, the
 * provider's row held so it cannot be turned off or changed meanwhile. A
 * first sign-in made twice at once meets the other's account or identity
 * and is decided again. An answer good for one use is used up whether or
 * not the rules let its person in. The session ends by the instant the
 * provider names (`ExternalIdentity.endsAt`), and there is none past it.
 */
async function signInThrough(
  services: Services,
  providerId: string,
  revision: number,
  identity: ExternalIdentity,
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
        // Judged only once the provider's row is had, which may have been waited for.
        const spent = identity.once ? await useOnce(tx, providerId, identity.once) : null;
        if (spent !== null) return refused(spent);
        const endsAt = identity.endsAt ?? null;
        if (endsAt !== null && (await isPast(tx, endsAt))) return refused("expired");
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
          endsAt,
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
  const failed = (failure: SignInFailure): TrialAnswer => ({
    status: "failed",
    failure,
    problem: null,
  });
  if (state === null || !STATE.test(state)) return failed("expired");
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
  if (!attempt?.consumedAt) return failed("expired");
  const row = await findProvider(services.db, providerId);
  const implementation = row ? implementationOf(services, row) : null;
  if (!row || !implementation) return failed("unavailable");
  if (row.revision !== attempt.providerRevision) return failed("changed");
  await audit(services, services.db, actor, {
    action: "sign-in-provider.try",
    entityType: "sign-in-provider",
    entityId: providerId,
  });
  const inWords = (name: string) => ({ name, words: implementation.problems[name] ?? name });
  let identity: ExternalIdentity;
  try {
    const config = configOf(services, row);
    identity = await implementation.complete(
      services,
      config,
      {
        url: new URL(`${config.addresses.callback}?${params}`),
        form: openForm(services, attempt),
        at: attempt.consumedAt,
      },
      attemptOf(services, attempt, state),
    );
  } catch (error) {
    if (error instanceof SignInError) {
      services.logger.info("A trial of a sign-in provider did not sign anyone in.", {
        requestId: actor.request?.requestId,
        providerId,
        failure: error.failure,
        problem: error.problem,
      });
      return {
        status: "failed",
        failure: error.failure,
        problem: error.problem === null ? null : inWords(error.problem),
      };
    }
    throw error;
  }
  const spent = identity.once ? await useOnce(services.db, providerId, identity.once) : null;
  if (spent !== null) return failed(spent);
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
    warnings: (identity.warnings ?? []).map(inWords),
    decision: await describePlan(services.db, rules, plan),
  };
}
