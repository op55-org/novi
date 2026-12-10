import { NoviError } from "@novi/core";
import { and, eq, lt, sql } from "drizzle-orm";
import { rateLimits } from "../db/schema.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";

/**
 * Rate limits kept in the application database, so every server behind a
 * load balancer counts the same attempts. Each limit is a fixed window: at
 * most `max` events per `windowMs` per key. Keys are hashed, so the table
 * holds no email addresses.
 */
export interface RateLimit {
  /** Names the limit in keys and messages: `sign-in-account`. */
  name: string;
  max: number;
  windowMs: number;
}

/** Sign-in attempts per account that did not succeed: 10 in 15 minutes. */
export const SIGN_IN_PER_ACCOUNT: RateLimit = {
  name: "sign-in-account",
  max: 10,
  windowMs: 15 * 60_000,
};

/** Sign-in attempts per client address that did not succeed: 50 in 15 minutes. */
export const SIGN_IN_PER_ADDRESS: RateLimit = {
  name: "sign-in-address",
  max: 50,
  windowMs: 15 * 60_000,
};

/**
 * Sign-ins through a provider begun per client address: 200 in 15 minutes.
 * Each makes a row and may ask the provider for its settings, so they are
 * counted whether they end well or not.
 */
export const PROVIDER_START_PER_ADDRESS: RateLimit = {
  name: "provider-start-address",
  max: 200,
  windowMs: 15 * 60_000,
};

/** Returns from a provider per client address that did not sign anyone in: 50 in 15 minutes. */
export const PROVIDER_CALLBACK_PER_ADDRESS: RateLimit = {
  name: "provider-callback-address",
  max: 50,
  windowMs: 15 * 60_000,
};

/** Attempts at setup per client address: 20 in 15 minutes. */
export const SETUP_PER_ADDRESS: RateLimit = {
  name: "setup-address",
  max: 20,
  windowMs: 15 * 60_000,
};

const keyOf = (limit: RateLimit, subject: string) => `${limit.name}:${hashToken(subject)}`;

/** An attempt that was counted; a success gives it back. */
export interface Attempt {
  /** Uncounts this attempt alone (never others in flight). Safe to call more than once. */
  giveBack(): Promise<void>;
}

/**
 * Counts one attempt against `limit` for `subject`, before the work it
 * limits (hashing a password), and refuses with `rate-limited` when that
 * makes more than `limit.max` in the window. Counting and reading the count
 * are one statement, so attempts made at once cannot each see room for one
 * more. Attempts that fail stay counted; one that succeeds is given back,
 * so successes alone never lock anyone out.
 */
export async function takeAttempt(
  services: Pick<Services, "clock" | "db">,
  limit: RateLimit,
  subject: string,
): Promise<Attempt> {
  const now = services.clock.now();
  const ended = new Date(now.getTime() - limit.windowMs);
  const key = keyOf(limit, subject);
  const [row] = await services.db
    .insert(rateLimits)
    .values({ key, windowStart: now, count: 1 })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`case when ${rateLimits.windowStart} <= ${ended} then 1 else ${rateLimits.count} + 1 end`,
        windowStart: sql`case when ${rateLimits.windowStart} <= ${ended} then ${now} else ${rateLimits.windowStart} end`,
      },
    })
    .returning({ count: rateLimits.count, windowStart: rateLimits.windowStart });
  if (!row) throw new Error("Counting an attempt returned nothing.");
  if (row.count > limit.max) {
    const ends = row.windowStart.getTime() + limit.windowMs;
    const minutes = Math.max(1, Math.ceil((ends - now.getTime()) / 60_000));
    throw new NoviError(
      "rate-limited",
      `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      { details: { retryAfterSeconds: Math.max(1, Math.ceil((ends - now.getTime()) / 1000)) } },
    );
  }
  let given = false;
  return {
    async giveBack() {
      if (given) return;
      given = true;
      await services.db
        .update(rateLimits)
        .set({ count: sql`greatest(${rateLimits.count} - 1, 0)` })
        .where(and(eq(rateLimits.key, key), eq(rateLimits.windowStart, row.windowStart)));
    },
  };
}

/** Deletes counters whose windows have long ended. Run by the pruning job. */
export async function pruneRateLimits(services: Pick<Services, "clock" | "db">): Promise<void> {
  const cutoff = new Date(services.clock.now().getTime() - 24 * 60 * 60_000);
  await services.db.delete(rateLimits).where(lt(rateLimits.windowStart, cutoff));
}
