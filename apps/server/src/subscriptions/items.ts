import {
  EVERYONE_GROUP_ID,
  type HistoryTarget,
  NoviError,
  REPORT_LIMITS,
  type SubscriptionSpec,
} from "@novi/core";
import { and, eq, notExists, or, sql } from "drizzle-orm";
import { isTrashed } from "../access/actions.ts";
import { accessFor, loadCollectionNodes, pathOf, unseen } from "../access/checker.ts";
import { maySubscribe } from "../access/subscriptions.ts";
import { dashboardTrash, ownerDashboards, questionTrash } from "../content/placement.ts";
import { canSeeQuestion } from "../content/questions.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import {
  dashboardCards,
  dashboards,
  dashboardTabs,
  groups,
  memberships,
  questions,
  subscriptionStops,
  type subscriptions,
  users,
} from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";

/** The locked schedule and the last outcome visible in the account. */
export type Subscription = typeof subscriptions.$inferSelect;

/** Placement is independent of whether this particular viewer may open the item. */
export async function itemFacts(db: Executor, subject: UserSubject, item: HistoryTarget) {
  const checker = accessFor({ db }, subject);
  if (item.kind === "dashboard") {
    const [row] = await db.select().from(dashboards).where(eq(dashboards.id, item.id));
    if (!row) return null;
    return {
      name: row.name,
      trash: isTrashed(await dashboardTrash(checker, row)),
      level: await checker.collectionLevel(row.collectionId),
      parameters: row.parameters.map((p) => p.id),
    };
  }
  const [row] = await db.select().from(questions).where(eq(questions.id, item.id));
  if (!row) return null;
  const parent = (await ownerDashboards(db, [row])).get(row.dashboardId ?? "");
  return {
    name: row.name,
    trash: isTrashed(await questionTrash(checker, row, parent)),
    level: (await canSeeQuestion({ db }, checker, row))
      ? await checker.questionContentLevel(row)
      : ("none" as const),
    parameters: row.query.type === "native" ? row.query.tags.map((t) => t.name) : [],
  };
}

/** Never expose names or choices to a reader who cannot open this item. */
export async function requireItem(db: Executor, subject: UserSubject, item: HistoryTarget) {
  const facts = await itemFacts(db, subject, item);
  if (!facts || facts.trash || !maySubscribe(subject, "self", facts)) throw unseen(item.kind);
  return facts;
}

/** Group membership is live. Everyone has no explicit membership rows. */
export async function recipients(
  db: Executor,
  spec: SubscriptionSpec,
  subscriptionId?: string,
  onlyId?: string,
) {
  const member = db
    .select({ id: memberships.userId })
    .from(memberships)
    .where(and(eq(memberships.userId, users.id), inIds(memberships.groupId, spec.groups)));
  const optedOut = subscriptionId
    ? db
        .select()
        .from(subscriptionStops)
        .where(
          and(
            eq(subscriptionStops.subscriptionId, subscriptionId),
            eq(subscriptionStops.userId, users.id),
          ),
        )
    : null;
  return db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        onlyId ? eq(users.id, onlyId) : undefined,
        eq(users.active, true),
        eq(users.emailVerified, true),
        spec.groups.includes(EVERYONE_GROUP_ID)
          ? undefined
          : or(inIds(users.id, spec.people), sql`exists (${member})`),
        optedOut ? notExists(optedOut) : undefined,
      ),
    )
    .orderBy(users.id)
    .limit(REPORT_LIMITS.recipients + 1);
}

/** Reject a changed filter, an unknown address or an overlarge audience before saving. */
export async function validateSpec(
  db: Executor,
  subject: UserSubject,
  spec: SubscriptionSpec,
  ownerId: string,
) {
  const facts = await requireItem(db, subject, spec.item);
  if (
    (spec.groups.length || spec.people.some((id) => id !== ownerId)) &&
    !maySubscribe(subject, "others", facts)
  )
    throw new NoviError("forbidden", "You need edit access to subscribe other people.");
  if (Object.keys(spec.parameters).some((id) => !facts.parameters.includes(id)))
    throw new NoviError(
      "invalid-request",
      "The filters changed. Reopen the item to choose them again.",
    );
  if (spec.item.kind === "dashboard") {
    const tabs = await db
      .select()
      .from(dashboardTabs)
      .where(eq(dashboardTabs.dashboardId, spec.item.id));
    if (spec.csv || (tabs.length ? !tabs.some((t) => t.id === spec.tabId) : spec.tabId !== null))
      throw new NoviError("invalid-request", "Choose a dashboard tab without a CSV attachment.");
    const cards = await db
      .select({ id: dashboardCards.id, tab: dashboardCards.tabId })
      .from(dashboardCards)
      .where(eq(dashboardCards.dashboardId, spec.item.id));
    if (cards.filter((c) => c.tab === spec.tabId).length > REPORT_LIMITS.cards)
      throw tooManyCards();
  } else if (spec.tabId !== null) throw new NoviError("invalid-request", "A question has no tabs.");
  const chosen = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(inIds(users.id, spec.people), eq(users.active, true), eq(users.emailVerified, true)),
    );
  const teams = await db
    .select({ id: groups.id })
    .from(groups)
    .where(inIds(groups.id, spec.groups));
  if (
    chosen.length !== spec.people.length ||
    teams.length !== spec.groups.length ||
    (!chosen.length && !teams.length)
  )
    throw new NoviError(
      "invalid-request",
      "Choose active people with verified addresses or existing groups.",
    );
  if ((await recipients(db, spec)).length > REPORT_LIMITS.recipients) throw tooManyRecipients();
}

/** A changed dashboard or group is held to the same limits at delivery. */
export const tooManyCards = () =>
  new NoviError("invalid-request", `Choose a tab with at most ${REPORT_LIMITS.cards} items.`);
/** The recipient bound applies after groups overlap and expand. */
export const tooManyRecipients = () =>
  new NoviError(
    "invalid-request",
    `Choose smaller groups or at most ${REPORT_LIMITS.recipients} recipients.`,
  );

/** A temporary cause never changes the owner's pause switch. */
export async function pauseReason(db: Executor, row: Subscription) {
  if (row.paused)
    return row.failures >= REPORT_LIMITS.failures ? "Paused after five failed sendings." : "Paused";
  const [owner] = await db
    .select({ active: users.active })
    .from(users)
    .where(eq(users.id, row.ownerId));
  if (!owner?.active) return "Paused because the owner is inactive.";
  const item = row.spec.item;
  let place: { archivedAt: Date | null; collectionId: string | null } | undefined;
  if (item.kind === "question") {
    const [question] = await db
      .select({
        archivedAt: questions.archivedAt,
        collectionId: questions.collectionId,
        dashboardId: questions.dashboardId,
      })
      .from(questions)
      .where(eq(questions.id, item.id));
    if (question?.archivedAt) return "Paused because the item is in the trash.";
    place = question?.dashboardId
      ? (await ownerDashboards(db, [question])).get(question.dashboardId)
      : question;
  } else {
    [place] = await db
      .select({ archivedAt: dashboards.archivedAt, collectionId: dashboards.collectionId })
      .from(dashboards)
      .where(eq(dashboards.id, item.id));
  }
  if (!place) return "Paused because the item was removed.";
  if (place.archivedAt) return "Paused because the item is in the trash.";
  if (place.collectionId) {
    if (
      pathOf(await loadCollectionNodes(db, [place.collectionId]), place.collectionId).some(
        (node) => node.archivedAt,
      )
    )
      return "Paused because the collection is in the trash.";
  }
  return null;
}
