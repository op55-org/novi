import {
  type AccountRef,
  ADMIN_GROUP_ID,
  type Admission,
  type AttributeValue,
  attributeValueSchema,
  EVERYONE_GROUP_ID,
  entityNameSchema,
  isStorable,
  type Json,
  NoviError,
  newId,
  type SignInFailure,
  type TrialDecision,
  textProblems,
  type UserAttributes,
  userAttributesSchema,
  withoutHiddenCharacters,
} from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { inIds, inTexts } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { groups, identities, memberships, providedAttributes, users } from "../db/schema.ts";
import { audit } from "../services/audit.ts";
import type { RequestInfo, Services } from "../services.ts";
import { insertUser } from "./accounts.ts";
import { wouldStrandAdministrators } from "./administrators.ts";
import type { ExternalIdentity } from "./providers.ts";
import type { ProviderRules } from "./sign-in-providers.ts";

/**
 * Who gets in through a provider, and what the provider gives them. The
 * same decision serves a sign-in, which acts on it in one transaction, and
 * a trial, which only shows it.
 *
 * - An identity is (provider, subject). Someone who has one signs in to
 *   their account, if it is active.
 * - An address counts only when it is verified: the provider says so, or
 *   its rules vouch for its addresses at the named domains and it does not
 *   say otherwise. An unverified address is proof of nothing: it is never
 *   matched to an account, so it neither joins one nor keeps its owner out.
 * - Someone without an identity whose verified address belongs to an
 *   account joins it only when the provider lets existing accounts join,
 *   names its domain, and the account has no identity there. Otherwise
 *   they are refused: an address alone never opens an account.
 *   `addressStanding` is the one place these two rules are written; who is
 *   said to be able to sign in were it required is read by it too.
 * - Anyone else gets a new account (no password, in Everyone) only as the
 *   provider's rules for new people allow; an address no one verified is
 *   kept on it as unverified.
 * - A required claim must hold at every sign-in through the provider.
 * - Groups: the mapped claims' values give groups; the memberships the
 *   provider gave are replaced at each sign-in. Attributes: each mapped
 *   claim's value, or the attribute removed when the claims hold none.
 */

/**
 * What Novi would do with a sign-in. A refusal says whether it turned on
 * an account found by the address (`byAddress`), which the person who
 * tried is not told.
 */
export type Plan =
  | { admitted: false; failure: SignInFailure; user: AccountRef | null; byAddress: boolean }
  | {
      admitted: true;
      account:
        | { kind: "existing"; user: AccountRef }
        | { kind: "joined"; user: AccountRef }
        | { kind: "created"; name: string; email: string; emailVerified: boolean };
      /** The address, when it counts as verified (`verifiedEmail`). */
      verifiedEmail: string | null;
      groups: { id: string; name: string }[];
      attributes: UserAttributes;
      removedAttributes: string[];
    };

type PlannedAccount = Extract<Plan, { admitted: true }>["account"];

/** Whether a claim's value is `wanted`, or a list holding it. Numbers and booleans count as their text. */
export function holds(value: Json | undefined, wanted: string): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value))
    return value.some((item) => !Array.isArray(item) && holds(item, wanted));
  if (typeof value === "object") return false;
  return String(value) === wanted;
}

/**
 * A claim's value as a person's attribute, or null when it cannot be one:
 * text Novi's database cannot hold is none, and no row policy matches it.
 */
export function attributeOf(value: Json | undefined): AttributeValue | null {
  if (value === undefined || value === null) return null;
  const parsed = attributeValueSchema.safeParse(value);
  if (!parsed.success || textProblems(parsed.data).length > 0) return null;
  if (typeof parsed.data === "number" && !Number.isFinite(parsed.data)) return null;
  return parsed.data;
}

/**
 * A name for a new account: what the provider says, without the
 * characters a name cannot hold (`core`'s `names.ts`: control characters,
 * the marks that change the direction text is drawn in, which would let a
 * name show as other text, and characters that are not shown), else the
 * address before its `@`. A name Novi's database cannot hold is none, as an
 * attribute's value is (`attributeOf`), not a name made of what is left.
 */
export function newName(identity: Pick<ExternalIdentity, "name">, email: string): string {
  const said = identity.name !== null && isStorable(identity.name) ? identity.name : "";
  const parsed = entityNameSchema.safeParse(
    withoutHiddenCharacters(said).replace(/\s+/g, " ").slice(0, 255),
  );
  if (parsed.success) return parsed.data;
  return email.split("@")[0] || email;
}

/** An address's domain; addresses are normalized, and domains compared as they are. */
const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);

/** What a provider's rules make of an address. */
export interface AddressStanding {
  /** Whether it counts as verified. Only then is it looked for among the accounts. */
  verified: boolean;
  /** Why it does not open the account that has it, or null when it does. */
  refusal: "unverified-email" | "account-exists" | "domain-not-named" | null;
}

/**
 * What a provider's rules make of an address at `domain` of which the
 * provider says `said`: that it is verified, that it is not, or nothing
 * (null). It counts as verified when the provider says so, or when the
 * rules vouch for the provider's addresses at its domain and the provider
 * does not say otherwise.
 */
export function addressStanding(
  rules: Admission,
  domain: string,
  said: boolean | null,
): AddressStanding {
  const named = rules.domains.includes(domain);
  const verified = said === true || (said === null && rules.vouches && named);
  return {
    verified,
    refusal: !verified
      ? "unverified-email"
      : !rules.existingAccounts
        ? "account-exists"
        : !named
          ? "domain-not-named"
          : null,
  };
}

/**
 * The domains whose people's addresses can open their accounts here,
 * through a provider with these rules, when it says the most its kind can
 * (`RedirectProvider.verifiesAddresses`).
 */
export const joiningDomains = (rules: Admission, kind: { verifiesAddresses: boolean }): string[] =>
  rules.domains.filter(
    (domain) =>
      addressStanding(rules, domain, kind.verifiesAddresses ? true : null).refusal === null,
  );

interface Account extends AccountRef {
  active: boolean;
}

async function accountById(executor: Executor, id: string, lock: boolean): Promise<Account | null> {
  const query = executor
    .select({ id: users.id, name: users.name, email: users.email, active: users.active })
    .from(users)
    .where(eq(users.id, id));
  const [row] = lock ? await query.for("update") : await query;
  return row ?? null;
}

const ref = (account: Account): AccountRef => ({
  id: account.id,
  name: account.name,
  email: account.email,
});

/**
 * Decides a sign-in. With `lock`, the account it acts on is locked for
 * the transaction that will act on the plan.
 */
export async function planSignIn(
  executor: Executor,
  provider: ProviderRules,
  identity: ExternalIdentity,
  options: { lock: boolean },
): Promise<Plan> {
  const rules = provider.admission;
  const claimHolds =
    rules.requiredClaim === null ||
    holds(identity.claims[rules.requiredClaim.claim], rules.requiredClaim.value);
  const refused = (
    failure: SignInFailure,
    user: Account | null = null,
    byAddress = false,
  ): Plan => ({
    admitted: false,
    failure,
    user: user ? ref(user) : null,
    byAddress,
  });
  const { email } = identity;
  const domain = email === null ? null : domainOf(email);
  const standing = domain === null ? null : addressStanding(rules, domain, identity.emailVerified);
  const verifiedEmail = standing?.verified ? email : null;

  /** The account this very identity signs in to. */
  const itsAccount = async () => {
    const [row] = await executor
      .select({ userId: identities.userId })
      .from(identities)
      .where(and(eq(identities.providerId, provider.id), eq(identities.subject, identity.subject)));
    return row;
  };

  let account: PlannedAccount;
  let known = await itsAccount();
  let owner: Account | null = null;
  if (!known && verifiedEmail !== null) {
    // Only a verified address finds an account: the account whose address it is, verified too.
    const [byEmail] = await executor
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, verifiedEmail), eq(users.emailVerified, true)));
    owner = byEmail ? await accountById(executor, byEmail.id, options.lock) : null;
    // Another first sign-in of this identity, at the same time, may have made or joined that
    // account since the first read: then it is known, and none of the rules for an address apply.
    if (owner) known = await itsAccount();
  }
  if (known) {
    const user = await accountById(executor, known.userId, options.lock);
    if (!user) return refused("expired");
    if (!user.active) return refused("deactivated", user);
    if (!claimHolds) return refused("not-admitted", user);
    account = { kind: "existing", user: ref(user) };
  } else {
    if (owner) {
      const found = owner;
      const byAddress = (failure: SignInFailure) => refused(failure, found, true);
      if (standing?.refusal) return byAddress(standing.refusal);
      const [other] = await executor
        .select({ id: identities.id })
        .from(identities)
        .where(and(eq(identities.providerId, provider.id), eq(identities.userId, owner.id)));
      if (other) return byAddress("already-connected");
      if (!claimHolds) return byAddress("not-admitted");
      if (!owner.active) return byAddress("deactivated");
      account = { kind: "joined", user: ref(owner) };
    } else {
      if (rules.newPeople === "none") return refused("not-admitted");
      if (email === null) return refused("no-email");
      if (rules.newPeople === "domains") {
        if (verifiedEmail === null) return refused("unverified-email");
        if (domain === null || !rules.domains.includes(domain)) return refused("domain-not-named");
      }
      if (!claimHolds) return refused("not-admitted");
      account = {
        kind: "created",
        name: newName(identity, email),
        email,
        emailVerified: verifiedEmail !== null,
      };
    }
  }

  const wanted = provider.groupMappings
    .filter((mapping) => holds(identity.claims[mapping.claim], mapping.value))
    .map((mapping) => mapping.groupId)
    .filter((id) => id !== EVERYONE_GROUP_ID);
  const found =
    wanted.length === 0
      ? []
      : await executor
          .select({ id: groups.id, name: groups.name })
          .from(groups)
          .where(inIds(groups.id, [...new Set(wanted)]));
  found.sort((a, b) => a.name.localeCompare(b.name));

  const attributes: UserAttributes = {};
  const removedAttributes: string[] = [];
  for (const mapping of provider.attributeMappings) {
    const value = attributeOf(identity.claims[mapping.claim]);
    if (value === null) removedAttributes.push(mapping.attribute);
    else attributes[mapping.attribute] = value;
  }
  return { admitted: true, account, verifiedEmail, groups: found, attributes, removedAttributes };
}

/**
 * Whether the plan would take Administrators from the last active
 * administrator who can sign in, who keeps it: a sign-in never leaves Novi
 * without one. Takes the administrators' lock, as every such change does.
 */
async function keepsAdministrator(
  services: Services,
  executor: Executor,
  providerId: string,
  userId: string,
  groupIds: ReadonlySet<string>,
): Promise<boolean> {
  if (groupIds.has(ADMIN_GROUP_ID)) return false;
  const held = await executor
    .select({ origin: memberships.origin })
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.groupId, ADMIN_GROUP_ID)));
  const fromProvider = held.some((row) => row.origin === providerId);
  const otherwise = held.some((row) => row.origin !== providerId);
  if (!fromProvider || otherwise) return false;
  return wouldStrandAdministrators(services, executor, {
    provider: { providerId, userId, signIn: false, memberships: true },
  });
}

/** What a trial shows of a plan. */
export async function describePlan(
  services: Services,
  provider: ProviderRules,
  plan: Plan,
): Promise<TrialDecision> {
  if (!plan.admitted) return { admitted: false, failure: plan.failure, user: plan.user };
  const account = plan.account;
  const kept =
    account.kind === "created"
      ? false
      : await services.db.transaction(async (tx) =>
          keepsAdministrator(
            services,
            tx,
            provider.id,
            account.user.id,
            new Set(plan.groups.map((group) => group.id)),
          ),
        );
  return {
    admitted: true,
    account: plan.account,
    groups: plan.groups,
    attributes: plan.attributes,
    removedAttributes: plan.removedAttributes,
    keptAdministrator: kept,
  };
}

/**
 * Acts on an admitting plan inside the transaction that starts the
 * session: makes or joins the account, records the identity, and replaces
 * what the provider gives. Raises the person's revision when anything of
 * theirs changed. Returns the account's id.
 */
export async function applyPlan(
  services: Services,
  tx: Executor,
  provider: ProviderRules,
  identity: ExternalIdentity,
  plan: Plan & { admitted: true },
  request: RequestInfo,
): Promise<string> {
  const now = services.clock.now();
  let userId: string;
  let changed = false;
  const actor = (id: string) => ({ subject: { type: "user" as const, userId: id }, request });
  if (plan.account.kind === "created") {
    ({ userId } = await insertUser(services, tx, {
      email: plan.account.email,
      emailVerified: plan.account.emailVerified,
      name: plan.account.name,
      passwordHash: null,
      grantedBy: null,
    }));
    await tx.insert(identities).values({
      id: newId(now.getTime()),
      userId,
      providerId: provider.id,
      subject: identity.subject,
      createdAt: now,
      lastSignInAt: now,
    });
    await audit(services, tx, actor(userId), {
      action: "user.admit",
      entityType: "user",
      entityId: userId,
      details: { providerId: provider.id },
    });
  } else {
    userId = plan.account.user.id;
    if (plan.account.kind === "joined") {
      await tx.insert(identities).values({
        id: newId(now.getTime()),
        userId,
        providerId: provider.id,
        subject: identity.subject,
        createdAt: now,
        lastSignInAt: now,
      });
      changed = true;
      await audit(services, tx, actor(userId), {
        action: "identity.join",
        entityType: "user",
        entityId: userId,
        details: { providerId: provider.id },
      });
    } else {
      await tx
        .update(identities)
        .set({ lastSignInAt: now })
        .where(
          and(eq(identities.providerId, provider.id), eq(identities.subject, identity.subject)),
        );
    }
    // An unverified address the provider now vouches for becomes the account's, if no one else's.
    if (plan.verifiedEmail !== null) {
      const verified = await tx
        .update(users)
        .set({ emailVerified: true })
        .where(
          and(
            eq(users.id, userId),
            eq(users.emailVerified, false),
            eq(users.email, plan.verifiedEmail),
            sql`not exists (select 1 from ${users} "o" where "o"."email" = ${plan.verifiedEmail} and "o"."email_verified")`,
          ),
        )
        .returning({ id: users.id });
      if (verified.length > 0) {
        changed = true;
        await audit(services, tx, actor(userId), {
          action: "user.verify-email",
          entityType: "user",
          entityId: userId,
          details: { providerId: provider.id },
        });
      }
    }
  }

  // Groups: the provider's memberships become exactly the mapped ones.
  const wanted = new Set(plan.groups.map((group) => group.id));
  const held = new Set(
    (
      await tx
        .select({ groupId: memberships.groupId })
        .from(memberships)
        .where(and(eq(memberships.userId, userId), eq(memberships.origin, provider.id)))
        .for("update")
    ).map((row) => row.groupId),
  );
  const add = [...wanted].filter((id) => !held.has(id));
  let remove = [...held].filter((id) => !wanted.has(id));
  if (
    remove.includes(ADMIN_GROUP_ID) &&
    (await keepsAdministrator(services, tx, provider.id, userId, wanted))
  ) {
    remove = remove.filter((id) => id !== ADMIN_GROUP_ID);
    services.logger.warn(
      "A sign-in's claims no longer give the last active administrator Administrators; they keep it.",
      { userId, providerId: provider.id },
    );
  }
  if (add.length > 0) {
    await tx.insert(memberships).values(
      add.map((groupId) => ({
        groupId,
        userId,
        origin: provider.id,
        providerId: provider.id,
        grantedBy: null,
        createdAt: now,
      })),
    );
  }
  if (remove.length > 0) {
    await tx
      .delete(memberships)
      .where(
        and(
          eq(memberships.userId, userId),
          eq(memberships.origin, provider.id),
          inIds(memberships.groupId, remove),
        ),
      );
  }
  if (add.length > 0 || remove.length > 0) {
    changed = true;
    await audit(services, tx, actor(userId), {
      action: "user.provider-groups",
      entityType: "user",
      entityId: userId,
      details: { providerId: provider.id, added: add, removed: remove },
    });
  }

  // Attributes: what the provider gave before is replaced by what it gives now.
  const [user] = await tx
    .select({ attributes: users.attributes })
    .from(users)
    .where(eq(users.id, userId))
    .for("update");
  if (!user) throw new NoviError("not-found", "The account was removed during the sign-in.");
  const owned = await tx
    .select({ name: providedAttributes.name, providerId: providedAttributes.providerId })
    .from(providedAttributes)
    .where(eq(providedAttributes.userId, userId));
  const mapped = new Set(provider.attributeMappings.map((mapping) => mapping.attribute));
  const next: UserAttributes = { ...user.attributes };
  for (const row of owned) {
    if (row.providerId === provider.id && !mapped.has(row.name)) delete next[row.name];
  }
  for (const name of plan.removedAttributes) delete next[name];
  Object.assign(next, plan.attributes);
  const checked = userAttributesSchema.safeParse(next);
  const attributes = checked.success ? checked.data : user.attributes;
  if (!checked.success) {
    services.logger.warn(
      "A sign-in's attributes were more than a person may have; none were changed.",
      {
        userId,
        providerId: provider.id,
      },
    );
  }
  const attributesChanged =
    JSON.stringify(sorted(attributes)) !== JSON.stringify(sorted(user.attributes));
  if (checked.success) {
    await tx
      .delete(providedAttributes)
      .where(
        and(eq(providedAttributes.userId, userId), eq(providedAttributes.providerId, provider.id)),
      );
    const given = Object.keys(plan.attributes);
    if (given.length > 0) {
      await tx
        .insert(providedAttributes)
        .values(given.map((name) => ({ userId, name, providerId: provider.id })))
        .onConflictDoUpdate({
          target: [providedAttributes.userId, providedAttributes.name],
          set: { providerId: provider.id },
        });
    }
    // A mapped attribute with no value is no one's now.
    if (plan.removedAttributes.length > 0) {
      await tx
        .delete(providedAttributes)
        .where(
          and(
            eq(providedAttributes.userId, userId),
            inTexts(providedAttributes.name, plan.removedAttributes),
          ),
        );
    }
  }
  if (attributesChanged) {
    changed = true;
    await audit(services, tx, actor(userId), {
      action: "user.provider-attributes",
      entityType: "user",
      entityId: userId,
      // The names only: attributes are what row policies read, and their values stay with the person.
      details: { providerId: provider.id, names: [...mapped] },
    });
  }
  await tx
    .update(users)
    .set({
      attributes,
      updatedAt: now,
      ...(changed && plan.account.kind !== "created"
        ? { revision: sql`${users.revision} + 1` }
        : {}),
    })
    .where(eq(users.id, userId));
  return userId;
}

/** An object with its keys in order, so two can be compared as text. */
function sorted(value: UserAttributes): [string, AttributeValue][] {
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
