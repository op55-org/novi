import { NoviError, nextOccurrence, REPORT_LIMITS } from "@novi/core";
import { and, eq, isNotNull, lte, ne, or } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { jobs, subscriptions } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { pauseReason, type Subscription } from "./items.ts";

/** Advance the cursor and enqueue under the same subscription row lock. */
export async function queueSending(
  services: Services,
  db: Executor,
  row: Subscription,
  now: Date,
  requestedBy = row.ownerId,
) {
  const id = await services.jobs.enqueue(db, {
    kind: "subscription",
    dedupeKey: `subscription:${row.id}`,
    payload: { subscriptionId: row.id, revision: row.revision, at: now.getTime(), requestedBy },
  });
  if (!id)
    throw new NoviError("conflict", "This subscription is already sending. Wait for it to finish.");
  await db.update(subscriptions).set({ jobId: id }).where(eq(subscriptions.id, row.id));
}

/** Record an occurrence even if the installation was down or the preceding job overlapped it. */
export async function outcome(
  services: Services,
  db: Executor,
  row: Subscription,
  result: string,
  counts?: { total: number; delivered: number; denied: number },
  requestedBy = row.ownerId,
) {
  const failures = counts ? (counts.delivered ? 0 : row.failures + 1) : row.failures;
  const pause = failures >= REPORT_LIMITS.failures && !row.paused;
  const actor = { subject: { type: "user" as const, userId: requestedBy }, request: null };
  const entry = { entityType: row.spec.item.kind, entityId: row.spec.item.id };
  await db
    .update(subscriptions)
    .set({
      result,
      lastAt: services.clock.now(),
      failures,
      ...(counts ? { jobId: null } : {}),
      ...(pause ? { paused: true, revision: row.revision + 1 } : {}),
    })
    .where(eq(subscriptions.id, row.id));
  await audit(services, db, actor, {
    ...entry,
    action: "subscription.send",
    details: {
      subscriptionId: row.id,
      result,
      recipients: counts?.total ?? 0,
      delivered: counts?.delivered ?? 0,
    },
  });
  if (pause)
    await audit(services, db, actor, {
      ...entry,
      action: "subscription.pause",
      details: { subscriptionId: row.id },
    });
}

/** One catch-up at most, for the most recent occurrence within the grace period. */
export async function dueSubscriptions(services: Services) {
  const now = services.clock.now();
  const zone = (await readInstanceSettings(services.db)).reportTimeZone;
  const due = or(
    lte(subscriptions.nextAt, now),
    ne(subscriptions.zone, zone),
    isNotNull(subscriptions.jobId),
  );
  const rows = await services.db.select({ id: subscriptions.id }).from(subscriptions).where(due);
  for (const { id } of rows)
    await transaction(services.db, async (db) => {
      const [row] = await db
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.id, id), due))
        .for("update", { skipLocked: true });
      if (!row) return;
      if (row.jobId) {
        const [job] = await db
          .select({ status: jobs.status })
          .from(jobs)
          .where(eq(jobs.id, row.jobId));
        if (!job || job.status === "failed" || job.status === "done") {
          await outcome(services, db, row, "Sending stopped before it finished. Try again.", {
            total: 0,
            delivered: 0,
            denied: 0,
          });
          return;
        }
      }
      if (row.nextAt > now && row.zone === zone) return;
      const schedule = row.spec.schedule;
      const nextAt = new Date(nextOccurrence(schedule, zone, now.getTime()));
      await db.update(subscriptions).set({ nextAt, zone }).where(eq(subscriptions.id, id));
      if (row.zone !== zone || (await pauseReason(db, row))) return;
      if (row.jobId)
        return outcome(
          services,
          db,
          row,
          "Skipped because the previous sending was still running.",
        );
      const latestStart = now.getTime() - REPORT_LIMITS.lateMs;
      if (row.nextAt.getTime() <= latestStart) {
        await outcome(services, db, row, "Missed while the server was unavailable.");
        if (nextOccurrence(schedule, zone, latestStart) > now.getTime()) return;
      }
      await queueSending(services, db, row, now);
    });
}
