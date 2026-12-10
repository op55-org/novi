import {
  ADMIN_GROUP_ID,
  EVERYONE_GROUP_ID,
  type MembershipOrigin,
  NoviError,
  nameSortKey,
  type OneTimeLink,
  type UserAttributes,
  type UserDetail,
} from "@novi/core";
import { and, asc, eq, ilike, ne, or, sql } from "drizzle-orm";
import { renamePersonalCollection } from "../content/personal.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import {
  cursorSeal,
  decodeCursor,
  encodeCursor,
  type KeyPart,
  likeLiteral,
  readKeyed,
} from "../db/pages.ts";
import {
  byBytes,
  collections,
  groups,
  identities,
  MANUAL_ORIGIN,
  memberships,
  providedAttributes,
  signInProviders,
  users,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import { readSignInRequired } from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import { revokePersonTokens } from "./access-tokens.ts";
import { insertUser } from "./accounts.ts";
import { issueLink, revokePersonLinks } from "./links.ts";
import { originColumns, originOf, providerOfMembership, sortOrigins } from "./memberships.ts";
import { endUserSessions, noteSessionsEnded } from "./sessions.ts";
import type { Subject } from "./subject.ts";

/**
 * People, for administrators: invite, change, deactivate and reactivate,
 * and make one-time links. Routes reach these only as administrators.
 */

/** Serializes changes that could leave no administrator; an arbitrary constant. */
export const ADMIN_LOCK = 7_366_840_113;

/**
 * Refuses when, after `userId` stops being an active administrator, none
 * would be left. Takes a transaction-scoped lock first, so two such
 * changes at once cannot each see the other's administrator.
 */
export async function assertAnotherAdmin(executor: Executor, userId: string): Promise<void> {
  if (!(await anotherAdminExists(executor, userId))) {
    throw new NoviError(
      "conflict",
      "Novi needs at least one active administrator. Make someone else an administrator first.",
    );
  }
}

/**
 * Whether an active administrator other than `userId` exists, under the
 * same transaction-scoped lock as `assertAnotherAdmin`: a sign-in that
 * would take Administrators from the last one keeps it instead.
 */
export async function anotherAdminExists(executor: Executor, userId: string): Promise<boolean> {
  await executor.execute(sql`select pg_advisory_xact_lock(${ADMIN_LOCK})`);
  const [row] = await executor
    .select({ count: sql<number>`count(distinct ${users.id})::int` })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(
      and(eq(memberships.groupId, ADMIN_GROUP_ID), eq(users.active, true), ne(users.id, userId)),
    );
  return (row?.count ?? 0) > 0;
}

/** Active administrators other than nobody: who cannot be removed or deactivated alone. */
async function activeAdminIds(executor: Executor): Promise<Set<string>> {
  const rows = await executor
    .select({ id: users.id })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.groupId, ADMIN_GROUP_ID), eq(users.active, true)));
  return new Set(rows.map((row) => row.id));
}

async function describeUsers(executor: Executor, ids?: readonly string[]): Promise<UserDetail[]> {
  const rows = await executor
    .select({
      id: users.id,
      email: users.email,
      emailVerified: users.emailVerified,
      name: users.name,
      active: users.active,
      hasPassword: sql<boolean>`${users.passwordHash} is not null`,
      attributes: users.attributes,
      revision: users.revision,
      createdAt: users.createdAt,
      lastSignInAt: users.lastSignInAt,
      personalCollectionId: collections.id,
    })
    .from(users)
    .innerJoin(collections, eq(collections.ownerId, users.id))
    .where(ids === undefined ? undefined : inIds(users.id, [...ids]))
    .orderBy(asc(users.name), asc(users.email));
  const groupRows =
    rows.length === 0
      ? []
      : await executor
          .select({
            userId: memberships.userId,
            id: groups.id,
            name: groups.name,
            ...originColumns,
          })
          .from(memberships)
          .innerJoin(groups, eq(groups.id, memberships.groupId))
          .leftJoin(signInProviders, providerOfMembership)
          .where(
            inIds(
              memberships.userId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(asc(groups.name), asc(groups.id));
  const userIds = rows.map((row) => row.id);
  const identityRows =
    userIds.length === 0
      ? []
      : await executor
          .select({
            userId: identities.userId,
            providerId: signInProviders.id,
            providerName: signInProviders.name,
            lastSignInAt: identities.lastSignInAt,
          })
          .from(identities)
          .innerJoin(signInProviders, eq(signInProviders.id, identities.providerId))
          .where(inIds(identities.userId, userIds))
          .orderBy(asc(signInProviders.name), asc(signInProviders.id));
  const providedRows =
    userIds.length === 0
      ? []
      : await executor
          .select({
            userId: providedAttributes.userId,
            name: providedAttributes.name,
            providerId: signInProviders.id,
            providerName: signInProviders.name,
          })
          .from(providedAttributes)
          .innerJoin(signInProviders, eq(signInProviders.id, providedAttributes.providerId))
          .where(inIds(providedAttributes.userId, userIds));
  const admins = await activeAdminIds(executor);
  return rows.map((row) => {
    const own = groupRows.filter((group) => group.userId === row.id);
    const isAdmin = own.some((group) => group.id === ADMIN_GROUP_ID);
    const byGroup = new Map<string, { id: string; name: string; origins: MembershipOrigin[] }>();
    for (const group of own) {
      const entry = byGroup.get(group.id) ?? { id: group.id, name: group.name, origins: [] };
      entry.origins.push(originOf(group));
      byGroup.set(group.id, entry);
    }
    return {
      id: row.id,
      email: row.email,
      emailVerified: row.emailVerified,
      name: row.name,
      active: row.active,
      hasPassword: row.hasPassword,
      isAdmin,
      attributes: row.attributes,
      revision: row.revision,
      groups: [...byGroup.values()].map((group) => ({
        ...group,
        origins: sortOrigins(group.origins),
      })),
      personalCollectionId: row.personalCollectionId,
      createdAt: row.createdAt.toISOString(),
      lastSignInAt: row.lastSignInAt?.toISOString() ?? null,
      canDeactivate: !(row.active && isAdmin && admins.size <= 1),
      identities: identityRows
        .filter((identity) => identity.userId === row.id)
        .map((identity) => ({
          providerId: identity.providerId,
          providerName: identity.providerName,
          lastSignInAt: identity.lastSignInAt?.toISOString() ?? null,
        })),
      providedAttributes: Object.fromEntries(
        providedRows
          .filter((provided) => provided.userId === row.id && provided.name in row.attributes)
          .map((provided) => [
            provided.name,
            { providerId: provided.providerId, providerName: provided.providerName },
          ]),
      ),
    };
  });
}

/** People by name, a part at a time; with `q`, those whose name, email, or group holds it. */
export async function listUsers(
  services: Pick<Services, "db" | "secrets">,
  reader: Subject,
  input: { q?: string | undefined; cursor?: string | undefined; limit?: number | undefined },
): Promise<{ users: UserDetail[]; nextCursor: string | null; total: number }> {
  const seal = cursorSeal(services.secrets, reader, "people");
  // By name as people read names (`core`'s `nameSortKey`), served by `users_name_idx`.
  const parts: KeyPart[] = [
    { expr: byBytes(users.sortKey), kind: "text", direction: "asc" },
    { expr: sql`${users.id}`, kind: "text", direction: "asc" },
  ];
  const pattern = input.q === undefined ? undefined : `%${likeLiteral(input.q)}%`;
  const where =
    pattern === undefined
      ? undefined
      : or(
          ilike(users.name, pattern),
          ilike(users.email, pattern),
          sql`exists (select 1 from ${memberships} inner join ${groups} on ${groups.id} = ${memberships.groupId} where ${memberships.userId} = ${users.id} and ${groups.name} ilike ${pattern})`,
        );
  const limit = input.limit ?? 50;
  // One more than the part, to know whether another follows.
  const read = await readKeyed<{ id: string }>(
    services.db,
    users,
    { id: users.id },
    parts,
    where,
    decodeCursor(parts, input.cursor, seal),
    limit + 1,
  );
  const part = read.slice(0, limit);
  const described = new Map(
    (part.length === 0
      ? []
      : await describeUsers(
          services.db,
          part.map((entry) => entry.row.id),
        )
    ).map((user) => [user.id, user]),
  );
  const [counted] = await services.db
    .select({ total: sql<number>`count(*)`.mapWith(Number) })
    .from(users)
    .where(where);
  const last = part.at(-1);
  return {
    users: part.flatMap((entry) => described.get(entry.row.id) ?? []),
    nextCursor: read.length > limit && last ? encodeCursor(last.key, seal) : null,
    total: counted?.total ?? 0,
  };
}

/** The names of the attributes people have, in order. */
export async function attributeNames(services: Pick<Services, "db">): Promise<string[]> {
  const rows = await services.db
    .selectDistinct({ name: sql<string>`jsonb_object_keys(${users.attributes})` })
    .from(users);
  return rows.map((row) => row.name).sort();
}

export async function getUser(executor: Executor, id: string): Promise<UserDetail> {
  const [user] = await describeUsers(executor, [id]);
  if (!user) throw new NoviError("not-found", "There is no such person.");
  return user;
}

/** Why no invitation or reset link is made while single sign-on is required. */
const linksOff = () =>
  new NoviError(
    "conflict",
    "Single sign-on is required, so Novi makes no invitation or reset links: people sign in through the provider. The recovery command on the server still makes one.",
  );

/** Why no link is made for an address a provider gave unverified: it is no one's to sign in with. */
const unverifiedLink = (name: string) =>
  new NoviError(
    "conflict",
    `${name}'s address was not verified by the provider that gave it, so it is no one's to sign in with. Set their address first.`,
  );

const linkOf = (link: { url: string; expiresAt: Date }): OneTimeLink => ({
  url: link.url,
  expiresAt: link.expiresAt.toISOString(),
});

/** Adds a person without a password and makes their invitation link. */
export async function inviteUser(
  services: Services,
  actor: Actor & { subject: { type: "user"; userId: string } },
  input: { email: string; name: string; groupIds?: string[]; attributes?: UserAttributes },
): Promise<{ user: UserDetail; invitation: OneTimeLink | null }> {
  return transaction(services.db, async (tx) => {
    // While single sign-on is required they need no link: a provider that joins their address does.
    const required = await readSignInRequired(tx);
    const { userId } = await insertUser(services, tx, {
      email: input.email,
      name: input.name,
      passwordHash: null,
      ...(input.attributes ? { attributes: input.attributes } : {}),
      ...(input.groupIds ? { groupIds: input.groupIds } : {}),
      grantedBy: actor.subject.userId,
    });
    const link = required
      ? null
      : await issueLink(services, tx, {
          kind: "invitation",
          userId,
          createdBy: actor.subject.userId,
        });
    await audit(services, tx, actor, {
      action: "user.invite",
      entityType: "user",
      entityId: userId,
      details: { groups: input.groupIds ?? [], link: link !== null },
    });
    return { user: await getUser(tx, userId), invitation: link === null ? null : linkOf(link) };
  });
}

/**
 * Raises the revision of people whose groups or details changed other than
 * through `updateUser`, so a form started from an older read meets a
 * conflict instead of undoing the change.
 */
export async function raisePersonRevision(
  executor: Executor,
  userIds: readonly string[],
): Promise<void> {
  if (userIds.length === 0) return;
  await executor
    .update(users)
    .set({ revision: sql`${users.revision} + 1` })
    .where(inIds(users.id, [...new Set(userIds)]));
}

/**
 * Holds people's rows for the transaction, in order of id. Changes to
 * people and their memberships take their locks in one order (the person,
 * then their memberships, then the last administrator's lock), so that
 * two of them made at once wait for each other instead of each holding
 * what the other needs.
 */
export async function holdPeople(executor: Executor, userIds: readonly string[]): Promise<void> {
  const ids = [...new Set(userIds)].sort();
  if (ids.length === 0) return;
  await executor
    .select({ id: users.id })
    .from(users)
    .where(inIds(users.id, ids))
    .orderBy(asc(users.id))
    .for("no key update");
}

/**
 * Replaces the memberships an administrator gave a person with `groupIds`,
 * leaving those a sign-in provider gives. Leaving Administrators altogether
 * needs another active administrator.
 */
async function setChosenGroups(
  services: Services,
  tx: Executor,
  actor: Actor & { subject: { type: "user"; userId: string } },
  userId: string,
  groupIds: readonly string[],
): Promise<void> {
  const wanted = [...new Set(groupIds)];
  if (wanted.includes(EVERYONE_GROUP_ID)) {
    throw new NoviError("invalid-request", "Everyone already holds every person; leave it out.");
  }
  if (wanted.length > 0) {
    const found = await tx.select({ id: groups.id }).from(groups).where(inIds(groups.id, wanted));
    if (found.length !== wanted.length) {
      throw new NoviError("invalid-request", "One of the chosen groups does not exist.");
    }
  }
  const held = await tx
    .select({ groupId: memberships.groupId, origin: memberships.origin })
    .from(memberships)
    .where(eq(memberships.userId, userId))
    .for("update");
  const chosen = new Set(
    held.filter((row) => row.origin === MANUAL_ORIGIN).map((row) => row.groupId),
  );
  const add = wanted.filter((id) => !chosen.has(id));
  const remove = [...chosen].filter((id) => !wanted.includes(id));
  const keptAdmin = held.some(
    (row) => row.groupId === ADMIN_GROUP_ID && row.origin !== MANUAL_ORIGIN,
  );
  if (remove.includes(ADMIN_GROUP_ID) && !keptAdmin) await assertAnotherAdmin(tx, userId);
  const now = services.clock.now();
  if (add.length > 0) {
    await tx.insert(memberships).values(
      add.map((groupId) => ({
        groupId,
        userId,
        origin: MANUAL_ORIGIN,
        grantedBy: actor.subject.userId,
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
          eq(memberships.origin, MANUAL_ORIGIN),
          inIds(memberships.groupId, remove),
        ),
      );
  }
  for (const [action, ids] of [
    ["group.add-member", add],
    ["group.remove-member", remove],
  ] as const) {
    for (const groupId of ids) {
      await audit(services, tx, actor, {
        action,
        entityType: "group",
        entityId: groupId,
        details: { userId },
      });
    }
  }
}

/**
 * Changes what is given of a person at once, in one transaction: email,
 * name, attributes (replaced whole), whether they are active, and the groups
 * an administrator chose. `revision` is the one the change was started
 * from; a change over a newer one is refused with `conflict`, so one
 * administrator cannot silently undo another's.
 */
export async function updateUser(
  services: Services,
  actor: Actor & { subject: { type: "user"; userId: string } },
  id: string,
  changes: {
    revision: number;
    email?: string;
    name?: string;
    attributes?: UserAttributes;
    active?: boolean;
    groupIds?: string[];
  },
): Promise<UserDetail> {
  return transaction(services.db, async (tx) => {
    // An email is a key others refer to: changing it takes the stronger lock.
    const [current] = await tx
      .select()
      .from(users)
      .where(eq(users.id, id))
      .for(changes.email !== undefined ? "update" : "no key update");
    if (!current) throw new NoviError("not-found", "There is no such person.");
    if (current.revision !== changes.revision) {
      throw new NoviError(
        "conflict",
        `Someone changed ${current.name} while you were editing. Reload them and make your changes again.`,
      );
    }
    if (changes.attributes !== undefined) {
      await assertProvidedKept(tx, id, current.attributes, changes.attributes);
    }
    const now = services.clock.now();
    const deactivating = changes.active === false && current.active;
    const reactivating = changes.active === true && !current.active;
    if (deactivating) await assertAnotherAdmin(tx, id);
    try {
      await tx
        .update(users)
        .set({
          // An address an administrator sets is theirs to vouch for.
          ...(changes.email !== undefined ? { email: changes.email, emailVerified: true } : {}),
          ...(changes.name !== undefined
            ? { name: changes.name, sortKey: nameSortKey(changes.name) }
            : {}),
          ...(changes.attributes !== undefined ? { attributes: changes.attributes } : {}),
          ...(changes.active !== undefined
            ? { active: changes.active, deactivatedAt: changes.active ? null : now }
            : {}),
          revision: current.revision + 1,
          updatedAt: now,
        })
        .where(eq(users.id, id));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new NoviError("conflict", `Someone with the email ${changes.email} already exists.`);
      }
      throw error;
    }
    if (changes.groupIds !== undefined) {
      await setChosenGroups(services, tx, actor, id, changes.groupIds);
    }
    if (changes.name !== undefined && changes.name !== current.name) {
      await renamePersonalCollection(tx, now, { id, name: changes.name });
    }
    if (deactivating) {
      await endUserSessions(tx, id);
      // A link or token made before stays dead once they are reactivated.
      await revokePersonLinks(tx, id);
      await revokePersonTokens(
        tx,
        id,
        actor.subject.type === "user" ? actor.subject.userId : null,
        now,
      );
    }
    const changed = Object.keys(changes).filter(
      (key) => key !== "attributes" && key !== "revision",
    );
    await audit(services, tx, actor, {
      action: deactivating ? "user.deactivate" : reactivating ? "user.reactivate" : "user.update",
      entityType: "user",
      entityId: id,
      details: {
        changed,
        attributesChanged: changes.attributes !== undefined,
      },
    });
    return getUser(tx, id);
  });
}

/**
 * Refuses a change of attributes that changes or removes one a sign-in
 * provider gives: those are replaced at each sign-in through it, and row
 * policies read them, so they are not edited by hand.
 */
async function assertProvidedKept(
  executor: Executor,
  userId: string,
  before: UserAttributes,
  after: UserAttributes,
): Promise<void> {
  const provided = await executor
    .select({ name: providedAttributes.name, providerName: signInProviders.name })
    .from(providedAttributes)
    .innerJoin(signInProviders, eq(signInProviders.id, providedAttributes.providerId))
    .where(eq(providedAttributes.userId, userId));
  for (const { name, providerName } of provided) {
    if (!(name in before)) continue;
    if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) {
      throw new NoviError(
        "invalid-request",
        `${providerName} gives the attribute ${name}; it changes when they sign in through it, not here.`,
        { details: { field: "attributes" } },
      );
    }
  }
}

/** A new invitation link for someone who has not set a password yet. */
export async function reinviteUser(
  services: Services,
  actor: Actor & { subject: { type: "user"; userId: string } },
  id: string,
): Promise<OneTimeLink> {
  return transaction(services.db, async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, id));
    if (!user) throw new NoviError("not-found", "There is no such person.");
    if (user.passwordHash !== null) {
      throw new NoviError(
        "conflict",
        `${user.name} has already set a password. Make a password reset link instead.`,
      );
    }
    if (!user.active) {
      throw new NoviError("conflict", `${user.name} is deactivated. Reactivate them first.`);
    }
    if (!user.emailVerified) throw unverifiedLink(user.name);
    if (await readSignInRequired(tx)) throw linksOff();
    const link = await issueLink(services, tx, {
      kind: "invitation",
      userId: id,
      createdBy: actor.subject.userId,
    });
    await audit(services, tx, actor, { action: "user.invite", entityType: "user", entityId: id });
    return linkOf(link);
  });
}

/** A one-time link that lets a person choose a new password. */
export async function passwordResetLink(
  services: Services,
  actor: Actor & { subject: { type: "user"; userId: string } },
  id: string,
): Promise<OneTimeLink> {
  return transaction(services.db, async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, id));
    if (!user) throw new NoviError("not-found", "There is no such person.");
    if (!user.active) {
      throw new NoviError("conflict", `${user.name} is deactivated. Reactivate them first.`);
    }
    if (!user.emailVerified) throw unverifiedLink(user.name);
    if (await readSignInRequired(tx)) throw linksOff();
    const link = await issueLink(services, tx, {
      kind: "password-reset",
      userId: id,
      createdBy: actor.subject.userId,
    });
    await audit(services, tx, actor, {
      action: "user.password-reset-link",
      entityType: "user",
      entityId: id,
    });
    return linkOf(link);
  });
}

/** Ends every session of a person. */
export async function signOutUserEverywhere(
  services: Services,
  actor: Actor,
  id: string,
): Promise<void> {
  await transaction(services.db, async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, id));
    if (!user) throw new NoviError("not-found", "There is no such person.");
    await endUserSessions(tx, id);
    await noteSessionsEnded(tx, [id], services.clock.now());
    await audit(services, tx, actor, {
      action: "user.sign-out-everywhere",
      entityType: "user",
      entityId: id,
    });
  });
}
