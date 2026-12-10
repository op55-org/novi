import { ADMIN_GROUP_ID, EVERYONE_GROUP_ID, type UserAttributes } from "@novi/core";
import { and, eq } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { collections, memberships, users } from "../db/schema.ts";
import type { Invocation } from "./invocation.ts";

/**
 * Who is asking. Access rules take a subject, never a raw user id, so other
 * kinds of caller (an embedded view, a public link) can be added as members
 * of this union with their own rules. An agent is not a kind of its own: it
 * is the person it acts for, with an invocation that narrows every decision.
 */

/** A signed-in person, or an agent acting for one. */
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
  /** The session the request came with; null when acting outside a request or for an agent. */
  sessionId: string | null;
  /**
   * The agent acting for the person, when one is: what the person allowed
   * it. Null for the person themselves. The access checker narrows every
   * decision by it.
   */
  invocation: Invocation | null;
}

/** The server itself, running scheduled work. It passes every access check. */
export interface SystemSubject {
  type: "system";
  /** What it is doing, for the audit log (`sync`). */
  purpose: string;
}

export type Subject = UserSubject | SystemSubject;

export const systemSubject = (purpose: string): SystemSubject => ({ type: "system", purpose });

/**
 * Whether a subject passes every check: administrators and the system. An
 * agent acting for an administrator does not: it is decided as its person
 * is, then narrowed (`access/checker.ts`).
 */
export function isAdministrator(subject: Subject): boolean {
  return subject.type === "system" || (subject.isAdmin && subject.invocation === null);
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
    invocation: null,
  };
}
