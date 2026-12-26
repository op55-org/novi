import { setTimeout as wait } from "node:timers/promises";
import { NoviError, newId } from "@novi/core";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { type ReportAccess, sameReportAccess } from "../access/report.ts";
import { deliveryPerson } from "../access/subscriptions.ts";
import type { Channel, Sending } from "../channels/registry.ts";
import { messagePlace } from "../channels/settings.ts";
import type { Executor } from "../db/database.ts";
import { CommitUnknown, isTransientConflict, isWaitEnded } from "../db/errors.ts";
import { deliveries, jobs, subscriptions } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Attempt } from "../identity/rate-limit.ts";
import { loadUserSubject, type UserSubject } from "../identity/subject.ts";
import type { JobRun } from "../jobs/queue.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";
import { pauseReason, recipients, type Subscription } from "./items.ts";
import { reportMessage } from "./message.ts";
import type { Pictures } from "./pictures.ts";
import type { Unsent, UnsentCount } from "./schedule.ts";

/** The attempt number is monotone under the queue's lock, even after a suspension. */
export async function current(db: Executor, run: JobRun) {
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

/** Two transactions met, or one waited too long for a lock. The same work may go through in a moment. */
export const contended = (error: unknown) => isTransientConflict(error) || isWaitEnded(error);

/** How many times one reader's report is prepared before they are left out, the others going first. */
const PREPARATIONS = 3;
/** The pause before a report the database held up is prepared again. */
const CONTENTION_PAUSE_MS = 1000;
/** Between tries to write down what the relay answered: the first pause, doubling to the longest. */
const RECEIPT_PAUSE_MS = { first: 100, longest: 5000 };
/** How long a run that was ended goes on trying to write that down. The queue waits 30 seconds. */
const RECEIPT_GRACE_MS = 20_000;

/** One reader of a sending. */
export interface Reader {
  personId: string;
  /** The receipt of a copy handed over before, which may be handed over once more (`mayGoAgain`). */
  deliveryId: string | null;
  /** Whether that copy may have arrived all the same: the channel had it and never answered. */
  uncertain: boolean;
}

type Receipt = typeof deliveries.$inferSelect;

/**
 * Whether a copy may be handed over once more: only when its sender wrote
 * down that it saw no acceptance. An open receipt that says nothing is of a
 * sender that was lost, or that cannot write down what it was told, so the
 * copy may have been accepted, and whoever takes the sending over leaves it.
 */
export const mayGoAgain = ({ outcome, finishedAt, retryTokenHash }: Receipt) =>
  outcome !== null && !finishedAt && !retryTokenHash;

/** Calls the channel (`callPart`); `tokens` are the unsubscribe tokens it may quote, sealed as its own values are. */
export type CallChannel = <T>(run: () => T, tokens?: readonly string[]) => T;

/** What every copy of one sending shares. */
export interface CopyContext {
  services: Services;
  run: JobRun;
  /** Ends with the run or with the sending's own time. */
  signal: AbortSignal;
  row: Subscription;
  ownerName: string;
  startedAt: Date;
  channel: Channel;
  part: CallChannel;
  /** The unsubscribe tokens the channel was given, which closing it may quote. */
  handed: string[];
  session: Sending;
  pictures: Pictures;
  /** Counts who gets no copy, and why. */
  unsent: Unsent;
}

/**
 * Prepares each reader's copy and hands it over, one at a time. A reader
 * whose report changed under it, or whose handoff the database gave up for
 * other work, goes to the end of the line, at most `PREPARATIONS` times in
 * all. Returns early when the subscription ended or changed.
 */
export async function sendCopies(context: CopyContext, readers: readonly Reader[]) {
  const { services, signal, unsent } = context;
  const attachments = new Map<string, Buffer>();
  const line = readers.map((reader) => ({
    reader: { ...reader },
    prepared: 0,
    again: null as "changed" | "busy" | null,
  }));
  const prepare = async (turn: (typeof line)[number]) => {
    signal.throwIfAborted();
    if (turn.again === "busy") await wait(CONTENTION_PAUSE_MS, undefined, { signal });
    turn.prepared++;
    try {
      const place = await messagePlace(services, signal);
      return await sendCopy(context, turn.reader, place, attachments);
    } catch (error) {
      signal.throwIfAborted();
      if (contended(error)) return "busy";
      throw error;
    }
  };
  // The line grows as it is walked.
  for (const turn of line) {
    let next = await prepare(turn);
    if (next === "unanswered") {
      // Once more at once, with the same id and a reading of its own.
      turn.prepared = 0;
      turn.again = null;
      next = await prepare(turn);
    }
    if (next === "ended") return;
    if (next === null || next === "unanswered") continue;
    turn.again = next;
    if (turn.prepared < PREPARATIONS) line.push(turn);
    // A receipt speaks for a reader who has one.
    else if (turn.reader.deliveryId === null) unsent[next]++;
  }
}

/**
 * One preparation of one copy. Returns why it may be prepared again, or null
 * once the reader is settled. The place in the minute is taken before
 * anything is read; whatever ends this before a handoff is committed gives
 * it back.
 */
async function sendCopy(
  context: CopyContext,
  reader: Reader,
  place: Attempt,
  attachments: Map<string, Buffer>,
): Promise<"changed" | "busy" | "ended" | "unanswered" | null> {
  const { services, run, signal, row, channel, part, session, pictures, unsent } = context;
  const { budget } = session;
  const { db, logger } = services;
  const { uncertain } = reader;
  const again = reader.deliveryId !== null;
  // A receipt speaks for a reader who has one.
  const count = (kind: UnsentCount) => {
    if (!again) unsent[kind]++;
  };
  let handed = false;
  try {
    const subject = await loadUserSubject(db, reader.personId, null);
    const authorized = subject && (await deliveryPerson(db, subject));
    if (!subject || !authorized || !part(() => channel.destination(authorized))) {
      count("unconfirmed");
      return null;
    }
    const reading = await reportMessage(
      services,
      subject,
      row.spec,
      context.ownerName,
      run.id,
      context.startedAt.getTime(),
      signal,
      pictures,
      attachments,
      budget &&
        ((origin) => {
          const fits = part(() => budget(origin));
          return (each) => part(() => fits(each));
        }),
    );
    if (reading.kind === "denied") {
      count("denied");
      return null;
    }
    if (reading.kind === "failed") {
      for (const fault of reading.faults) count(fault);
      count("unread");
      return null;
    }
    const id = reader.deliveryId ?? newId();
    const token = Buffer.from(services.secrets.digest("unsubscribe", id), "hex").toString(
      "base64url",
    );
    const unsentAs = uncertain ? "unknown" : "failed";
    const handoff = await handOver(context, subject, reading.access, { id, token, again }).catch(
      async (error: unknown) => {
        // The receipt may stand, and nobody was offered this copy.
        if (error instanceof CommitUnknown)
          await writeReceipt(context, { id, again }, unsentAs, false);
        throw error;
      },
    );
    if (handoff === "changed" || handoff === "ended") return handoff;
    // The server this sending was taken over from has written down that the relay took it.
    if (handoff === "settled") return null;
    if (typeof handoff === "string") {
      count(handoff);
      return null;
    }
    handed = true;
    let offered = false;
    let outcome: Outcome = "sent";
    try {
      signal.throwIfAborted();
      offered = true;
      context.handed.push(token);
      await part(
        () =>
          session.send(handoff.target, {
            id,
            report: reading.report,
            token,
            origin: services.config.site.origin,
          }),
        [token],
      );
    } catch (error) {
      const kind = error instanceof NoviError ? (error.details?.kind ?? error.code) : "channel";
      const unanswered = offered && kind === "unknown";
      outcome = unanswered ? "unknown" : unsentAs;
      if (run.signal.aborted) {
        // The next attempt sends again what is known not to have been taken. An answer that was
        // still awaited, or an error the channel has no words for (`callPart`), tells nothing.
        const said = error instanceof NoviError && error.code !== "internal";
        if (!offered || (said && !unanswered))
          await writeReceipt(context, { id, again }, outcome, false);
        throw run.signal.reason;
      }
      if (offered) logger.warn("A report could not be delivered.", { kind, jobId: run.id });
      if (unanswered && !again && !signal.aborted) {
        await writeReceipt(context, { id, again }, outcome, false);
        reader.deliveryId = id;
        reader.uncertain = true;
        return "unanswered";
      }
      if (offered && outcome === "failed")
        unsent.problem = error instanceof NoviError ? error.message : "Delivery failed.";
    }
    for (const fault of reading.faults) unsent[fault]++;
    await writeReceipt(context, { id, again }, outcome, true);
    return null;
  } finally {
    // The place ends with its minute if even this fails, which must not hide why it is given back.
    if (!handed)
      await place.giveBack().catch((error: unknown) => {
        logger.warn("A place in the minute was not given back.", { jobId: run.id, error });
      });
  }
}

/** Everything decided about one reader is decided again here, under the handoff's own snapshot. */
function handOver(
  { services, run, row, channel, part }: CopyContext,
  subject: UserSubject,
  access: ReportAccess,
  { id, token, again }: { id: string; token: string; again: boolean },
) {
  return transaction(
    services.db,
    async (tx) => {
      await current(tx, run);
      const [active] = await tx
        .select()
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.id, row.id),
            eq(subscriptions.jobId, run.id),
            eq(subscriptions.revision, row.revision),
          ),
        )
        .for("share");
      if (!active || (await pauseReason(tx, active))) return "ended" as const;
      if (!(await recipients(tx, active.spec, row.id, subject.userId)).length)
        return "stopped" as const;
      const fresh = await deliveryPerson(tx, subject);
      const target = fresh && part(() => channel.destination(fresh));
      if (!target) return "unconfirmed" as const;
      if (!(await sameReportAccess(tx, subject, row.spec.item, access))) return "changed" as const;
      if (!again)
        await tx.insert(deliveries).values({
          tokenHash: hashToken(token),
          startedAt: services.clock.now(),
          id,
          jobId: run.id,
          subscriptionId: row.id,
          userId: subject.userId,
        });
      else {
        // `mayGoAgain` once more. The receipt says nothing again until this copy is answered.
        const [open] = await tx
          .update(deliveries)
          .set({ retryTokenHash: hashToken(token), outcome: null })
          .where(
            and(
              eq(deliveries.id, id),
              isNull(deliveries.finishedAt),
              isNull(deliveries.retryTokenHash),
              isNotNull(deliveries.outcome),
            ),
          )
          .returning({ id: deliveries.id });
        if (!open) return "settled" as const;
      }
      return { target };
    },
    { isolationLevel: "repeatable read" },
  );
}

/** What a sender saw of a copy it handed over: accepted, not taken, or no answer. */
type Outcome = "sent" | "failed" | "unknown";

/**
 * Writes down what a sender saw of a copy, and returns only once it is
 * written: whatever comes next may end this attempt, and what is written is
 * all a later one knows. `final` closes the receipt; without it the copy may
 * be handed over once more. It needs no claim on the job: what the relay said
 * stays so when the run was stopped or another server has it, so it is tried
 * for a while after that too. A finished receipt is left as it is, and so is
 * one of a copy handed over once more since (`again` says which handoff this
 * is of): that one's sender may have offered it, which a word of the first
 * would hide.
 */
async function writeReceipt(
  { services, run }: CopyContext,
  { id, again }: { id: string; again: boolean },
  outcome: Outcome,
  final: boolean,
) {
  let ended: number | null = null;
  for (let pause = RECEIPT_PAUSE_MS.first; ; pause = Math.min(pause * 2, RECEIPT_PAUSE_MS.longest))
    try {
      await transaction(services.db, async (tx) => {
        await tx
          .update(deliveries)
          .set({ outcome, ...(final ? { finishedAt: services.clock.now() } : {}) })
          .where(
            and(
              eq(deliveries.id, id),
              isNull(deliveries.finishedAt),
              again ? isNotNull(deliveries.retryTokenHash) : isNull(deliveries.retryTokenHash),
            ),
          );
      });
      return;
    } catch (error) {
      if (pause === RECEIPT_PAUSE_MS.first)
        services.logger.warn("A report's receipt could not be written yet.", {
          jobId: run.id,
          error,
        });
      if (run.signal.aborted) {
        ended ??= performance.now();
        if (performance.now() - ended > RECEIPT_GRACE_MS) throw error;
      }
      await wait(pause);
    }
}
