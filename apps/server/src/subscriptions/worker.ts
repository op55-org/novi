import { NoviError, REPORT_LIMITS } from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { configured } from "../channels/settings.ts";
import { momentaryFailure } from "../db/errors.ts";
import { deliveries, sendings, subscriptionStops, subscriptions, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { callPart } from "../services/parts.ts";
import type { Services } from "../services.ts";
import {
  type CallChannel,
  contended,
  current,
  mayGoAgain,
  type Reader,
  sendCopies,
} from "./copy.ts";
import { pauseReason, recipients } from "./items.ts";
import { Pictures } from "./pictures.ts";
import { dueSubscriptions, finishSending, nothingUnsent } from "./schedule.ts";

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
      const unsent = nothingUnsent();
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
        if (audience.length > REPORT_LIMITS.recipients) {
          unsent.tooMany = true;
          return;
        }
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
        const readers: Reader[] = [];
        for (const { id: personId } of [...audience.slice(first), ...audience.slice(0, first)]) {
          const prior = receipts.get(personId);
          if (prior && !mayGoAgain(prior)) continue;
          if (!stops.has(personId))
            readers.push({
              personId,
              deliveryId: prior?.id ?? null,
              uncertain: prior?.outcome === "unknown",
            });
          else if (!prior) unsent.stopped++;
        }
        const { channel, value, call } = await configured(services, row.spec.channel);
        const part: CallChannel = (run, tokens = []) =>
          callPart(services, { ...call, secrets: [...call.secrets, ...tokens] }, run);
        const handed: string[] = [];
        const session = part(() => channel.open(value, signal));
        const pictures = new Pictures(signal, {
          visualizations: services.visualizations,
          limits: services.drawing,
        });
        try {
          await sendCopies(
            {
              services,
              run,
              signal,
              row,
              ownerName: owner.name,
              startedAt,
              channel,
              part,
              handed,
              session,
              pictures,
              unsent,
            },
            readers,
          );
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
        // The queue runs the sending again, and it goes on from its receipts.
        else if (contended(error) || momentaryFailure(error)) throw error;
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
