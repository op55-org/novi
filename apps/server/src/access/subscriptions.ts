import {
  type ContentLevel,
  EVERYONE_GROUP_ID,
  type HistoryTarget,
  NoviError,
  type SubscriptionSpec,
} from "@novi/core";
import { and, eq, exists, or, sql } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { deliveries, groups, memberships, subscriptions, users } from "../db/schema.ts";
import { deliveryAddress } from "../identity/delivery.ts";
import { isAdministrator, type Subject, type UserSubject } from "../identity/subject.ts";
import { hashToken } from "../platform/tokens.ts";
import { accessFor } from "./checker.ts";
import { knownByName } from "./readers.ts";
import type { ReportAccess } from "./report.ts";

/** Access facts for one item or one existing subscription. */
export interface SubscriptionFacts {
  level?: ContentLevel;
  ownerId?: string;
  recipient?: boolean;
}
/** Agent tokens and narrowed report or public readers cannot manage delivery. */
export function maySubscribe(
  subject: Subject,
  action: "self" | "others" | "manage" | "receive" | "admin" | "list",
  facts: SubscriptionFacts = {},
): boolean {
  if (subject.type !== "user" || subject.invocation || subject.link || subject.report) return false;
  switch (action) {
    case "list":
      return true;
    case "admin":
      return isAdministrator(subject);
    case "manage":
      return isAdministrator(subject) || subject.userId === facts.ownerId;
    case "receive":
      return facts.recipient === true;
    case "self":
      return facts.level === "view" || facts.level === "edit";
    case "others":
      return facts.level === "edit";
  }
}

/** Addressing is independent of opting out, so Account can offer receiving again. */
export function addressed(subject: UserSubject) {
  return sql<boolean>`(${subscriptions.spec}->'people' ? ${subject.userId} or ${subscriptions.spec}->'groups' ?| ${sql.param([...subject.groupIds])}::text[])`;
}

/** Search, resolving saved choices and validation all use these predicates. */
export async function nameable(
  db: Executor,
  subject: UserSubject,
  facts: SubscriptionFacts & { collectionId: string },
) {
  const others = maySubscribe(subject, "others", facts);
  const checker = accessFor({ db }, subject);
  const known = others ? await knownByName(checker, facts.collectionId) : new Set<string>();
  const shared = [...subject.groupIds].filter((id) => id !== EVERYONE_GROUP_ID);
  return {
    people: and(
      eq(users.active, true),
      others && checker.isAdmin
        ? undefined
        : or(
            eq(users.id, subject.userId),
            others
              ? exists(
                  db
                    .select({ userId: memberships.userId })
                    .from(memberships)
                    .where(
                      and(eq(memberships.userId, users.id), inIds(memberships.groupId, shared)),
                    ),
                )
              : undefined,
          ),
    ),
    groups: known === "all" ? undefined : inIds(groups.id, [...known]),
  };
}

/** A bearer can stop just this delivery's subscription for its original recipient. */
export async function deliveryAccess(
  db: Executor,
  token: string,
  subject: UserSubject | null,
  undo: boolean,
) {
  const hash = hashToken(token);
  // One lookup and one refusal for every unusable link, including a receipt
  // kept for audit after its schedule or recipient has gone.
  const [row] = await db
    .select({ userId: deliveries.userId, subscription: subscriptions })
    .from(deliveries)
    .innerJoin(subscriptions, eq(subscriptions.id, deliveries.subscriptionId))
    .innerJoin(users, eq(users.id, deliveries.userId))
    .where(
      and(
        or(eq(deliveries.tokenHash, hash), eq(deliveries.retryTokenHash, hash)),
        eq(users.active, true),
        or(
          sql`${subscriptions.spec}->'people' ? ${users.id}::text`,
          sql`${subscriptions.spec}->'groups' ? ${EVERYONE_GROUP_ID}`,
          exists(
            db
              .select({ id: memberships.groupId })
              .from(memberships)
              .where(
                and(
                  eq(memberships.userId, users.id),
                  sql`${subscriptions.spec}->'groups' ? ${memberships.groupId}::text`,
                ),
              ),
          ),
        ),
      ),
    )
    .for("update", { of: subscriptions });
  const canUndo = !!subject && subject.userId === row?.userId && maySubscribe(subject, "list");
  if (!row || (undo && !canUndo))
    throw new NoviError(
      "not-found",
      "This link is unavailable. Open your account to manage subscriptions.",
    );
  return { row, canUndo };
}

/** The person keeps their grants, but only saved questions on this tab may initiate a run. */
export function reportSubject(
  person: UserSubject,
  sending: string,
  item: HistoryTarget,
  questions: Iterable<readonly [string, number]> = [],
  options: Pick<SubscriptionSpec, "parameters" | "csv"> = { parameters: {}, csv: false },
  access?: ReportAccess,
): UserSubject {
  if (!maySubscribe(person, "list"))
    throw new NoviError("forbidden", "A report needs an active recipient.");
  return {
    ...person,
    sessionId: null,
    report: {
      access,
      sending,
      item: { ...item },
      parameters: structuredClone(options.parameters),
      csv: options.csv && item.kind === "question",
      questions: new Map(questions),
    },
  };
}

/** A fresh destination for a report or test. A changed address requires fresh evidence. */
export async function deliveryPerson(db: Executor, person: UserSubject) {
  if (!maySubscribe(person, "list")) return null;
  const [row] = await db
    .select({
      active: users.active,
      email: users.email,
      emailVerified: users.emailVerified,
      deliveryConfirmed: users.deliveryConfirmed,
    })
    .from(users)
    .where(eq(users.id, person.userId));
  if (!row?.active || row.email !== person.email) return null;
  return { userId: person.userId, name: person.name, address: deliveryAddress(row) };
}
