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
import { maySubscribe, nameable } from "../access/subscriptions.ts";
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
  subscriptions,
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
      collectionId: row.collectionId,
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
    collectionId: await checker.questionCollection(row),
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
  if (!facts?.collectionId || facts.trash || !maySubscribe(subject, "self", facts))
    throw unseen(item.kind);
  return { ...facts, collectionId: facts.collectionId };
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
  const labels = await chosenNames(db, subject, facts, spec);
  if (
    labels.people.length !== spec.people.length ||
    labels.groups.length !== spec.groups.length ||
    (!labels.people.length && !labels.groups.length)
  )
    throw new NoviError(
      "invalid-request",
      "Choose available people or groups. Remove anyone who is unavailable.",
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
  return (await pauseReasons(db, [row.id])).get(row.id) ?? null;
}

/** Read the live owner, item and parent placement for a whole page. */
export async function pauseReasons(db: Executor, ids: string[]) {
  const pauses = new Map<string, string>();
  if (!ids.length) return pauses;
  const kind = sql`${subscriptions.spec}->'item'->>'kind'`;
  const target = sql`(${subscriptions.spec}->'item'->>'id')::uuid`;
  const rows = await db
    .select({
      id: subscriptions.id,
      paused: subscriptions.paused,
      failures: subscriptions.failures,
      active: users.active,
      archived: sql<boolean>`${questions.archivedAt} is not null or ${dashboards.archivedAt} is not null`,
      collection: sql<
        string | null
      >`coalesce(${questions.collectionId},${dashboards.collectionId})`,
    })
    .from(subscriptions)
    .innerJoin(users, eq(users.id, subscriptions.ownerId))
    .leftJoin(questions, and(sql`${kind}='question'`, eq(questions.id, target)))
    .leftJoin(
      dashboards,
      eq(
        dashboards.id,
        sql`case when ${kind}='dashboard' then ${target} else ${questions.dashboardId} end`,
      ),
    )
    .where(inIds(subscriptions.id, ids));
  const nodes = await loadCollectionNodes(
    db,
    rows.flatMap((r) => (r.collection ? [r.collection] : [])),
  );
  for (const row of rows) {
    if (row.paused)
      pauses.set(
        row.id,
        row.failures >= REPORT_LIMITS.failures ? "Paused after five failed sendings." : "Paused",
      );
    else if (!row.active) pauses.set(row.id, "Paused because the owner is inactive.");
    else if (!row.collection) pauses.set(row.id, "Paused because the item was removed.");
    else if (row.archived) pauses.set(row.id, "Paused because the item is in the trash.");
    else if (pathOf(nodes, row.collection).some((n) => n.archivedAt))
      pauses.set(row.id, "Paused because the collection is in the trash.");
  }
  return pauses;
}

/** Missing labels mean a selection must be removed before saving. */
export async function chosenNames(
  db: Executor,
  subject: UserSubject,
  facts: Awaited<ReturnType<typeof requireItem>>,
  spec: SubscriptionSpec,
) {
  const allowed = await nameable(db, subject, facts);
  const people = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(and(inIds(users.id, spec.people), allowed.people));
  const teams = await db
    .select({ id: groups.id, name: groups.name })
    .from(groups)
    .where(and(inIds(groups.id, spec.groups), allowed.groups));
  return { people, groups: teams };
}
