import { NoviError } from "@novi/core";
import { eq, lt, sql } from "drizzle-orm";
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

/** Failed sign-ins per account: 10 in 15 minutes. */
export const SIGN_IN_PER_ACCOUNT: RateLimit = {
  name: "sign-in-account",
  max: 10,
  windowMs: 15 * 60_000,
};

/** Failed sign-ins per client address: 50 in 15 minutes. */
export const SIGN_IN_PER_ADDRESS: RateLimit = {
  name: "sign-in-address",
  max: 50,
  windowMs: 15 * 60_000,
};

const keyOf = (limit: RateLimit, subject: string) => `${limit.name}:${hashToken(subject)}`;

/** Refuses with `rate-limited` when `subject` has used up `limit` in the current window. */
export async function checkRateLimit(
  services: Pick<Services, "clock" | "db">,
  limit: RateLimit,
  subject: string,
): Promise<void> {
  const now = services.clock.now().getTime();
  const [row] = await services.db
    .select()
    .from(rateLimits)
    .where(eq(rateLimits.key, keyOf(limit, subject)));
  if (!row) return;
  const ends = row.windowStart.getTime() + limit.windowMs;
  if (now < ends && row.count >= limit.max) {
    const minutes = Math.ceil((ends - now) / 60_000);
    throw new NoviError(
      "rate-limited",
      `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      { details: { retryAfterSeconds: Math.ceil((ends - now) / 1000) } },
    );
  }
}

/** Counts one event against `limit` for `subject`, starting a new window when the last has ended. */
export async function hitRateLimit(
  services: Pick<Services, "clock" | "db">,
  limit: RateLimit,
  subject: string,
): Promise<void> {
  const now = services.clock.now();
  const windowEnd = new Date(now.getTime() - limit.windowMs);
  await services.db
    .insert(rateLimits)
    .values({ key: keyOf(limit, subject), windowStart: now, count: 1 })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`case when ${rateLimits.windowStart} <= ${windowEnd} then 1 else ${rateLimits.count} + 1 end`,
        windowStart: sql`case when ${rateLimits.windowStart} <= ${windowEnd} then ${now} else ${rateLimits.windowStart} end`,
      },
    });
}

/** Forgets the events counted for `subject` (after a successful sign-in). */
export async function clearRateLimit(
  services: Pick<Services, "db">,
  limit: RateLimit,
  subject: string,
): Promise<void> {
  await services.db.delete(rateLimits).where(eq(rateLimits.key, keyOf(limit, subject)));
}

/** Deletes counters whose windows have long ended. Run by the pruning job. */
export async function pruneRateLimits(services: Pick<Services, "clock" | "db">): Promise<void> {
  const cutoff = new Date(services.clock.now().getTime() - 24 * 60 * 60_000);
  await services.db.delete(rateLimits).where(lt(rateLimits.windowStart, cutoff));
}
