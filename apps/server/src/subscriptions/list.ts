import {
  EVERYONE_GROUP_ID,
  historyTargetSchema,
  NoviError,
  type SubscriptionRow,
  scheduleSchema,
} from "@novi/core";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { type AccessChecker, accessFor } from "../access/checker.ts";
import { onSteadyAccess } from "../access/steady.ts";
import { addressed, maySubscribe } from "../access/subscriptions.ts";
import { judgeRows, listedSource, placeAllows, readsAllow } from "../content/items.ts";
import { inIds } from "../db/arrays.ts";
import { after, cursorSeal, judgedPart, type KeyPart } from "../db/pages.ts";
import {
  dashboards,
  dashboardTabs,
  deliveries,
  memberships,
  questions,
  subscriptions as s,
  subscriptionStops,
  users,
} from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { pauseReasons } from "./items.ts";

/** Summary projections never fetch filter values or the delivery lists. */
export const targetItem = sql`${s.spec}->'item'`.mapWith((value) =>
  historyTargetSchema.parse(value),
);
const kind = sql`${s.spec}->'item'->>'kind'`;
const id = sql`(${s.spec}->'item'->>'id')::uuid`;

/** Count each active target once, including those who stopped. Their reason stays private. */
const count = sql<number>`(select count(*)::int from ${users} u where u.active and u.id in (
 select jsonb_array_elements_text(${s.spec}->'people')::uuid
 union all select m.user_id from ${memberships} m where m.group_id in
   (select jsonb_array_elements_text(${s.spec}->'groups')::uuid)
 union all select a.id from ${users} a where ${s.spec}->'groups' ? ${EVERYONE_GROUP_ID}
))`;

/** Decide access before paging, then apply the same final query judgment as content lists. */
export function listSubscriptions(
  services: Services,
  subject: UserSubject,
  all: boolean,
  query: { limit?: number; cursor?: string },
  ready: readonly string[],
) {
  const checker = accessFor(services, subject);
  return onSteadyAccess(checker, () => {
    // Begun again, the person is in the groups they are in then.
    const now = checker.subject;
    return listOnce(services, checker, now.type === "user" ? now : subject, all, query, ready);
  });
}

async function listOnce(
  services: Services,
  checker: AccessChecker,
  subject: UserSubject,
  all: boolean,
  query: { limit?: number; cursor?: string },
  ready: readonly string[],
) {
  if (!maySubscribe(subject, all ? "admin" : "list"))
    throw new NoviError("forbidden", "You cannot list subscriptions.");
  const { db, secrets } = services;
  const own = eq(s.ownerId, subject.userId);
  const member = addressed(subject);
  const dashboard = await placeAllows(checker, "dashboard", "view");
  const question = await placeAllows(checker, "question", "view");
  const reads = await readsAllow(checker, "view");
  const visible = sql`(
 (${kind}='dashboard' and exists(select 1 from ${dashboards} where ${dashboards.id}=${id} and ${dashboard}))
 or (${kind}='question' and exists(select 1 from ${questions} where ${questions.id}=${id} and ${reads} and
 (${question} or exists(select 1 from ${dashboards} where ${dashboards.id}=${questions.dashboardId} and ${dashboard}))))
 )`;
  const parts: KeyPart[] = [{ expr: sql`${s.id}`, kind: "text", direction: "asc" }];
  const source = async (cursor: (string | number)[] | null, limit: number) => {
    const rows = await db
      .select({
        id: s.id,
        revision: s.revision,
        item: targetItem,
        tab: dashboardTabs.name,
        schedule: sql`${s.spec}->'schedule'`.mapWith((value) => scheduleSchema.parse(value)),
        channel: sql<string>`${s.spec}->>'channel'`,
        owner: { id: users.id, name: users.name },
        paused: s.paused,
        jobId: s.jobId,
        lastAt: s.lastAt,
        result: all ? s.result : s.ownerResult,
        member,
        stopped: sql<boolean>`${subscriptionStops.userId} is not null`,
      })
      .from(s)
      .innerJoin(users, eq(users.id, s.ownerId))
      .leftJoin(
        dashboardTabs,
        and(
          eq(dashboardTabs.dashboardId, id),
          sql`${dashboardTabs.id}=(${s.spec}->>'tabId')::uuid`,
        ),
      )
      .leftJoin(
        subscriptionStops,
        and(
          eq(subscriptionStops.subscriptionId, s.id),
          eq(subscriptionStops.userId, subject.userId),
        ),
      )
      .where(
        and(
          sql`${s.spec}->>'version'='1'`,
          all ? undefined : or(own, and(member, visible)),
          cursor ? (after(parts, cursor) ?? undefined) : undefined,
        ),
      )
      .orderBy(s.id)
      .limit(limit);
    return rows.map((row) => ({ row, key: [row.id] }));
  };
  const page = await judgedPart({
    parts,
    sources: [source],
    seal: cursorSeal(secrets, subject, `subscriptions:${all}`),
    cursor: query.cursor,
    limit: query.limit ?? 25,
    judge: async (rows) => {
      const candidates = await Promise.all(
        (["dashboard", "question"] as const).map((type) => {
          const ids = rows.flatMap((r) => (r.item.kind === type ? [r.item.id] : []));
          const table = type === "dashboard" ? dashboards : questions;
          return listedSource(services, type, inIds(table.id, ids), [
            { expr: sql`${table.id}`, kind: "text", direction: "asc" },
          ])(null, ids.length);
        }),
      );
      const items = await judgeRows(
        services,
        checker,
        candidates.flat().map((c) => c.row),
      );
      const names = new Map(items.flatMap((i) => (i ? [[`${i.type}/${i.id}`, i] as const] : [])));
      return rows.map((row) => {
        const item = names.get(`${row.item.kind}/${row.item.id}`);
        const manage = all || row.owner.id === subject.userId;
        return !manage && !item
          ? null
          : {
              ...row,
              manage,
              name: item?.name ?? "Unavailable item",
              tab: item ? row.tab : null,
              editable: manage && !!item && !item.archived,
            };
      });
    },
  });
  const managed = page.items.filter((r) => r.manage).map((r) => r.id);
  const mine = page.items.filter((r) => !r.manage).map((r) => r.id);
  const counts = managed.length
    ? await db.select({ id: s.id, count }).from(s).where(inIds(s.id, managed))
    : [];
  const recipients = new Map(counts.map((r) => [r.id, r.count]));
  const receipts = mine.length
    ? await db
        .selectDistinctOn([deliveries.subscriptionId], {
          id: deliveries.subscriptionId,
          startedAt: deliveries.startedAt,
          finishedAt: deliveries.finishedAt,
          outcome: deliveries.outcome,
        })
        .from(deliveries)
        .where(and(inIds(deliveries.subscriptionId, mine), eq(deliveries.userId, subject.userId)))
        .orderBy(deliveries.subscriptionId, desc(deliveries.startedAt), desc(deliveries.id))
    : [];
  const latest = new Map(receipts.map((r) => [r.id, r]));
  const pauses = await pauseReasons(db, [...managed, ...mine]);
  const subscriptions = page.items.map((row): SubscriptionRow => {
    const { id, revision, item, name, tab, owner, schedule, manage, editable } = row;
    const receipt = latest.get(id);
    return {
      id,
      revision,
      item,
      name,
      tab,
      owner,
      schedule,
      manage,
      editable,
      recipients: recipients.get(id) ?? 1,
      lastAt:
        (manage ? row.lastAt : (receipt?.finishedAt ?? receipt?.startedAt))?.toISOString() ?? null,
      result: manage
        ? row.result
        : receipt
          ? receipt.outcome === "sent"
            ? "Sent"
            : "Delivery could not be confirmed."
          : null,
      paused: pauses.get(id) ?? null,
      canResume: row.paused,
      running: !!row.jobId,
      receiving: row.member && !row.stopped,
      stopped: row.member && row.stopped,
      ready: ready.includes(row.channel),
    };
  });
  return { subscriptions, nextCursor: page.nextCursor };
}
