import {
  ADMIN_GROUP_ID,
  EVERYONE_GROUP_ID,
  type HistoryTarget,
  NoviError,
  type ParameterValues,
  type UserAttributes,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import type { ReportAccess } from "../access/report.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { collections, memberships, users } from "../db/schema.ts";
import type { Invocation } from "./invocation.ts";

/**
 * Access rules take a subject, never a raw user id. An agent or a public
 * link carries the person it acts for with an invocation narrowing every
 * decision. The publisher's groups and attributes are read at each visit.
 */

/** What a published copy can read under its maker's ceiling. */
export interface LinkInvocation {
  id: string;
  publicationId: string;
  lifetime: number;
  sources: ReadonlySet<string>;
  tables: ReadonlySet<string>;
  nativeSources: ReadonlySet<string>;
}

/** A person, possibly narrowed to an agent or a public page. */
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
  link?: LinkInvocation;
  /** The item and saved question revisions in one report, read as its recipient. */
  report?: {
    access?: ReportAccess | undefined;
    sending: string;
    item: HistoryTarget;
    parameters: ParameterValues;
    csv: boolean;
    questions: ReadonlyMap<string, number>;
  };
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
 * agent or link acts within its person’s ceiling and the limits of its
 * invocation (`access/checker.ts`).
 */
export function isAdministrator(subject: Subject): boolean {
  return (
    subject.type === "system" ||
    (subject.isAdmin && subject.invocation === null && !subject.link && !subject.report)
  );
}

/**
 * Takes a person's own row until `tx` ends, for something they make that
 * is counted against what one person may have, so two of theirs are
 * counted one after the other. Refuses when they were deactivated, or
 * removed for good, since their request was let in: what they made then
 * would come alive if they were reactivated, or belong to nobody.
 */
export async function holdPerson(
  tx: Executor,
  userId: string,
  lock: "update" | "no key update" = "update",
): Promise<void> {
  const [person] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.active, true)))
    .for(lock);
  if (!person) {
    throw new NoviError(
      "unauthenticated",
      "You can no longer sign in here, so nothing was made. Ask an administrator.",
    );
  }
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
  return (await loadUserSubjects(db, [userId], sessionId)).get(userId) ?? null;
}

/** Active people and all their memberships at the current reading. */
export async function loadUserSubjects(
  db: Executor,
  ids: string[],
  sessionId: string | null = null,
) {
  const people = await db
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
    .where(and(inIds(users.id, ids), eq(users.active, true)));
  const rows = await db
    .select({ userId: memberships.userId, groupId: memberships.groupId })
    .from(memberships)
    .where(inIds(memberships.userId, ids));
  const groups = new Map<string, Set<string>>();
  for (const { userId, groupId } of rows) {
    const set = groups.get(userId) ?? new Set<string>();
    set.add(groupId);
    groups.set(userId, set);
  }
  const subjects = new Map<string, UserSubject>();
  for (const user of people) {
    const groupIds = groups.get(user.id) ?? new Set<string>();
    groupIds.add(EVERYONE_GROUP_ID);
    subjects.set(user.id, {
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
    });
  }
  return subjects;
}
