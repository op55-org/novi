import { and, eq, lt, or, sql } from "drizzle-orm";
import { inTexts } from "../db/arrays.ts";
import { DB_NOW, interval } from "../db/now.ts";
import { rateLimits } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";

/**
 * Wrong passwords for one person sent on to a provider that checks them (a
 * directory), from anywhere: as many in a row as the provider's settings
 * say, then none for half an hour after the last.
 *
 * A directory counts wrong passwords itself and locks the account past its
 * own limit, everywhere; most forget them once some time passes without
 * one, or a right one comes. Staying below the one and waiting out the
 * other, Novi's sign-in page locks nobody out of the directory (one that
 * remembers for longer than this can still be filled, a few at a time).
 * The person is the provider's own id for them, so the ways of typing one
 * name share the count.
 *
 * Unlike the limits of `rate-limit.ts`, what counts depends on what became
 * of each guess, so each is a row of its own in the application database:
 *
 * - **Out**: counted before it is sent, since many are sent at once. It
 *   goes on counting if no answer ever comes: the directory may have
 *   counted it.
 * - **Wrong**, as the directory answered.
 * - A guess that was **right** is gone, and with it the wrong ones answered
 *   before it was sent, which the directory forgot when it took it. Ones
 *   still out, and wrong ones answered since, stay: it may have counted
 *   those after.
 * - One the directory answered without judging it is gone, alone.
 */

/** What became of a guess once the provider answered it. */
export type GuessAnswer = "right" | "wrong" | "not-judged";

/** A guess that was counted and may be sent on. */
export interface PendingGuess {
  /**
   * Says how the provider answered, as soon as it has: whatever else is
   * asked of it afterwards says nothing of the password. A guess nothing
   * is said of counts as wrong. Only the first call counts.
   */
  answered(answer: GuessAnswer): Promise<void>;
}

/** Names these guesses, in keys and in what is noted when they run out. */
export const GUESSES = { name: "provider-password-person", windowMs: 30 * 60_000 };

/** The most guesses in a row a provider's settings may allow: a row each. */
export const MAX_GUESSES = 100;

/** A guess's row, in its `count`. */
const OUT = 1;
const WRONG = 2;

/**
 * Counts a guess at the password of `person` (text that names one person
 * at one provider), or answers null, writing nothing, when `most` in a row
 * are counted already.
 */
export async function takeGuess(
  services: Pick<Services, "db">,
  person: string,
  most: number,
): Promise<PendingGuess | null> {
  const own = `${GUESSES.name}:${hashToken(person)}`;
  const rows = Array.from({ length: MAX_GUESSES }, (_, n) => `${own}:${n}`);
  const theirs = inTexts(rateLimits.key, rows);
  const taken = await transaction(services.db, async (tx) => {
    // One at a time for a person, on every server: guesses made at once would each see room.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${own}, 0))`);
    const counted = await tx
      .select({
        key: rateLimits.key,
        counts: sql<boolean>`${rateLimits.windowStart} > ${DB_NOW} - ${interval(GUESSES.windowMs)}`,
      })
      .from(rateLimits)
      .where(theirs);
    // Half an hour after the last of them, all are forgotten together.
    const inARow = counted.some((guess) => guess.counts) ? counted : [];
    if (inARow.length >= Math.min(most, MAX_GUESSES)) return null;
    if (inARow.length === 0) await tx.delete(rateLimits).where(theirs);
    const used = new Set(inARow.map((guess) => guess.key));
    const free = rows.find((key) => !used.has(key));
    if (free === undefined) return null;
    const [row] = await tx
      .insert(rateLimits)
      .values({ key: free, windowStart: DB_NOW, count: OUT })
      .returning({ key: rateLimits.key, at: rateLimits.windowStart });
    return row ?? null;
  });
  if (!taken) return null;
  /** This guess's own row, unless it was forgotten and its place taken since. */
  const itself = and(
    eq(rateLimits.key, taken.key),
    eq(rateLimits.windowStart, taken.at),
    eq(rateLimits.count, OUT),
  );
  let said = false;
  return {
    async answered(answer) {
      if (said) return;
      said = true;
      if (answer === "wrong") {
        await services.db
          .update(rateLimits)
          .set({ count: WRONG, windowStart: DB_NOW })
          .where(itself);
        return;
      }
      // Answered before this one was counted, so before it was sent.
      const before = and(
        theirs,
        eq(rateLimits.count, WRONG),
        lt(rateLimits.windowStart, taken.at),
      );
      await services.db.delete(rateLimits).where(answer === "right" ? or(itself, before) : itself);
    },
  };
}
