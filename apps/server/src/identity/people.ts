import {
  ADMIN_GROUP_ID,
  type MembershipOrigin,
  NoviError,
  type OneTimeLink,
  type UserAttributes,
  type UserDetail,
} from "@novi/core";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { renamePersonalCollection } from "../content/personal.ts";
import type { Executor } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import { collections, groups, memberships, signInProviders, users } from "../db/schema.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { insertUser } from "./accounts.ts";
import { issueLink } from "./links.ts";
import { originColumns, originOf, providerOfMembership, sortOrigins } from "./memberships.ts";
import { endUserSessions } from "./sessions.ts";

/**
 * People, for administrators: invite, change, deactivate and reactivate,
 * and make one-time links. Routes reach these only as administrators.
 */

/** Serializes changes that could leave no administrator; an arbitrary constant. */
const ADMIN_LOCK = 7_366_840_113;

/**
 * Refuses when, after `userId` stops being an active administrator, none
 * would be left. Takes a transaction-scoped lock first, so two such
 * changes at once cannot each see the other's administrator.
 */
export async function assertAnotherAdmin(executor: Executor, userId: string): Promise<void> {
  await executor.execute(sql`select pg_advisory_xact_lock(${ADMIN_LOCK})`);
  const [row] = await executor
    .select({ count: sql<number>`count(distinct ${users.id})::int` })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(
      and(eq(memberships.groupId, ADMIN_GROUP_ID), eq(users.active, true), ne(users.id, userId)),
    );
  if ((row?.count ?? 0) === 0) {
    throw new NoviError(
      "conflict",
      "Novi needs at least one active administrator. Make someone else an administrator first.",
    );
  }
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
      name: users.name,
      active: users.active,
      hasPassword: sql<boolean>`${users.passwordHash} is not null`,
      attributes: users.attributes,
      createdAt: users.createdAt,
      lastSignInAt: users.lastSignInAt,
      personalCollectionId: collections.id,
    })
    .from(users)
    .innerJoin(collections, eq(collections.ownerId, users.id))
    .where(ids === undefined ? undefined : inArray(users.id, [...ids]))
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
            inArray(
              memberships.userId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(asc(groups.name), asc(groups.id));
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
      name: row.name,
      active: row.active,
      hasPassword: row.hasPassword,
      isAdmin,
      attributes: row.attributes,
      groups: [...byGroup.values()].map((group) => ({
        ...group,
        origins: sortOrigins(group.origins),
      })),
      personalCollectionId: row.personalCollectionId,
      createdAt: row.createdAt.toISOString(),
      lastSignInAt: row.lastSignInAt?.toISOString() ?? null,
      canDeactivate: !(row.active && isAdmin && admins.size <= 1),
    };
  });
}

export async function listUsers(services: Pick<Services, "db">): Promise<UserDetail[]> {
  return describeUsers(services.db);
}

export async function getUser(executor: Executor, id: string): Promise<UserDetail> {
  const [user] = await describeUsers(executor, [id]);
  if (!user) throw new NoviError("not-found", "There is no such person.");
  return user;
}

const linkOf = (link: { url: string; expiresAt: Date }): OneTimeLink => ({
  url: link.url,
  expiresAt: link.expiresAt.toISOString(),
});

/** Adds a person without a password and makes their invitation link. */
export async function inviteUser(
  services: Services,
  actor: Actor & { subject: { type: "user"; userId: string } },
  input: { email: string; name: string; groupIds?: string[]; attributes?: UserAttributes },
): Promise<{ user: UserDetail; invitation: OneTimeLink }> {
  return services.db.transaction(async (tx) => {
    const { userId } = await insertUser(services, tx, {
      email: input.email,
      name: input.name,
      passwordHash: null,
      ...(input.attributes ? { attributes: input.attributes } : {}),
      ...(input.groupIds ? { groupIds: input.groupIds } : {}),
      grantedBy: actor.subject.userId,
    });
    const link = await issueLink(services, tx, {
      kind: "invitation",
      userId,
      createdBy: actor.subject.userId,
    });
    await audit(services, tx, actor, {
      action: "user.invite",
      entityType: "user",
      entityId: userId,
      details: { groups: input.groupIds ?? [] },
    });
    return { user: await getUser(tx, userId), invitation: linkOf(link) };
  });
}

/** Changes a person's email, name, attributes, or whether they are active. */
export async function updateUser(
  services: Services,
  actor: Actor,
  id: string,
  changes: { email?: string; name?: string; attributes?: UserAttributes; active?: boolean },
): Promise<UserDetail> {
  return services.db.transaction(async (tx) => {
    const [current] = await tx.select().from(users).where(eq(users.id, id)).for("update");
    if (!current) throw new NoviError("not-found", "There is no such person.");
    const now = services.clock.now();
    const deactivating = changes.active === false && current.active;
    const reactivating = changes.active === true && !current.active;
    if (deactivating) await assertAnotherAdmin(tx, id);
    try {
      await tx
        .update(users)
        .set({
          ...(changes.email !== undefined ? { email: changes.email } : {}),
          ...(changes.name !== undefined ? { name: changes.name } : {}),
          ...(changes.attributes !== undefined ? { attributes: changes.attributes } : {}),
          ...(changes.active !== undefined
            ? { active: changes.active, deactivatedAt: changes.active ? null : now }
            : {}),
          updatedAt: now,
        })
        .where(eq(users.id, id));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new NoviError("conflict", `Someone with the email ${changes.email} already exists.`);
      }
      throw error;
    }
    if (changes.name !== undefined && changes.name !== current.name) {
      await renamePersonalCollection(tx, now, { id, name: changes.name });
    }
    if (deactivating) await endUserSessions(tx, id);
    const changed = Object.keys(changes).filter((key) => key !== "attributes");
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

/** A new invitation link for someone who has not set a password yet. */
export async function reinviteUser(
  services: Services,
  actor: Actor & { subject: { type: "user"; userId: string } },
  id: string,
): Promise<OneTimeLink> {
  return services.db.transaction(async (tx) => {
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
  return services.db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, id));
    if (!user) throw new NoviError("not-found", "There is no such person.");
    if (!user.active) {
      throw new NoviError("conflict", `${user.name} is deactivated. Reactivate them first.`);
    }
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
  await services.db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, id));
    if (!user) throw new NoviError("not-found", "There is no such person.");
    await endUserSessions(tx, id);
    await audit(services, tx, actor, {
      action: "user.sign-out-everywhere",
      entityType: "user",
      entityId: id,
    });
  });
}
