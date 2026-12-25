import { type FormValue, newId } from "@novi/core";
import { and, desc, eq, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { DB_CLOCK, DB_NOW, interval } from "../db/now.ts";
import { identities, sessions, signInProviders, users } from "../db/schema.ts";
import { hashToken, newToken } from "../platform/tokens.ts";
import { audit } from "../services/audit.ts";
import type { RequestInfo, Services } from "../services.ts";

/**
 * Sessions: a random token in a cookie, its hash in the database. A session
 * ends after an idle lifetime without requests and an absolute lifetime
 * after sign-in, and all of a person's sessions end when their password
 * changes, they are deactivated, or they sign out everywhere.
 */

/** `last_seen_at` is written at most this often, so reads do not each write. */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * The most sessions one person holds at once; a sign-in past it ends their
 * oldest. Sessions idle out after a week by default, so someone signing in
 * four times a day on three devices, never signing out (private windows,
 * cleared cookies), holds at most 84. It bounds what signing in without
 * end can store.
 */
export const MAX_SESSIONS_PER_PERSON = 100;

export interface SessionInfo {
  id: string;
  userId: string;
  expiresAt: Date;
}

/**
 * A live session, with the provider it began through and the subject its
 * person has there: what a provider that reads each request is held to.
 * Null for a password or a one-time link.
 */
export interface LiveSession extends SessionInfo {
  through: { type: string; settings: FormValue; subject: string | null } | null;
}

/**
 * Starts a session and returns its token, which only the cookie holds. It
 * ends at the absolute lifetime, or at `lifetimeMs` when that is shorter
 * (a provider's own, after which the person signs in through it again),
 * and never after `endsBy` (when the provider ends its own session). Its
 * times, and the person's last sign-in, are on the database's clock
 * (`DB_NOW`). When it would pass `MAX_SESSIONS_PER_PERSON`, the person's
 * oldest session ends, and an audit event (`session.oldest-ended`) says
 * so. `executor` must be a transaction: the person's row is locked before
 * the oldest are counted (every sign-in locks it to check the person, and
 * writing their last sign-in here locks it too), so two sign-ins of one
 * person at once, on any servers, take turns and the ceiling holds.
 * `lifetimeMs` in the answer is how long it lasts yet, for the cookie: to
 * its end as written, on that same clock.
 */
export async function createSession(
  services: Pick<Services, "clock" | "config">,
  executor: Executor,
  userId: string,
  method: string,
  request: RequestInfo | null,
  lifetimeMs?: number,
  endsBy: Date | null = null,
): Promise<{ token: string; session: SessionInfo; lifetimeMs: number }> {
  const token = newToken();
  const lifetime = Math.min(services.config.sessions.absoluteMs, lifetimeMs ?? Infinity);
  const id = newId(services.clock.now().getTime());
  await executor.update(users).set({ lastSignInAt: DB_NOW }).where(eq(users.id, userId));
  const [started] = await executor
    .insert(sessions)
    .values({
      id,
      tokenHash: hashToken(token),
      userId,
      method,
      createdAt: DB_NOW,
      lastSeenAt: DB_NOW,
      // `least` passes over a null.
      expiresAt: sql`least(${DB_NOW} + ${interval(lifetime)}, ${endsBy?.toISOString() ?? null}::timestamptz)`,
      ipAddress: request?.ipAddress ?? null,
      userAgent: request?.userAgent?.slice(0, 500) ?? null,
    })
    .returning({
      expiresAt: sessions.expiresAt,
      lifetimeMs: sql`extract(epoch from (${sessions.expiresAt} - ${DB_CLOCK})) * 1000`.mapWith(
        Number,
      ),
    });
  if (!started) throw new Error("A session was not written.");
  const ended = await executor
    .delete(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        notInArray(
          sessions.id,
          executor
            .select({ id: sessions.id })
            .from(sessions)
            .where(eq(sessions.userId, userId))
            .orderBy(desc(sessions.createdAt), desc(sessions.id))
            .limit(MAX_SESSIONS_PER_PERSON),
        ),
      ),
    )
    .returning({ id: sessions.id });
  if (ended.length > 0) {
    // Said nowhere else: only the audit log tells of a session the ceiling ended.
    await audit(
      services,
      executor,
      { subject: { type: "user", userId }, request },
      {
        action: "session.oldest-ended",
        entityType: "user",
        entityId: userId,
        details: { ended: ended.length },
      },
    );
  }
  return {
    token,
    session: { id, userId, expiresAt: started.expiresAt },
    lifetimeMs: Math.max(0, started.lifetimeMs),
  };
}

/**
 * Whether a session began within the last `ms`, on the database's clock: a
 * sign-in recent enough to vouch for its person.
 */
export async function sessionBeganWithin(
  executor: Executor,
  sessionId: string,
  ms: number,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(eq(sessions.id, sessionId), sql`${sessions.createdAt} > ${DB_NOW} - ${interval(ms)}`),
    );
  return row !== undefined;
}

/**
 * The live session a token belongs to, or null. A session past either
 * lifetime on the database's clock, or of a deactivated person, is deleted
 * and not returned.
 */
export async function resolveSession(
  services: Pick<Services, "config" | "db">,
  token: string,
): Promise<LiveSession | null> {
  if (token.length < 16 || token.length > 128) return null;
  const [row] = await services.db
    .select({
      id: sessions.id,
      userId: sessions.userId,
      expiresAt: sessions.expiresAt,
      active: users.active,
      ended: sql<boolean>`(${sessions.expiresAt} <= ${DB_NOW} or ${sessions.lastSeenAt} <= ${DB_NOW} - ${interval(services.config.sessions.idleMs)})`,
      stale: sql<boolean>`${sessions.lastSeenAt} <= ${DB_NOW} - ${interval(TOUCH_INTERVAL_MS)}`,
      type: signInProviders.type,
      settings: signInProviders.settings,
      subject: identities.subject,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(signInProviders, sql`${signInProviders.id}::text = ${sessions.method}`)
    .leftJoin(
      identities,
      and(eq(identities.providerId, signInProviders.id), eq(identities.userId, sessions.userId)),
    )
    .where(eq(sessions.tokenHash, hashToken(token)));
  if (!row) return null;
  if (!row.active || row.ended) {
    await services.db.delete(sessions).where(eq(sessions.id, row.id));
    return null;
  }
  if (row.stale) {
    await services.db.update(sessions).set({ lastSeenAt: DB_NOW }).where(eq(sessions.id, row.id));
  }
  return {
    id: row.id,
    userId: row.userId,
    expiresAt: row.expiresAt,
    through:
      row.type === null
        ? null
        : { type: row.type, settings: row.settings ?? {}, subject: row.subject },
  };
}

/** Ends one session. */
export async function endSession(executor: Executor, sessionId: string): Promise<void> {
  await executor.delete(sessions).where(eq(sessions.id, sessionId));
}

/** Ends every session of a person, except `keep` when given. */
export async function endUserSessions(
  executor: Executor,
  userId: string,
  keep?: string,
): Promise<void> {
  await executor
    .delete(sessions)
    .where(
      keep === undefined
        ? eq(sessions.userId, userId)
        : and(eq(sessions.userId, userId), ne(sessions.id, keep)),
    );
}

/**
 * Ends the sessions begun through a provider (`method` is its id), or
 * only `userId`'s; returns the people signed out.
 */
export async function endProviderSessions(
  executor: Executor,
  providerId: string,
  userId?: string,
): Promise<string[]> {
  const ended = await executor
    .delete(sessions)
    .where(
      userId === undefined
        ? eq(sessions.method, providerId)
        : and(eq(sessions.method, providerId), eq(sessions.userId, userId)),
    )
    .returning({ userId: sessions.userId });
  return [...new Set(ended.map((row) => row.userId))];
}

/**
 * Records that an administrator ended these people's sessions, on the
 * database's clock, as their last sign-in is. Their tokens for agents act
 * again only once they sign in after it: what ended a session ends a
 * token's use too, until the person shows they can still sign in.
 */
export async function noteSessionsEnded(
  executor: Executor,
  userIds: readonly string[],
): Promise<void> {
  if (userIds.length === 0) return;
  await executor.update(users).set({ sessionsEndedAt: DB_NOW }).where(inIds(users.id, userIds));
}

/** How many people have a session begun through a provider. */
export async function countProviderSessions(
  executor: Executor,
  providerId: string,
): Promise<number> {
  const [row] = await executor
    .select({ count: sql<number>`count(distinct ${sessions.userId})::int` })
    .from(sessions)
    .where(eq(sessions.method, providerId));
  return row?.count ?? 0;
}

/** Whether a session was begun through a provider. */
export async function isProviderSession(
  executor: Executor,
  providerId: string,
  sessionId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.method, providerId)));
  return row !== undefined;
}

/**
 * Shortens the sessions begun through a provider to end at most
 * `lifetimeMs` after they began: a provider's lifetime lowered applies to
 * the sessions already open.
 */
export async function capProviderSessions(
  executor: Executor,
  providerId: string,
  lifetimeMs: number,
): Promise<void> {
  await executor
    .update(sessions)
    .set({
      expiresAt: sql`least(${sessions.expiresAt}, ${sessions.createdAt} + ${`${Math.round(lifetimeMs / 1000)} seconds`}::interval)`,
    })
    .where(eq(sessions.method, providerId));
}

/** Deletes sessions past their absolute or idle lifetime. Run by the pruning job. */
export async function pruneSessions(services: Pick<Services, "config" | "db">): Promise<number> {
  const deleted = await services.db
    .delete(sessions)
    .where(
      or(
        lt(sessions.expiresAt, DB_NOW),
        lt(sessions.lastSeenAt, sql`${DB_NOW} - ${interval(services.config.sessions.idleMs)}`),
      ),
    )
    .returning({ id: sessions.id });
  return deleted.length;
}

/** The name of the session cookie; `__Host-` pins it to this host over HTTPS. */
export function sessionCookieName(secure: boolean): string {
  return secure ? "__Host-novi_session" : "novi_session";
}

/** Counts a person's live sessions (for tests and the People screen). */
export async function countSessions(executor: Executor, userId: string): Promise<number> {
  const [row] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(sessions)
    .where(eq(sessions.userId, userId));
  return row?.count ?? 0;
}
