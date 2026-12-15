import { NoviError, newId, REPORT_LIMITS } from "@novi/core";
import { builtinVisualizations, createVisualizationRegistry } from "@novi/viz";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Message } from "../channels/registry.ts";
import { configured, messagePlace } from "../channels/settings.ts";
import type { Executor } from "../db/database.ts";
import { deliveries, jobs, subscriptions, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { loadUserSubject } from "../identity/subject.ts";
import type { JobRun } from "../jobs/queue.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";
import { pauseReason, recipients, tooManyRecipients } from "./items.ts";
import { reportMessage } from "./message.ts";
import { dueSubscriptions, outcome } from "./schedule.ts";

/** The attempt number is monotone under the queue's lock, even after a suspension. */
async function current(db: Executor, run: JobRun) {
  run.signal.throwIfAborted();
  const [claim] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, run.id),
        eq(jobs.attempts, run.attempt),
        eq(jobs.status, "running"),
        gt(jobs.leaseExpiresAt, sql`now()`),
      ),
    )
    .for("share");
  if (!claim) throw new NoviError("unavailable", "Another server is finishing this sending.");
}

/** One job may have several attempts. Never hold a transaction across a query or a handoff. */
export function registerReports(services: Services) {
  const registry = createVisualizationRegistry(builtinVisualizations());
  services.jobs.schedule("due-subscriptions", 30000, () => dueSubscriptions(services));
  services.jobs.register(
    "subscription",
    async (payload, run) => {
      const { db, clock } = services;
      const { subscriptionId: id, revision, at, requestedBy } = payload;
      if (
        typeof id !== "string" ||
        typeof at !== "number" ||
        typeof revision !== "number" ||
        typeof requestedBy !== "string"
      )
        throw new Error("Invalid subscription job.");
      const [row] = await db
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.id, id), eq(subscriptions.jobId, run.id)));
      if (!row) return;
      const counts = { total: 0, delivered: 0, denied: 0 };
      let problem = "No recipients could open this item. Check access and the saved questions.";
      let completed = false;
      const remaining = REPORT_LIMITS.durationMs - (clock.now().getTime() - at);
      const signal = AbortSignal.any([
        run.signal,
        AbortSignal.timeout(Math.max(1, Math.min(remaining, REPORT_LIMITS.durationMs))),
      ]);
      try {
        const [owner] = await db
          .select({ name: users.name })
          .from(users)
          .where(eq(users.id, row.ownerId));
        if (!owner || revision !== row.revision || (await pauseReason(db, row))) {
          completed = true;
          return;
        }
        const audience = await recipients(db, row.spec, id);
        counts.total = audience.length;
        if (audience.length > REPORT_LIMITS.recipients) throw tooManyRecipients();
        const { channel, value } = await configured(services, row.spec.channel);
        const attachments = new Map<string, Buffer>();
        for (const person of audience) {
          if (signal.aborted || remaining <= 0) break;
          const [prior] = await db
            .select()
            .from(deliveries)
            .where(and(eq(deliveries.jobId, run.id), eq(deliveries.userId, person.id)));
          if (prior?.finishedAt) {
            counts.delivered++;
            continue;
          }
          const subject = await loadUserSubject(db, person.id, null);
          if (!subject) {
            counts.denied++;
            continue;
          }
          const deliveryId = prior?.id ?? newId();
          const token = Buffer.from(
            services.secrets.digest("unsubscribe", deliveryId),
            "hex",
          ).toString("base64url");
          let message: Message | null;
          try {
            message = await reportMessage(
              services,
              subject,
              row.spec,
              owner.name,
              run.id,
              deliveryId,
              token,
              at,
              signal,
              registry,
              attachments,
            );
          } catch (e) {
            if (e instanceof NoviError && (e.code === "not-found" || e.code === "forbidden"))
              counts.denied++;
            else
              problem =
                "This report could not be read. Check the item, filters and number of questions.";
            services.logger.warn("A report was unavailable.", {
              kind: e instanceof NoviError ? e.code : "report",
              jobId: run.id,
            });
            continue;
          }
          if (!message) {
            problem = "No question could run. Check the item, filters and data access.";
            continue;
          }
          await messagePlace(services);
          const begin = await transaction(db, async (tx) => {
            await current(tx, run);
            const [active] = await tx
              .select()
              .from(subscriptions)
              .where(
                and(
                  eq(subscriptions.id, id),
                  eq(subscriptions.jobId, run.id),
                  eq(subscriptions.revision, revision),
                ),
              )
              .for("share");
            if (!active || (await pauseReason(tx, active))) return "cancel";
            const [same] = await tx
              .select({ id: users.id })
              .from(users)
              .where(
                and(
                  eq(users.id, person.id),
                  eq(users.email, subject.email),
                  eq(users.active, true),
                  eq(users.emailVerified, true),
                ),
              );
            if (!same || !(await recipients(tx, active.spec, id, person.id)).length) return "skip";
            const receipt = { tokenHash: hashToken(token), startedAt: clock.now() };
            if (prior)
              await tx.update(deliveries).set(receipt).where(eq(deliveries.id, deliveryId));
            else
              await tx.insert(deliveries).values({
                ...receipt,
                id: deliveryId,
                jobId: run.id,
                subscriptionId: id,
                userId: person.id,
              });
            return "send";
          });
          if (begin === "cancel" || signal.aborted) break;
          if (begin === "skip") continue;
          try {
            await channel.send(value, subject, message, signal);
          } catch (e) {
            run.signal.throwIfAborted();
            problem =
              e instanceof NoviError
                ? e.message
                : "Delivery failed. Ask an administrator to test the channel.";
            services.logger.warn("A report could not be delivered.", {
              kind: e instanceof NoviError ? (e.details?.kind ?? e.code) : "channel",
              jobId: run.id,
            });
            continue;
          }
          await transaction(db, async (tx) => {
            await current(tx, run);
            await tx
              .update(deliveries)
              .set({ finishedAt: clock.now() })
              .where(eq(deliveries.id, deliveryId));
          });
          counts.delivered++;
        }
        completed = true;
      } catch (error) {
        if (!(error instanceof NoviError)) throw error;
        completed = true;
        problem = error.message;
      } finally {
        if (completed && !run.signal.aborted)
          await transaction(db, async (tx) => {
            await current(tx, run);
            const [latest] = await tx
              .select()
              .from(subscriptions)
              .where(and(eq(subscriptions.id, id), eq(subscriptions.jobId, run.id)))
              .for("update");
            if (!latest) return;
            if (latest.revision !== revision || (await pauseReason(tx, latest))) {
              await tx.update(subscriptions).set({ jobId: null }).where(eq(subscriptions.id, id));
              return;
            }
            if (signal.aborted || remaining <= 0)
              problem =
                "Sending took longer than 15 minutes. Choose fewer recipients or questions.";
            const { total, delivered, denied } = counts;
            const summary =
              delivered === total && total
                ? "Sent"
                : `${delivered} of ${total} sent. ${denied ? `${denied} could not open the item. ` : ""}${delivered + denied < total || !total ? problem : ""}`.trim();
            await outcome(services, tx, latest, summary, counts, requestedBy);
          });
      }
    },
    { timeoutMs: REPORT_LIMITS.durationMs + 30000 },
  );
}
