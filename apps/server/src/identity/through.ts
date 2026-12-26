import { isStorable, NoviError, type SignInFailure, type TrialAnswer } from "@novi/core";
import { eq } from "drizzle-orm";
import { isUniqueViolation } from "../db/errors.ts";
import { signInProviders } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import type { RequestInfo, Services } from "../services.ts";
import type { SignedIn } from "./accounts.ts";
import { applyPlan, describePlan, planSignIn } from "./admission.ts";
import { confirmDeliveryAddress } from "./delivery.ts";
import { type ExternalIdentity, SignInError } from "./providers.ts";
import { createSession } from "./sessions.ts";
import { type ProviderRow, rulesOf } from "./sign-in-providers.ts";
import { isWayIn } from "./ways-in.ts";

/**
 * What follows once a provider said who someone is, whatever its shape:
 * the rules of who gets in, the account, the session, and what the person
 * is told when there is none.
 */

/**
 * Who a provider said someone is, whatever its shape and kind: every
 * identity goes through here before anything is done with it. One whose
 * subject Novi's database cannot hold is not one to look up or keep, and is
 * refused as any other answer that is malformed. A name or a claim that
 * cannot be held is passed over where it would be saved (`admission.ts`).
 */
export function believable(identity: ExternalIdentity): ExternalIdentity {
  if (!isStorable(identity.subject)) throw new SignInError("invalid-response", "malformed");
  return identity;
}

/** A sign-in its provider's rules refused, and whether the refusal turned on an account found by address. */
export interface Refused {
  failure: SignInFailure;
  byAddress: boolean;
}

/**
 * Decides and acts on a sign-in in one transaction with its session, the
 * provider's row held so it cannot be turned off or changed meanwhile. A
 * first sign-in made twice at once meets the other's account or identity
 * and is decided again. `revision` is the provider's as the identity was
 * established: a change since refuses it.
 */
export async function signInThrough(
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
        if (!row || !isWayIn(services, row)) return refused("unavailable");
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

/** What a trial shows of someone a provider signed in: who, every claim, and what Novi would do. */
export async function describeTrial(
  services: Services,
  row: ProviderRow,
  identity: ExternalIdentity,
): Promise<TrialAnswer> {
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
    decision: await describePlan(services, rules, plan),
  };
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
export function toldAs({ failure, byAddress }: Refused): SignInFailure {
  return ADMISSION_REFUSALS.has(failure) || (failure === "deactivated" && byAddress)
    ? "not-admitted"
    : failure;
}

/** The answers of a sign-in that did not get as far as its provider's rules, or was refused by them. */
export const notOffered = () =>
  new NoviError(
    "not-found",
    "This way of signing in is not available. Reload the page to see the ways there are.",
  );

/** A trial of settings that are not the saved ones any more: it would go where they now say. */
export const changedSinceRead = (name: string) =>
  new NoviError(
    "conflict",
    `Someone changed ${name} since you opened it. Reload the page to see how it is now, then try it.`,
  );

export const notReached = (name: string) =>
  new NoviError(
    "unavailable",
    `Novi could not reach ${name}. Try again in a moment, and tell an administrator if it goes on.`,
  );

export const notSetUp = (name: string) =>
  new NoviError(
    "unavailable",
    `${name} is not set up so that Novi can sign people in with it. Tell an administrator.`,
  );

/**
 * A refusal by the rules, for a sign-in answered where it was asked (one
 * that comes back from a redirect is told on the sign-in page instead, by
 * the same `toldAs`).
 */
export function refusedSignIn(name: string, refusal: Refused): NoviError {
  switch (toldAs(refusal)) {
    case "deactivated":
      return new NoviError(
        "forbidden",
        "Your account is deactivated. Ask an administrator to reactivate it.",
      );
    case "no-email":
      return new NoviError(
        "forbidden",
        `${name} did not give your email address, which a new account needs. Ask an administrator.`,
      );
    case "changed":
      return new NoviError(
        "conflict",
        `The settings for ${name} changed while you were signing in. Try again.`,
      );
    case "unavailable":
      return notOffered();
    case "expired":
    case "interrupted":
      return new NoviError("unavailable", "Novi could not finish signing you in. Try again.");
    default:
      return new NoviError(
        "forbidden",
        `${name} knows you, but that does not give you an account here. Ask an administrator to add you, or to connect your account to ${name}.`,
      );
  }
}
