import { NoviError, newId, REPORT_LIMITS } from "@novi/core";
import { and, eq, gt, sql } from "drizzle-orm";
import { sameReportAccess } from "../access/report.ts";
import { deliveryPerson } from "../access/subscriptions.ts";
import { configured, messagePlace } from "../channels/settings.ts";
import type { Executor } from "../db/database.ts";
import {
  deliveries,
  jobs,
  sendings,
  subscriptionStops,
  subscriptions,
  users,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Attempt } from "../identity/rate-limit.ts";
import { loadUserSubject } from "../identity/subject.ts";
import type { JobRun } from "../jobs/queue.ts";
import { hashToken } from "../platform/tokens.ts";
import { callPart } from "../services/parts.ts";
import type { Services } from "../services.ts";
import { pauseReason, recipients, tooManyRecipients } from "./items.ts";
import { reportMessage } from "./message.ts";
import { Pictures } from "./pictures.ts";
import { dueSubscriptions, finishSending, type Unsent } from "./schedule.ts";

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
  services.jobs.schedule("due-subscriptions", 30000, () => dueSubscriptions(services));
  services.jobs.register(
    "subscription",
    async (_, run) => {
      const { db, clock } = services;
      const sending = await transaction(db, async (tx) => {
        await current(tx, run);
        const [row] = await tx
          .update(sendings)
          .set({
            startedAt: sql`coalesce(${sendings.startedAt},${clock.now().toISOString()}::timestamptz)`,
          })
          .where(eq(sendings.jobId, run.id))
          .returning();
        return row;
      });
      if (!sending?.startedAt) return;
      const { subscriptionId: id, revision, startedAt, dueAt } = sending;
      const remaining = REPORT_LIMITS.durationMs - (clock.now().getTime() - startedAt.getTime());
      const signal = AbortSignal.any([
        run.signal,
        AbortSignal.timeout(Math.max(1, Math.min(remaining, REPORT_LIMITS.durationMs))),
      ]);
      const unsent: Unsent = {
        denied: 0,
        stopped: 0,
        unconfirmed: 0,
        query: 0,
        definition: 0,
        drawing: 0,
        unread: 0,
      };
      async function deliver() {
        if (startedAt.getTime() - dueAt.getTime() >= REPORT_LIMITS.lateMs) {
          unsent.late = true;
          return;
        }
        if (remaining <= 0) {
          unsent.timeout = true;
          return;
        }
        const [row] = await db
          .select()
          .from(subscriptions)
          .where(
            and(
              eq(subscriptions.id, id),
              eq(subscriptions.jobId, run.id),
              eq(subscriptions.revision, revision),
            ),
          );
        if (!row || (await pauseReason(db, row))) return;
        const [owner] = await db
          .select({ name: users.name })
          .from(users)
          .where(eq(users.id, row.ownerId));
        if (!owner) return;
        const audience = await recipients(db, row.spec);
        if (audience.length > REPORT_LIMITS.recipients) throw tooManyRecipients();
        await transaction(db, async (tx) => {
          await current(tx, run);
          await tx
            .update(sendings)
            .set({ recipients: audience.length })
            .where(eq(sendings.jobId, run.id));
        });
        const stops = new Set(
          (
            await db
              .select()
              .from(subscriptionStops)
              .where(eq(subscriptionStops.subscriptionId, id))
          ).map((r) => r.userId),
        );
        const receipts = new Map(
          (await db.select().from(deliveries).where(eq(deliveries.jobId, run.id))).map((r) => [
            r.userId,
            r,
          ]),
        );
        // The random suffix rotates priority but stays the same on takeover.
        const first = Number.parseInt(run.id.slice(-8), 16) % Math.max(1, audience.length);
        const { channel, value, call } = await configured(services, row.spec.channel);
        /** Calls the channel; `tokens` are the unsubscribe tokens it may quote, sealed as its own values are. */
        const part = <T>(run: () => T, tokens: readonly string[] = []) =>
          callPart(services, { ...call, secrets: [...call.secrets, ...tokens] }, run);
        const handed: string[] = [];
        const attachments = new Map<string, Buffer>();
        const session = part(() => channel.open(value, signal));
        const { budget } = session;
        const pictures = new Pictures(signal, services.visualizations);
        try {
          for (const person of [...audience.slice(first), ...audience.slice(0, first)]) {
            signal.throwIfAborted();
            const prior = receipts.get(person.id);
            if (prior?.finishedAt || prior?.retryTokenHash) continue;
            if (stops.has(person.id)) {
              if (!prior) unsent.stopped++;
              continue;
            }
            const deliveryId = prior?.id ?? newId();
            const token = Buffer.from(
              services.secrets.digest("unsubscribe", deliveryId),
              "hex",
            ).toString("base64url");
            let uncertain = !!prior;
            let reread = false;
            let place: Attempt | undefined;
            for (;;) {
              place ??= await messagePlace(services, signal);
              const subject = await loadUserSubject(db, person.id, null);
              const authorized = subject && (await deliveryPerson(db, subject));
              if (!subject || !authorized || !part(() => channel.destination(authorized))) {
                await place.giveBack();
                if (!uncertain) unsent.unconfirmed++;
                break;
              }
              const reading = await reportMessage(
                services,
                subject,
                row.spec,
                owner.name,
                run.id,
                startedAt.getTime(),
                signal,
                pictures,
                attachments,
                budget &&
                  ((origin) => {
                    const fits = part(() => budget(origin));
                    return (each) => part(() => fits(each));
                  }),
              );
              if (reading.kind !== "read") {
                await place.giveBack();
                if (!uncertain) {
                  unsent[reading.kind]++;
                  if (reading.kind !== "denied") unsent.unread++;
                }
                break;
              }
              const { report, access } = reading;
              const handoff = await transaction(
                db,
                async (tx) => {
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
                  if (!active || (await pauseReason(tx, active))) return null;
                  if (!(await recipients(tx, active.spec, id, person.id)).length) {
                    return "stopped" as const;
                  }
                  const fresh = await deliveryPerson(tx, subject);
                  const target = fresh && part(() => channel.destination(fresh));
                  if (!target) return "unconfirmed" as const;
                  if (!(await sameReportAccess(tx, subject, row.spec.item, access)))
                    return "stale" as const;
                  if (!uncertain)
                    await tx.insert(deliveries).values({
                      tokenHash: hashToken(token),
                      startedAt: clock.now(),
                      id: deliveryId,
                      jobId: run.id,
                      subscriptionId: id,
                      userId: person.id,
                    });
                  else
                    await tx
                      .update(deliveries)
                      .set({ retryTokenHash: hashToken(token) })
                      .where(eq(deliveries.id, deliveryId));
                  return { target };
                },
                { isolationLevel: "repeatable read" },
              );

              if (handoff === "stale" && !reread) {
                reread = true;
                continue;
              }
              if (handoff === null || typeof handoff === "string") {
                await place.giveBack();
                if (handoff === null) return;
                if (!uncertain) unsent[handoff === "stale" ? "denied" : handoff]++;
                break;
              }
              signal.throwIfAborted();
              let outcome: "sent" | "failed" | "unknown" = "sent";
              try {
                handed.push(token);
                await part(
                  () =>
                    session.send(handoff.target, {
                      id: deliveryId,
                      report,
                      token,
                      origin: services.config.site.origin,
                    }),
                  [token],
                );
              } catch (error) {
                run.signal.throwIfAborted();
                const kind =
                  error instanceof NoviError ? (error.details?.kind ?? error.code) : "channel";
                services.logger.warn("A report could not be delivered.", { kind, jobId: run.id });
                if (kind === "unknown" && !uncertain && !signal.aborted) {
                  uncertain = true;
                  place = undefined;
                  reread = false;
                  continue;
                }
                outcome = kind === "unknown" || uncertain ? "unknown" : "failed";
                if (outcome === "failed")
                  unsent.problem = error instanceof NoviError ? error.message : "Delivery failed.";
              }
              for (const kind of reading.faults) unsent[kind]++;
              await transaction(db, async (tx) => {
                await current(tx, run);
                await tx
                  .update(deliveries)
                  .set({ outcome, finishedAt: clock.now() })
                  .where(eq(deliveries.id, deliveryId));
              });
              break;
            }
          }
        } finally {
          try {
            part(() => session.close(), handed);
          } finally {
            await pictures.close();
          }
        }
      }
      try {
        await deliver();
      } catch (error) {
        run.signal.throwIfAborted();
        if (signal.aborted) unsent.timeout = true;
        else if (error instanceof NoviError) unsent.problem = error.message;
        else throw error;
      }
      await transaction(db, async (tx) => {
        await current(tx, run);
        await finishSending(services, tx, run.id, unsent);
      });
    },
    { concurrency: 2, timeoutMs: REPORT_LIMITS.durationMs + 30000 },
  );
}
