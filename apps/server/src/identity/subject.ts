import { ADMIN_GROUP_ID, EVERYONE_GROUP_ID, type UserAttributes } from "@novi/core";
import { and, eq } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { collections, memberships, users } from "../db/schema.ts";

/**
 * Who is asking. Access rules take a subject, never a raw user id, so other
 * kinds of caller (an API key, an embedded view, a public link) can be
 * added as members of this union with their own rules.
 */

/** A signed-in person. */
export interface UserSubject {
  type: "user";
  userId: string;
  email: string;
  name: string;
  /** Their groups, Everyone always included. */
  groupIds: ReadonlySet<string>;
  isAdmin: boolean;
  attributes: UserAttributes;
  personalCollectionId: string;
  /** The session the request came with; null when acting outside a request. */
  sessionId: string | null;
}

/** The server itself, running scheduled work. It passes every access check. */
export interface SystemSubject {
  type: "system";
  /** What it is doing, for the audit log (`sync`). */
  purpose: string;
}

export type Subject = UserSubject | SystemSubject;

export const systemSubject = (purpose: string): SystemSubject => ({ type: "system", purpose });

/** Whether a subject passes every check: administrators and the system. */
export function isAdministrator(subject: Subject): boolean {
  return subject.type === "system" || subject.isAdmin;
}

/**
 * Loads an active user as a subject, with their groups and attributes.
 * Returns null for a missing or deactivated user.
 */
export async function loadUserSubject(
  db: Executor,
  userId: string,
  sessionId: string | null,
): Promise<UserSubject | null> {
  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      attributes: users.attributes,
      active: users.active,
      personalCollectionId: collections.id,
    })
    .from(users)
    .innerJoin(collections, eq(collections.ownerId, users.id))
    .where(and(eq(users.id, userId), eq(users.active, true)));
  if (!user) return null;
  const rows = await db
    .select({ groupId: memberships.groupId })
    .from(memberships)
    .where(eq(memberships.userId, userId));
  const groupIds = new Set([EVERYONE_GROUP_ID, ...rows.map((row) => row.groupId)]);
  return {
    type: "user",
    userId: user.id,
    email: user.email,
    name: user.name,
    groupIds,
    isAdmin: groupIds.has(ADMIN_GROUP_ID),
    attributes: user.attributes,
    personalCollectionId: user.personalCollectionId,
    sessionId,
  };
}
