import {
  ADMIN_GROUP_ID,
  EVERYONE_GROUP_ID,
  type GroupDetail,
  type GroupMember,
  NoviError,
  newId,
} from "@novi/core";
import { and, asc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { raiseGroupGrants } from "../access/grants.ts";
import type { Executor } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import { groups, MANUAL_ORIGIN, memberships, signInProviders, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import {
  ANOTHER_ADMINISTRATOR,
  administratorsWhoCanSignIn,
  assertAdministratorRemains,
} from "./administrators.ts";
import { originColumns, originOf, providerOfMembership, sortOrigins } from "./memberships.ts";
import { holdPeople, raisePersonRevision } from "./people.ts";

/**
 * Groups and their members, for administrators. Everyone and
 * Administrators are built in: they cannot be renamed or deleted, and
 * Everyone has no member rows because every person is in it.
 */

const kindOf = (id: string): GroupDetail["kind"] =>
  id === EVERYONE_GROUP_ID ? "everyone" : id === ADMIN_GROUP_ID ? "administrators" : "custom";

const isBuiltIn = (id: string) => id === EVERYONE_GROUP_ID || id === ADMIN_GROUP_ID;

async function describeGroups(executor: Executor, id?: string): Promise<GroupDetail[]> {
  const rows = await executor
    .select({
      id: groups.id,
      name: groups.name,
      description: groups.description,
      revision: groups.revision,
      // Written with aliases: Drizzle leaves columns of a one-table query unqualified, which
      // inside the subquery would name its own tables' columns instead of the group's.
      memberCount: sql<number>`(
        case when "groups"."id" = ${EVERYONE_GROUP_ID}
          then (select count(*) from "users" "u" where "u"."active")
          else (select count(distinct "m"."user_id") from "memberships" "m"
                join "users" "u" on "u"."id" = "m"."user_id"
                where "m"."group_id" = "groups"."id" and "u"."active")
        end)::int`,
    })
    .from(groups)
    .where(id === undefined ? undefined : eq(groups.id, id))
    .orderBy(asc(groups.name));
  const order = (groupId: string) =>
    groupId === EVERYONE_GROUP_ID ? 0 : groupId === ADMIN_GROUP_ID ? 1 : 2;
  rows.sort((a, b) => order(a.id) - order(b.id));
  return rows.map((row) => ({
    ...row,
    kind: kindOf(row.id),
    canEdit: !isBuiltIn(row.id),
    canDelete: !isBuiltIn(row.id),
    canManageMembers: row.id !== EVERYONE_GROUP_ID,
  }));
}

export async function listGroups(services: Pick<Services, "db">): Promise<GroupDetail[]> {
  return describeGroups(services.db);
}

async function getGroup(executor: Executor, id: string): Promise<GroupDetail> {
  const [group] = await describeGroups(executor, id);
  if (!group) throw new NoviError("not-found", "There is no such group.");
  return group;
}

const nameTaken = (name: string) =>
  new NoviError("conflict", `A group named "${name}" already exists.`);

export async function createGroup(
  services: Services,
  actor: Actor,
  input: { name: string; description?: string | null },
): Promise<GroupDetail> {
  return transaction(services.db, async (tx) => {
    const now = services.clock.now();
    const id = newId(now.getTime());
    try {
      await tx.insert(groups).values({
        id,
        name: input.name,
        description: input.description ?? null,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw nameTaken(input.name);
      throw error;
    }
    await audit(services, tx, actor, {
      action: "group.create",
      entityType: "group",
      entityId: id,
      details: { name: input.name },
    });
    return getGroup(tx, id);
  });
}

export async function updateGroup(
  services: Services,
  actor: Actor,
  id: string,
  /** `revision` is the one the change was started from. */
  changes: { revision: number; name?: string; description?: string | null },
): Promise<GroupDetail> {
  const { revision, ...changed } = changes;
  return transaction(services.db, async (tx) => {
    const [current] = await tx
      .select({ name: groups.name, revision: groups.revision })
      .from(groups)
      .where(eq(groups.id, id))
      .for("no key update");
    if (!current) throw new NoviError("not-found", "There is no such group.");
    if (current.revision !== revision) {
      throw new NoviError(
        "conflict",
        `Someone changed ${current.name} while you were editing. Reload it and make your changes again.`,
      );
    }
    if (isBuiltIn(id) && changed.name !== undefined) {
      throw new NoviError("forbidden", "Built-in groups keep their names.");
    }
    try {
      await tx
        .update(groups)
        .set({
          ...(changed.name !== undefined ? { name: changed.name } : {}),
          ...(changed.description !== undefined ? { description: changed.description } : {}),
          revision: current.revision + 1,
          updatedAt: services.clock.now(),
        })
        .where(eq(groups.id, id));
    } catch (error) {
      if (isUniqueViolation(error) && changes.name !== undefined) throw nameTaken(changes.name);
      throw error;
    }
    await audit(services, tx, actor, {
      action: "group.update",
      entityType: "group",
      entityId: id,
      details: { changed: Object.keys(changed) },
    });
    return getGroup(tx, id);
  });
}

export async function deleteGroup(services: Services, actor: Actor, id: string): Promise<void> {
  if (isBuiltIn(id)) {
    throw new NoviError(
      "forbidden",
      "Everyone and Administrators are built in and cannot be deleted.",
    );
  }
  await transaction(services.db, async (tx) => {
    const group = await getGroup(tx, id);
    // Its members' groups change with it: their rows first, then the memberships (`holdPeople`).
    const members = await tx
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(eq(memberships.groupId, id));
    const memberIds = members.map((row) => row.userId);
    await holdPeople(tx, memberIds);
    await raisePersonRevision(tx, memberIds);
    await raiseGroupGrants(tx, id, services.clock.now());
    await tx.delete(groups).where(eq(groups.id, id));
    await audit(services, tx, actor, {
      action: "group.delete",
      entityType: "group",
      entityId: id,
      details: { name: group.name },
    });
  });
}

export async function listMembers(
  services: Pick<Services, "db" | "signIn" | "config">,
  id: string,
): Promise<GroupMember[]> {
  await getGroup(services.db, id);
  if (id === EVERYONE_GROUP_ID) return [];
  const addedBy = alias(users, "added_by");
  const rows = await services.db
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      emailVerified: users.emailVerified,
      active: users.active,
      ...originColumns,
      addedById: addedBy.id,
      addedByName: addedBy.name,
      addedAt: memberships.createdAt,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .leftJoin(addedBy, eq(addedBy.id, memberships.grantedBy))
    .leftJoin(signInProviders, providerOfMembership)
    .where(eq(memberships.groupId, id))
    .orderBy(asc(users.name), asc(users.id), asc(memberships.createdAt));
  const byUser = new Map<string, typeof rows>();
  for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);
  // Counted without the administrators' lock: removing counts again under it.
  const able =
    id === ADMIN_GROUP_ID ? await administratorsWhoCanSignIn(services, services.db, null) : [];
  return [...byUser.values()].map((own) => {
    const [first] = own as [(typeof own)[number], ...typeof own];
    const manual = own.find((row) => row.origin === MANUAL_ORIGIN);
    // Removing takes away only an administrator's membership; another origin keeps them in.
    const strands = own.length === 1 && able.length === 1 && able[0] === first.userId;
    return {
      user: {
        id: first.userId,
        name: first.name,
        email: first.email,
        emailVerified: first.emailVerified,
        active: first.active,
      },
      origins: sortOrigins(own.map(originOf)),
      addedBy:
        manual?.addedById == null || manual.addedByName == null
          ? null
          : { id: manual.addedById, name: manual.addedByName },
      addedAt: first.addedAt.toISOString(),
      canRemove: manual !== undefined && !strands,
    };
  });
}

export async function addMember(
  services: Services,
  actor: Actor & { subject: { type: "user"; userId: string } },
  groupId: string,
  userId: string,
): Promise<void> {
  if (groupId === EVERYONE_GROUP_ID) {
    throw new NoviError("invalid-request", "Everyone already holds every person.");
  }
  await transaction(services.db, async (tx) => {
    await getGroup(tx, groupId);
    // The person, then their memberships (`holdPeople`).
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for("no key update");
    if (!user) throw new NoviError("not-found", "There is no such person.");
    const inserted = await tx
      .insert(memberships)
      .values({
        groupId,
        userId,
        origin: MANUAL_ORIGIN,
        grantedBy: actor.subject.userId,
        createdAt: services.clock.now(),
      })
      .onConflictDoNothing()
      .returning({ userId: memberships.userId });
    if (inserted.length > 0) {
      await raisePersonRevision(tx, [userId]);
      await audit(services, tx, actor, {
        action: "group.add-member",
        entityType: "group",
        entityId: groupId,
        details: { userId },
      });
    }
  });
}

export async function removeMember(
  services: Services,
  actor: Actor,
  groupId: string,
  userId: string,
): Promise<void> {
  if (groupId === EVERYONE_GROUP_ID) {
    throw new NoviError(
      "invalid-request",
      "Everyone holds every person; deactivate someone to keep them out.",
    );
  }
  await transaction(services.db, async (tx) => {
    await getGroup(tx, groupId);
    // The person, then their memberships (`holdPeople`).
    await holdPeople(tx, [userId]);
    const held = await tx
      .select({ origin: memberships.origin })
      .from(memberships)
      .where(and(eq(memberships.groupId, groupId), eq(memberships.userId, userId)))
      .for("update");
    if (!held.some((row) => row.origin === MANUAL_ORIGIN)) {
      if (held.length === 0) return;
      throw new NoviError(
        "conflict",
        "A sign-in provider puts this person in the group; change the provider's group mappings instead.",
      );
    }
    if (groupId === ADMIN_GROUP_ID) {
      // Another origin of theirs keeps them in, which the rule counts.
      const [person] = await tx
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, userId));
      await assertAdministratorRemains(
        services,
        tx,
        { removesChosenAdministrators: [userId] },
        `Taking ${person?.name ?? "them"} out of Administrators`,
        ANOTHER_ADMINISTRATOR,
      );
    }
    const removed = await tx
      .delete(memberships)
      .where(
        and(
          eq(memberships.groupId, groupId),
          eq(memberships.userId, userId),
          eq(memberships.origin, MANUAL_ORIGIN),
        ),
      )
      .returning({ userId: memberships.userId });
    if (removed.length === 0) return;
    await raisePersonRevision(tx, [userId]);
    await audit(services, tx, actor, {
      action: "group.remove-member",
      entityType: "group",
      entityId: groupId,
      details: { userId },
    });
  });
}
