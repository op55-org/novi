import { NoviError, nextOccurrence, REPORT_LIMITS, scheduleSchema } from "@novi/core";
import { and, eq, gt, isNull, lte, ne, or, sql } from "drizzle-orm";
import { inIds, inTexts } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { deliveries, jobs, sendings, subscriptions } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { type AuditActor, audit, auditAll } from "../services/audit.ts";
import { savedReportZone } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { pauseReason, type Subscription } from "./items.ts";

/** A subscription sends once at a time: its job's key. */
const subscriptionKey = (id: string) => `subscription:${id}`;

/** The actor and item belong to the sending even if the subscription is deleted. */
export async function queueSending(
  services: Services,
  db: Executor,
  row: Subscription,
  dueAt: Date,
  requestedBy = row.ownerId,
) {
  const id = await services.jobs.enqueue(db, {
    kind: "subscription",
    dedupeKey: subscriptionKey(row.id),
  });
  if (!id)
    throw new NoviError("conflict", "This subscription is already sending. Wait for it to finish.");
  await db.insert(sendings).values({
    jobId: id,
    subscriptionId: row.id,
    revision: row.revision,
    requestedBy,
    itemKind: row.spec.item.kind,
    itemId: row.spec.item.id,
    dueAt,
  });
  await db.update(subscriptions).set({ jobId: id }).where(eq(subscriptions.id, row.id));
}

const skipped = "Skipped because the previous sending was still running.";
const missed = "Missed while the server was unavailable.";

async function occurrence(services: Services, db: Executor, row: Subscription, result: string) {
  await db
    .update(subscriptions)
    .set({ lastAt: services.clock.now(), result, ownerResult: result })
    .where(eq(subscriptions.id, row.id));
  await audit(
    services,
    db,
    { subject: { type: "user", userId: row.ownerId }, request: null },
    {
      action: "subscription.send",
      entityType: row.spec.item.kind,
      entityId: row.spec.item.id,
      details: {
        subscriptionId: row.id,
        result,
        recipients: 0,
        delivered: 0,
        dueAt: row.nextAt.toISOString(),
      },
    },
  );
}

/** Both the sweep and the finishing worker hold the schedule lock before consuming an overlap. */
async function advance(services: Services, db: Executor, row: Subscription, now: Date) {
  if (row.nextAt > now) return;
  const zone = row.zone;
  const schedule = row.spec.schedule;
  const nextAt = new Date(nextOccurrence(schedule, zone, now.getTime()));
  await db.update(subscriptions).set({ nextAt, zone }).where(eq(subscriptions.id, row.id));
  if (await pauseReason(db, row)) return;
  if (row.jobId) return occurrence(services, db, row, skipped);
  const cutoff = now.getTime() - REPORT_LIMITS.lateMs;
  let due = row.nextAt.getTime();
  if (due <= cutoff) {
    await occurrence(services, db, row, missed);
    due = nextOccurrence(schedule, zone, cutoff);
    if (due > now.getTime()) return;
  }
  // Only the most recent occurrence in the grace period is queued.
  for (
    let next = nextOccurrence(schedule, zone, due);
    next <= now.getTime();
    next = nextOccurrence(schedule, zone, due)
  )
    due = next;
  await queueSending(services, db, row, new Date(due));
}

// Existing schedules serialize on their own rows. Only creation can slip
// past a zone change without an existing row to lock.
const ZONE_LOCK = 7366840132;

/** Hold the installation zone from reading it through inserting a schedule. */
export async function creatingSchedule(db: Executor) {
  await db.execute(sql`select pg_advisory_xact_lock_shared(${ZONE_LOCK})`);
}

/** Settle the old calendar through the edit, then start the new one at that same instant.
 * Page and group the writes so a large installation need not load every definition. */
export async function changeReportZone(services: Services, db: Executor) {
  await db.execute(sql`select pg_advisory_xact_lock(${ZONE_LOCK})`);
  const saved = await savedReportZone(db);
  if (!saved) return;
  const { zone, at } = saved;
  let after: string | undefined;
  for (;;) {
    const rows = await db
      .select({
        id: subscriptions.id,
        next: subscriptions.nextAt,
        schedule: sql`${subscriptions.spec}->'schedule'`.mapWith((value) =>
          scheduleSchema.parse(value),
        ),
      })
      .from(subscriptions)
      .where(and(ne(subscriptions.zone, zone), after ? gt(subscriptions.id, after) : undefined))
      .orderBy(subscriptions.id)
      .limit(500)
      .for("update");
    if (!rows.length) return;
    const times = new Map<string, string>();
    const instants: string[] = [];
    for (const { id, schedule, next } of rows) {
      if (next <= at) {
        const [due] = await db.select().from(subscriptions).where(eq(subscriptions.id, id));
        if (due) await advance(services, db, due, at);
      }
      const key = JSON.stringify(schedule);
      const time =
        times.get(key) ?? new Date(nextOccurrence(schedule, zone, at.getTime())).toISOString();
      times.set(key, time);
      instants.push(time);
      after = id;
    }
    await db.execute(sql`update ${subscriptions} set zone=${zone},next_at=times.at
      from unnest(${sql.param(rows.map((row) => row.id))}::uuid[],${sql.param(instants)}::timestamptz[]) as times(id,at)
      where ${subscriptions.id}=times.id`);
  }
}

/** Reasons with no handoff. Delivery outcomes themselves come from the durable receipts. */
export interface Unsent {
  /** Each fault is counted once per recipient, including partial dashboard answers. */
  definition: number;
  query: number;
  drawing: number;
  /** Readings that failed altogether, so have no relay receipt. */
  unread: number;
  denied: number;
  stopped: number;
  unconfirmed: number;
  problem?: string;
  late?: boolean;
  timeout?: boolean;
}

/** Consume the independent sending once, with its audit event in the same transaction. */
export async function finishSending(
  services: Services,
  db: Executor,
  jobId: string,
  unsent: Unsent,
) {
  const [sending] = await db.delete(sendings).where(eq(sendings.jobId, jobId)).returning();
  if (!sending) return;
  const { subscriptionId, requestedBy, itemId, itemKind } = sending;
  const [row] = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.id, subscriptionId), eq(subscriptions.jobId, jobId)))
    .for("update");
  const ending = !row
    ? "stopped"
    : row.revision !== sending.revision || (await pauseReason(db, row))
      ? "changed"
      : "finished";
  // An unfinished handoff may already be in the recipient's inbox.
  await db
    .update(deliveries)
    .set({ outcome: "unknown", finishedAt: services.clock.now() })
    .where(and(eq(deliveries.jobId, jobId), isNull(deliveries.finishedAt)));
  const receipts = await db
    .select({ outcome: deliveries.outcome })
    .from(deliveries)
    .where(eq(deliveries.jobId, jobId));
  const delivered = receipts.filter((r) => r.outcome === "sent").length;
  const refused = receipts.filter((r) => r.outcome === "failed").length;
  const unknown = receipts.length - delivered - refused;
  const { denied, stopped, unconfirmed, problem, definition, query, drawing, unread } = unsent;
  const failed = refused + unread;
  const remedies = [
    definition
      ? "The report no longer matches the item. Check its questions and edit the subscription."
      : null,
    query ? "A question could not run. Open it in Novi and check its data source." : null,
    drawing ? "A chart could not be drawn. Check the chart in Novi." : null,
  ];
  const total = Math.max(
    sending.recipients,
    receipts.length + denied + stopped + unconfirmed + unread,
  );
  const left = total - receipts.length - denied - stopped - unconfirmed - unread;
  const empty = stopped + unconfirmed === total && !problem;
  const summary = unsent.late
    ? missed
    : total && delivered === total
      ? "Sent"
      : `${delivered} of ${total} sent.`;
  const ownerResult = [
    summary,
    ...remedies,
    unknown ? "A message may have arrived without confirmation." : null,
    !delivered && (refused || problem)
      ? "Delivery failed. Ask an administrator to check delivery."
      : null,
    unsent.timeout ? "Sending ran out of time. Choose fewer recipients or questions." : null,
  ]
    .filter(Boolean)
    .join(" ");
  const result = [
    summary,
    ...remedies,
    empty && !unsent.late ? "Nobody is left to receive this report." : null,
    denied ? `${denied} could not open the item.` : null,
    stopped ? `${stopped} stopped receiving.` : null,
    unconfirmed ? `${unconfirmed} have no confirmed destination.` : null,
    refused ? `${refused} not reached.` : null,
    unknown ? `${unknown} not confirmed. A message may have arrived.` : null,
    unsent.timeout ? `${left} could not be sent in time.` : null,
    problem,
    ending === "changed" ? "Changed while sending." : ending === "stopped" ? "Stopped." : null,
  ]
    .filter(Boolean)
    .join(" ");
  const actor = { subject: { type: "user" as const, userId: requestedBy }, request: null };
  const entity = { entityType: itemKind, entityId: itemId };
  await audit(services, db, actor, {
    ...entity,
    action: "subscription.send",
    details: {
      subscriptionId,
      jobId,
      result,
      ending,
      recipients: total,
      delivered,
      denied,
      stopped,
      unconfirmed,
      failed,
      definition,
      query,
      drawing,
      refused,
      unknown,
      left,
    },
  });
  if (!row) return;
  const now = services.clock.now();
  await advance(services, db, row, now);
  const fault = failed || unknown || problem || unsent.timeout;
  const failures =
    ending !== "finished" || unsent.late
      ? row.failures
      : delivered || !fault
        ? 0
        : row.failures + 1;
  const pause = failures >= REPORT_LIMITS.failures && !row.paused && ending === "finished";
  await db
    .update(subscriptions)
    .set({
      jobId: null,
      lastAt: now,
      failures,
      result,
      ownerResult,
      ...(pause ? { paused: true, revision: row.revision + 1 } : {}),
    })
    .where(eq(subscriptions.id, subscriptionId));
  if (pause)
    await audit(services, db, actor, {
      ...entity,
      action: "subscription.pause",
      details: { subscriptionId },
    });
}

/** A sending ended by something else than its worker: nothing of it was refused or failed. */
const NOTHING_UNSENT: Unsent = {
  denied: 0,
  query: 0,
  drawing: 0,
  definition: 0,
  unread: 0,
  stopped: 0,
  unconfirmed: 0,
};

/**
 * Ends subscriptions for good, because what they send or the person they
 * belong to is deleted: each with an event in Activity, and nothing of them
 * kept. A sending under way is recorded once, as far as it came (its worker
 * finds it ended before its next message): one of these subscriptions, and
 * one of any of `items`, the questions and dashboards deleted, whose
 * subscription may have been stopped since it began.
 */
export async function endSubscriptions(
  services: Services,
  db: Executor,
  actor: AuditActor,
  ids: readonly string[],
  items: readonly string[] = [],
): Promise<void> {
  if (ids.length === 0 && items.length === 0) return;
  const ended = rowsOf(
    await db.execute(sql`
      delete from subscriptions where id = any(${sql.param([...ids])}::uuid[])
      returning id::text as id, spec->'item'->>'kind' as kind, lower(spec->'item'->>'id') as item`),
  );
  await auditAll(
    services,
    db,
    actor,
    ended.map((row) => ({
      action: "subscription.stop",
      entityType: String(row.kind),
      entityId: String(row.item),
      details: { subscriptionId: String(row.id) },
    })),
  );
  const sending = await db
    .select({ jobId: sendings.jobId })
    .from(sendings)
    .where(or(inIds(sendings.subscriptionId, ids), inIds(sendings.itemId, items)))
    .orderBy(sendings.jobId);
  const under = sending.map(({ jobId }) => jobId);
  for (const jobId of under) await finishSending(services, db, jobId, NOTHING_UNSENT);
  await db
    .delete(deliveries)
    .where(or(inIds(deliveries.subscriptionId, ids), inIds(deliveries.jobId, under)));
  await db.delete(jobs).where(
    and(
      ne(jobs.status, "running"),
      or(
        inIds(jobs.id, under),
        inTexts(
          jobs.dedupeKey,
          ids.map((id) => subscriptionKey(id)),
        ),
      ),
    ),
  );
}

/** One catch-up at most, for the most recent occurrence within the grace period. */
export async function dueSubscriptions(services: Services) {
  const { db } = services;
  // An installation can come up with clocks from a different zone. Use
  // the setting's timestamp and the same locked path as an online edit.
  const saved = await savedReportZone(db);
  if (saved) {
    const [pending] = await db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(ne(subscriptions.zone, saved.zone))
      .limit(1);
    if (pending) await transaction(db, (tx) => changeReportZone(services, tx));
  }
  const abandoned = await db
    .select({ id: sendings.jobId })
    .from(sendings)
    .leftJoin(jobs, eq(sendings.jobId, jobs.id))
    .where(or(isNull(jobs.id), eq(jobs.status, "failed"), eq(jobs.status, "done")));
  for (const { id } of abandoned)
    await transaction(db, (tx) =>
      finishSending(services, tx, id, {
        ...NOTHING_UNSENT,
        problem: "Sending stopped before it finished. Try again.",
      }),
    );
  const now = services.clock.now();
  const due = lte(subscriptions.nextAt, now);
  const rows = await db.select({ id: subscriptions.id }).from(subscriptions).where(due);
  for (const { id } of rows)
    await transaction(db, async (tx) => {
      const [row] = await tx
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.id, id), due))
        .for("update", { skipLocked: true });
      if (row) await advance(services, tx, row, now);
    });
}
