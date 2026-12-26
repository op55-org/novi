import { isDeepStrictEqual } from "node:util";
import {
  NoviError,
  nextOccurrence,
  REPORT_LIMITS,
  type Schedule,
  scheduleSchema,
} from "@novi/core";
import { and, eq, gt, isNull, lte, ne, or, sql } from "drizzle-orm";
import { inIds, inTexts } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { deliveries, jobs, sendings, subscriptions } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { type AuditActor, audit, auditAll } from "../services/audit.ts";
import { readInstanceSettings, savedReportZone } from "../services/settings.ts";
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
const heldBack = "Skipped because the subscription was paused.";
const ended = "Skipped because the subscription was stopped.";

/** A time that passes without a sending is recorded as one that was not sent. */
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

// How a time promised is sent once. `settled_at` says how far a row has been
// settled: every time promised up to it was sent or recorded, and none up to
// it is sent again, whichever calendar gives it. It only moves forward, also
// between servers whose clocks differ. `next_at` is the first time after it
// on the row's own calendar. All that moves them (the sweep, a sending's end,
// an edit, a pause, a new report zone) first locks the row, and only then
// reads the clock, so for one row they stand in the order of its lock.

/** Where a schedule stands. */
export type Cursor = Pick<Subscription, "zone" | "settledAt" | "nextAt">;

/** A calendar from `now` on, or from as far as the row was already settled when that is later. */
function startFrom(settled: Date | null, schedule: Schedule, zone: string, now: Date): Cursor {
  const settledAt = new Date(Math.max(settled?.getTime() ?? 0, now.getTime()));
  const nextAt = new Date(nextOccurrence(schedule, zone, settledAt.getTime()));
  return { zone, settledAt, nextAt };
}

/** Of the times due by `now`, the one that is sent: the latest, unless even that is too late. */
function latestDue({ nextAt, zone, spec: { schedule } }: Subscription, now: Date) {
  const cutoff = now.getTime() - REPORT_LIMITS.lateMs;
  let latest: Date | null = null;
  for (
    let at = nextAt.getTime() > cutoff ? nextAt.getTime() : nextOccurrence(schedule, zone, cutoff);
    at <= now.getTime();
    at = nextOccurrence(schedule, zone, at)
  )
    latest = new Date(at);
  return latest;
}

/** Send or record every time due by `now`. The caller holds the row's lock and read `now` under it. */
async function advance(services: Services, db: Executor, row: Subscription, now: Date) {
  if (row.nextAt > now) return;
  await db
    .update(subscriptions)
    .set(startFrom(row.settledAt, row.spec.schedule, row.zone, now))
    .where(eq(subscriptions.id, row.id));
  const pause = await pauseReason(db, row);
  if (pause) {
    // Nobody chose a pause of the item's or the owner's: its first time passed over is recorded.
    const result = `Not sent. ${pause}`;
    if (!row.paused && row.result !== result) await occurrence(services, db, row, result);
    return;
  }
  if (row.jobId) return occurrence(services, db, row, skipped);
  if (now.getTime() - row.nextAt.getTime() >= REPORT_LIMITS.lateMs)
    await occurrence(services, db, row, missed);
  const due = latestDue(row, now);
  if (due) await queueSending(services, db, row, due);
}

/**
 * What saving a schedule at `now` leads to: the next time, and whether a
 * report that is due goes at once with what is saved. The same rules as
 * saving it (`rescheduled`), decided without changing anything. `row` is the
 * subscription being edited.
 */
export async function foreseen(
  db: Executor,
  row: Subscription | null,
  schedule: Schedule,
  now: Date,
) {
  const zone = (await readInstanceSettings(db)).reportTimeZone;
  const kept = row && row.nextAt > now && isDeepStrictEqual(schedule, row.spec.schedule);
  const { nextAt } = kept ? row : startFrom(row?.settledAt ?? null, schedule, zone, now);
  const due = !!row && !row.jobId && !!latestDue(row, now) && !(await pauseReason(db, row));
  return { zone, nextAt: nextAt.toISOString(), due };
}

/**
 * Refuses a save that would lead to something else than was `expected`, the
 * answer to a preview, and says what it leads to now. The clock, another
 * server's clock, a sweep and a new report zone can each have moved it. For
 * an edit the caller has locked `row`, and saves with the same `now`.
 */
export async function asExpected(
  db: Executor,
  row: Subscription | null,
  schedule: Schedule,
  now: Date,
  expected: { nextAt: string; due: boolean },
) {
  const is = await foreseen(db, row, schedule, now);
  if (is.due !== expected.due || Date.parse(is.nextAt) !== Date.parse(expected.nextAt))
    throw new NoviError("conflict", "The next delivery changed. Check it and save again.", {
      details: is,
    });
}

/**
 * Where an owner's edit at `now` leaves a row the caller has locked. An edit
 * that keeps the schedule keeps the time promised, due or not. A new schedule
 * first settles what was due under the old one, which goes as `revision`,
 * the edit being saved.
 */
export async function rescheduled(
  services: Services,
  db: Executor,
  row: Subscription,
  schedule: Schedule,
  revision: number,
  now: Date,
): Promise<Cursor> {
  const { zone, settledAt, nextAt } = row;
  if (isDeepStrictEqual(schedule, row.spec.schedule)) return { zone, settledAt, nextAt };
  await advance(services, db, { ...row, revision }, now);
  return startFrom(settledAt, schedule, (await readInstanceSettings(db)).reportTimeZone, now);
}

/**
 * Where the owner's switch leaves a row the caller has locked. A pause
 * records the time it holds back. Times passed while paused were promised
 * to nobody, so a resumed row starts from now.
 */
export async function switched(
  services: Services,
  db: Executor,
  row: Subscription,
  pause: boolean,
): Promise<Cursor> {
  const { zone, settledAt, nextAt } = row;
  const now = services.clock.now();
  if (pause && nextAt <= now) {
    await passOver(services, db, row, now, heldBack);
    return startFrom(settledAt, row.spec.schedule, zone, now);
  }
  if (!pause && row.paused)
    return startFrom(
      settledAt,
      row.spec.schedule,
      (await readInstanceSettings(db)).reportTimeZone,
      now,
    );
  return { zone, settledAt, nextAt };
}

/** Record the time that was due when a subscription is stopped. The caller has locked its row. */
export async function stopping(services: Services, db: Executor, row: Subscription) {
  const now = services.clock.now();
  if (row.nextAt <= now) await passOver(services, db, row, now, ended);
}

/** Record a due time its owner's command holds back, unless it was held back already. */
async function passOver(
  services: Services,
  db: Executor,
  row: Subscription,
  now: Date,
  result: string,
) {
  if (await pauseReason(db, row)) await advance(services, db, row, now);
  else await occurrence(services, db, row, result);
}

// A schedule that exists is ordered with a zone change by its own row's lock.
// Only creation could slip past one without a row to lock.
const ZONE_LOCK = 7366840132;

/** Hold the installation zone from reading it through inserting a schedule. */
export async function creatingSchedule(db: Executor) {
  await db.execute(sql`select pg_advisory_xact_lock_shared(${ZONE_LOCK})`);
}

/** Where a new subscription starts at `now`, under `creatingSchedule`. */
export async function scheduled(db: Executor, schedule: Schedule, now: Date) {
  return startFrom(null, schedule, (await readInstanceSettings(db)).reportTimeZone, now);
}

/**
 * Settle each schedule's old calendar and start its new one, in the
 * transaction that saves the zone or, for a zone saved without this, as of
 * `since`, the instant it was saved. Rows are locked in the order of their
 * ids and stay locked until the commit, a page at a time, so a large
 * installation need not load every definition; each page is settled at the
 * instant its locks were had.
 */
export async function changeReportZone(services: Services, db: Executor, since?: Date) {
  await db.execute(sql`select pg_advisory_xact_lock(${ZONE_LOCK})`);
  const saved = await savedReportZone(db);
  if (!saved) return;
  const { zone } = saved;
  let after: string | undefined;
  for (;;) {
    const rows = await db
      .select({
        id: subscriptions.id,
        nextAt: subscriptions.nextAt,
        settledAt: subscriptions.settledAt,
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
    const now = since ?? services.clock.now();
    // Most rows of a page start one of a few schedules at one instant.
    const starts = new Map<string, Cursor>();
    const cursors = [];
    for (const { id, nextAt, settledAt, schedule } of rows) {
      if (nextAt <= now) {
        const [due] = await db.select().from(subscriptions).where(eq(subscriptions.id, id));
        if (due) await advance(services, db, due, now);
      }
      const key = JSON.stringify([schedule, Math.max(settledAt.getTime(), now.getTime())]);
      const cursor = starts.get(key) ?? startFrom(settledAt, schedule, zone, now);
      starts.set(key, cursor);
      cursors.push({
        id,
        next: cursor.nextAt.toISOString(),
        settled: cursor.settledAt.toISOString(),
      });
      after = id;
    }
    await db.execute(sql`update ${subscriptions} set zone=${zone},next_at=moved.next,settled_at=moved.settled
      from unnest(${sql.param(cursors.map((c) => c.id))}::uuid[],${sql.param(cursors.map((c) => c.next))}::timestamptz[],
        ${sql.param(cursors.map((c) => c.settled))}::timestamptz[]) as moved(id,next,settled)
      where ${subscriptions.id}=moved.id`);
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
  /** What was read was no longer what holds each time, so it was thrown away. */
  changed: number;
  /** The application database gave the handoff up for other work each time. */
  busy: number;
  /** The groups hold more people than one sending reaches. From then on nobody is counted or read for. */
  tooMany?: boolean;
  problem?: string;
  late?: boolean;
  timeout?: boolean;
  /** Its server was lost for good. Only the receipts say how far it had come. */
  abandoned?: boolean;
}

/** The reasons that are counted by reader. */
export type UnsentCount = Exclude<
  keyof Unsent,
  "tooMany" | "problem" | "late" | "timeout" | "abandoned"
>;

/** A sending with nobody left out yet. */
export const nothingUnsent = (): Unsent => ({
  definition: 0,
  query: 0,
  drawing: 0,
  unread: 0,
  denied: 0,
  stopped: 0,
  unconfirmed: 0,
  changed: 0,
  busy: 0,
});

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
  // The next sending may be queued as soon as this one is recorded.
  await services.jobs.release(db, jobId);
  const ending = !row
    ? "stopped"
    : row.revision !== sending.revision || (await pauseReason(db, row))
      ? "changed"
      : "finished";
  // An open handoff may already be in the recipient's inbox, unless its sender wrote that it is not.
  await db
    .update(deliveries)
    .set({
      outcome: sql`coalesce(${deliveries.outcome}, 'unknown')`,
      finishedAt: services.clock.now(),
    })
    .where(and(eq(deliveries.jobId, jobId), isNull(deliveries.finishedAt)));
  const receipts = await db
    .select({ outcome: deliveries.outcome })
    .from(deliveries)
    .where(eq(deliveries.jobId, jobId));
  const delivered = receipts.filter((r) => r.outcome === "sent").length;
  const refused = receipts.filter((r) => r.outcome === "failed").length;
  const unknown = receipts.length - delivered - refused;
  const { denied, stopped, unconfirmed, problem, definition, query, drawing, unread } = unsent;
  const { changed, busy, tooMany = false } = unsent;
  const failed = refused + unread;
  const remedies = [
    definition
      ? "The report no longer matches the item. Check its questions and edit the subscription."
      : null,
    query ? "A question could not run. Open it in Novi and check its data source." : null,
    drawing ? "A chart could not be drawn. Check the chart in Novi." : null,
  ];
  const counted = receipts.length + denied + stopped + unconfirmed + unread + changed + busy;
  const total = Math.max(sending.recipients, counted);
  const left = total - counted;
  const { late, timeout, abandoned } = unsent;
  // Sending again repeats every copy that went, and may repeat one nobody could confirm.
  const repeats = delivered + unknown > 0;
  // It ended before the readers were counted, which is not that there were none.
  const uncounted = !total && (ending !== "finished" || !!problem || !!timeout || !!abandoned);
  const empty = stopped + unconfirmed === total && !problem && !tooMany && !late && !uncounted;
  const whole = total > 0 && delivered === total;
  const summarize = () => {
    if (late) return missed;
    // How many the report was for is not known. Who got it before that is.
    if (tooMany && receipts.length) return `${delivered} sent.`;
    if (tooMany || uncounted) return "Not sent.";
    return `${delivered} of ${total} sent.`;
  };
  const summary = summarize();
  const tell = (notes: (string | null | undefined)[]) => {
    const said = notes.filter(Boolean);
    return whole && !said.length ? "Sent" : [summary, ...said].join(" ");
  };
  const limit = !tooMany
    ? null
    : receipts.length
      ? `This report now has more than ${REPORT_LIMITS.recipients} recipients. Choose a smaller group before the next one.`
      : `This report has more than ${REPORT_LIMITS.recipients} recipients. Choose a smaller group.`;
  const ownerResult = tell([
    ...remedies,
    changed
      ? "The item or access to it changed while the report was being prepared."
      : busy
        ? "Novi was too busy to prepare every copy."
        : null,
    changed || busy
      ? repeats
        ? "The next report goes at its usual time."
        : "Choose Send now to try again."
      : null,
    unknown ? "A message may have arrived without confirmation." : null,
    !delivered && (refused || problem || (abandoned && !unknown))
      ? "Delivery failed. Ask an administrator to check delivery."
      : null,
    limit,
    timeout ? "Sending ran out of time. Choose fewer recipients or questions." : null,
  ]);
  const result = tell([
    ...remedies,
    empty ? "Nobody is left to receive this report." : null,
    denied ? `${denied} could not open the item.` : null,
    stopped ? `${stopped} stopped receiving.` : null,
    unconfirmed ? `${unconfirmed} have no confirmed destination.` : null,
    changed
      ? `${changed} not sent because the item or access to it changed while being prepared.`
      : null,
    busy ? `${busy} not sent because Novi’s database was busy.` : null,
    refused ? `${refused} not reached.` : null,
    unknown ? `${unknown} not confirmed. A message may have arrived.` : null,
    limit,
    timeout
      ? uncounted
        ? "Sending ran out of time."
        : `${left} could not be sent in time.`
      : null,
    problem,
    // With nobody left there is nothing to add to the counts.
    abandoned && !repeats
      ? "Sending stopped before it finished. Try again."
      : abandoned && left && !tooMany
        ? `Sending stopped before it finished. ${left} not sent.`
        : null,
    ending === "changed" ? "Changed while sending." : ending === "stopped" ? "Stopped." : null,
  ]);
  const actor = { subject: { type: "user" as const, userId: requestedBy }, request: null };
  const entity = { entityType: itemKind, entityId: itemId };
  await audit(services, db, actor, {
    ...entity,
    action: "subscription.send",
    details: {
      subscriptionId,
      jobId,
      dueAt: sending.dueAt.toISOString(),
      result,
      ending,
      recipients: tooMany ? null : total,
      tooMany,
      delivered,
      denied,
      stopped,
      unconfirmed,
      changed,
      busy,
      failed,
      definition,
      query,
      drawing,
      refused,
      unknown,
      left: tooMany ? null : left,
    },
  });
  if (!row) return;
  const now = services.clock.now();
  await advance(services, db, row, now);
  const fault = failed || unknown || problem || timeout || tooMany || abandoned;
  // A sending that ended early, or met only changes and contention, says nothing of the next one.
  const failures =
    ending !== "finished" || late || (!delivered && !fault && (changed || busy))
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
  for (const jobId of under) await finishSending(services, db, jobId, nothingUnsent());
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
    if (pending) await transaction(db, (tx) => changeReportZone(services, tx, saved.at));
  }
  const abandoned = await db
    .select({ id: sendings.jobId })
    .from(sendings)
    .leftJoin(jobs, eq(sendings.jobId, jobs.id))
    .where(or(isNull(jobs.id), eq(jobs.status, "failed"), eq(jobs.status, "done")));
  for (const { id } of abandoned)
    await transaction(db, (tx) =>
      finishSending(services, tx, id, { ...nothingUnsent(), abandoned: true }),
    );
  const rows = await db
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(lte(subscriptions.nextAt, services.clock.now()));
  for (const { id } of rows)
    await transaction(db, async (tx) => {
      const [row] = await tx
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.id, id))
        .for("update", { skipLocked: true });
      // The clock again, under the lock: what held the row may have moved it meanwhile.
      if (row) await advance(services, tx, row, services.clock.now());
    });
}
