import { type ContentLevel, type HistoryTarget, NoviError } from "@novi/core";
import { eq, or, sql } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { deliveries, subscriptions } from "../db/schema.ts";
import { isAdministrator, type Subject, type UserSubject } from "../identity/subject.ts";
import { hashToken } from "../platform/tokens.ts";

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

/** Restrict an account listing before reading definitions. The live audience also checks opt-outs. */
export function ownOrAddressed(subject: UserSubject) {
  return or(
    eq(subscriptions.ownerId, subject.userId),
    sql`${subscriptions.spec}->'people' ? ${subject.userId}`,
    sql`${subscriptions.spec}->'groups' ?| ${sql.param([...subject.groupIds])}::text[]`,
  );
}

/** A bearer can stop just this delivery's subscription for its original recipient. */
export async function deliveryAccess(
  db: Executor,
  token: string,
  subject: UserSubject | null,
  undo: boolean,
) {
  const [row] = await db
    .select()
    .from(deliveries)
    .where(eq(deliveries.tokenHash, hashToken(token)));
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
): UserSubject {
  if (!maySubscribe(person, "list"))
    throw new NoviError("forbidden", "A report needs an active recipient.");
  return { ...person, sessionId: null, report: { sending, item, questions: new Map(questions) } };
}
