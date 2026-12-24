import { isIP } from "node:net";
import { isNoviError, NoviError } from "@novi/core";
import { and, eq, lt, or, sql } from "drizzle-orm";
import { DB_NOW, interval } from "../db/now.ts";
import { rateLimits } from "../db/schema.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";

/**
 * Rate limits kept in the application database, so every server behind a
 * load balancer counts the same attempts. Each limit is a fixed window: at
 * most `max` events per `windowMs` per key. Keys are hashed, so the table
 * holds no email addresses.
 *
 * Each limit is chosen so that whoever can fill it is the one it limits:
 * an address is keyed by its network (`addressKey`), an account's own
 * limit is far above what ten guesses from elsewhere make, and work that
 * a page elsewhere can cause (a callback) is counted only once the request
 * is known to have begun in this browser.
 */
export interface RateLimit {
  /** Names the limit in keys and messages: `sign-in-account`. */
  name: string;
  max: number;
  windowMs: number;
  /**
   * Whether each counted attempt begins the window again, so that `max` in
   * a row are followed by `windowMs` without any, however they are timed.
   * Otherwise the window runs from its first attempt.
   */
  fromLast?: boolean;
}

const WINDOW_MS = 15 * 60_000;

/**
 * Failed password sign-ins for one account from one address: 10 in 15
 * minutes. What stops guessing from one place without touching the
 * account's owner elsewhere.
 */
export const SIGN_IN_PER_ACCOUNT_ADDRESS: RateLimit = {
  name: "sign-in-account-address",
  max: 10,
  windowMs: WINDOW_MS,
};

/**
 * Failed password sign-ins for one account from anywhere: 100 in 15
 * minutes, 9,600 a day. A ceiling for guessing spread over many addresses
 * (`docs/architecture.md`, "Password guessing", has the arithmetic); high
 * enough that guesses from elsewhere rarely keep the owner out.
 */
export const SIGN_IN_PER_ACCOUNT: RateLimit = {
  name: "sign-in-account",
  max: 100,
  windowMs: WINDOW_MS,
};

/**
 * Wrong passwords for one person sent on to a provider that checks them
 * (a directory), from anywhere: as many in a row as the provider's
 * settings say, then none for half an hour after the last. A directory
 * counts wrong passwords itself and locks the account past its own limit,
 * everywhere; most forget them once some time passes without one. Staying
 * below the one and waiting out the other, Novi's sign-in page locks
 * nobody out of the directory (one that remembers for longer than this can
 * still be filled, a few at a time). The person is the provider's own id
 * for them, so the ways of typing one name share the count.
 */
export const providerPasswordLimit = (max: number): RateLimit => ({
  name: "provider-password-person",
  max,
  windowMs: 30 * 60_000,
  fromLast: true,
});

/** Failed password sign-ins from one address, whatever the account and whoever checks it: 50 in 15 minutes. */
export const SIGN_IN_PER_ADDRESS: RateLimit = {
  name: "sign-in-address",
  max: 50,
  windowMs: WINDOW_MS,
};

/**
 * Wrong passwords a signed-in person gives again (to change it, or to make
 * a token), per account: 10 in 15 minutes. One limit for both, so a taken
 * session cannot guess at the password through either.
 */
export const PASSWORD_CHECK_PER_ACCOUNT: RateLimit = {
  name: "password-check-account",
  max: 10,
  windowMs: WINDOW_MS,
};

/**
 * Sign-ins through a provider begun from one address that did not end in
 * a sign-in: 200 in 15 minutes. Each makes a row and may ask the provider
 * for its settings; one that ends signed in is given back.
 */
export const PROVIDER_START_PER_ADDRESS: RateLimit = {
  name: "provider-start-address",
  max: 200,
  windowMs: WINDOW_MS,
};

/**
 * Returns from a provider that did not sign anyone in, per address: 50 in
 * 15 minutes. Counted only once the binding cookie matched an attempt
 * begun in this browser, where the costly work (the code's exchange)
 * starts: before that, a callback is answered without counting, so a page
 * elsewhere cannot fill it from its visitors' browsers.
 */
export const PROVIDER_CALLBACK_PER_ADDRESS: RateLimit = {
  name: "provider-callback-address",
  max: 50,
  windowMs: WINDOW_MS,
};

/** Attempts at setup per client address: 20 in 15 minutes. */
export const SETUP_PER_ADDRESS: RateLimit = {
  name: "setup-address",
  max: 20,
  windowMs: WINDOW_MS,
};

const keyOf = (limit: Pick<RateLimit, "name">, subject: string) =>
  `${limit.name}:${hashToken(subject)}`;

/** An IPv6 address's eight groups of four hex digits, or null when it is not one. */
function ipv6Groups(address: string): string[] | null {
  const plain = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (isIP(plain) !== 6) return null;
  let text = plain.toLowerCase();
  // An IPv4 address at the end is two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const missing = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  return groups.length === 8 ? groups.map((group) => group.padStart(4, "0")) : null;
}

/**
 * What an address is counted as: an IPv4 address as itself, an IPv6
 * address as its /64 network (one subscriber is usually given a whole
 * /64, so counting each address would give them 2^64 limits).
 */
export function addressKey(address: string | null): string {
  if (address === null || address === "") return "unknown";
  const groups = ipv6Groups(address);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : address;
}

/** An attempt that was counted; a success gives it back. */
export interface Attempt {
  /** Uncounts this attempt alone (never others in flight). Safe to call more than once. */
  giveBack(): Promise<void>;
}

// Every limit's window begins and ends on the database's clock (`DB_NOW`), so a server whose own
// clock runs fast cannot end a window early (and with it the limit on guessing), nor one running
// slow hold a person back longer than the window.

/** The refusal of an attempt over `limit`, saying when to try again: in `leftMs`. */
function limited(leftMs: number): NoviError {
  const minutes = Math.max(1, Math.ceil(leftMs / 60_000));
  return new NoviError(
    "rate-limited",
    `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
    { details: { retryAfterSeconds: Math.max(1, Math.ceil(leftMs / 1000)) } },
  );
}

/** Milliseconds until a counter's window ends, on the database's clock. */
const leftOf = (limit: RateLimit) =>
  sql<number>`(extract(epoch from (${rateLimits.windowStart} + ${interval(limit.windowMs)} - now())) * 1000)::float8`;

/**
 * Counts one attempt against `limit` for `subject`, before the work it
 * limits (hashing a password), or refuses it with `rate-limited` when the
 * window holds `limit.max` already. A refused attempt is not counted, so
 * refusals do not keep a limit full, and it writes nothing: a full window
 * is found by reading, so a caller refused again and again costs the
 * database a read each time and no more. Counting and reading the count
 * are one statement, so attempts made at once cannot each see room for
 * one more. Attempts that fail stay counted; one that succeeds is given
 * back, so successes alone never lock anyone out. Windows are reckoned on
 * the database's clock (`DB_NOW`).
 */
export async function takeAttempt(
  services: Pick<Services, "db">,
  limit: RateLimit,
  subject: string,
): Promise<Attempt> {
  const ended = sql`${rateLimits.windowStart} <= ${DB_NOW} - ${interval(limit.windowMs)}`;
  const key = keyOf(limit, subject);
  const [full] = await services.db
    .select({ leftMs: leftOf(limit) })
    .from(rateLimits)
    .where(
      and(eq(rateLimits.key, key), sql`${rateLimits.count} >= ${limit.max}`, sql`not (${ended})`),
    );
  if (full) throw limited(Number(full.leftMs));
  const [row] = await services.db
    .insert(rateLimits)
    .values({ key, windowStart: DB_NOW, count: 1 })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`case when ${ended} then 1 else ${rateLimits.count} + 1 end`,
        windowStart: limit.fromLast
          ? DB_NOW
          : sql`case when ${ended} then ${DB_NOW} else ${rateLimits.windowStart} end`,
      },
      // Read against the row as it is once locked, so attempts at once count one at a time.
      setWhere: or(lt(rateLimits.count, limit.max), ended),
    })
    .returning({ count: rateLimits.count, windowStart: rateLimits.windowStart });
  if (!row) {
    // Filled by attempts made at once with this one.
    const [now] = await services.db
      .select({ leftMs: leftOf(limit) })
      .from(rateLimits)
      .where(eq(rateLimits.key, key));
    throw limited(now === undefined ? limit.windowMs : Number(now.leftMs));
  }
  let given = false;
  return {
    async giveBack() {
      if (given) return;
      given = true;
      await services.db
        .update(rateLimits)
        .set({ count: sql`greatest(${rateLimits.count} - 1, 0)` })
        .where(
          limit.fromLast
            ? eq(rateLimits.key, key)
            : and(eq(rateLimits.key, key), eq(rateLimits.windowStart, row.windowStart)),
        );
    },
  };
}

/**
 * Counts an attempt against each of `limits` in turn, or, when one refuses
 * it, gives back what the others counted and refuses: a refused attempt is
 * counted nowhere. `onRefused` hears which limit it was.
 */
export async function takeAttempts(
  services: Pick<Services, "db">,
  limits: readonly [RateLimit, string][],
  onRefused: (limit: RateLimit) => Promise<void>,
): Promise<Attempt[]> {
  const taken: Attempt[] = [];
  for (const [limit, subject] of limits) {
    try {
      taken.push(await takeAttempt(services, limit, subject));
    } catch (error) {
      for (const attempt of taken) await attempt.giveBack();
      if (isNoviError(error) && error.code === "rate-limited") await onRefused(limit);
      throw error;
    }
  }
  return taken;
}

/** Forgets what was counted for `subject`: a success after failures that count in a row. */
export async function forgetAttempts(
  services: Pick<Services, "db">,
  limit: RateLimit,
  subject: string,
): Promise<void> {
  await services.db.delete(rateLimits).where(eq(rateLimits.key, keyOf(limit, subject)));
}

/**
 * Gives back one attempt counted for `subject` in the window now running,
 * for an attempt counted by an earlier request (a sign-in's start, given
 * back when its callback signs someone in).
 */
export async function giveBackAttempt(
  services: Pick<Services, "db">,
  limit: RateLimit,
  subject: string,
): Promise<void> {
  await services.db
    .update(rateLimits)
    .set({ count: sql`greatest(${rateLimits.count} - 1, 0)` })
    .where(
      and(
        eq(rateLimits.key, keyOf(limit, subject)),
        sql`${rateLimits.windowStart} > ${DB_NOW} - ${interval(limit.windowMs)}`,
      ),
    );
}

/**
 * Whether this is the first time in `windowMs` that `name` happened to
 * `subject`, counting it: for doing something once per window (an audit
 * event when a limit trips) however often it happens. On the database's
 * clock, as the limits are.
 */
export async function firstInWindow(
  services: Pick<Services, "db">,
  name: string,
  subject: string,
  windowMs: number,
): Promise<boolean> {
  const key = keyOf({ name }, subject);
  // Found by a read when it happened already, so what happens again and again writes nothing.
  const [already] = await services.db
    .select({ key: rateLimits.key })
    .from(rateLimits)
    .where(
      and(
        eq(rateLimits.key, key),
        sql`${rateLimits.windowStart} > ${DB_NOW} - ${interval(windowMs)}`,
      ),
    );
  if (already) return false;
  const rows = await services.db
    .insert(rateLimits)
    .values({ key, windowStart: DB_NOW, count: 1 })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: { count: 1, windowStart: DB_NOW },
      setWhere: sql`${rateLimits.windowStart} <= ${DB_NOW} - ${interval(windowMs)}`,
    })
    .returning({ count: rateLimits.count });
  return rows.length > 0;
}

/** Deletes counters whose windows have long ended. Run by the pruning job. */
export async function pruneRateLimits(services: Pick<Services, "db">): Promise<void> {
  await services.db
    .delete(rateLimits)
    .where(sql`${rateLimits.windowStart} < ${DB_NOW} - ${interval(24 * 60 * 60_000)}`);
}
