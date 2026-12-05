import { newId } from "@novi/core";
import { and, eq, lt, ne, or, sql } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { sessions, users } from "../db/schema.ts";
import { hashToken, newToken } from "../platform/tokens.ts";
import type { RequestInfo, Services } from "../services.ts";

/**
 * Sessions: a random token in a cookie, its hash in the database. A session
 * ends after an idle lifetime without requests and an absolute lifetime
 * after sign-in, and all of a person's sessions end when their password
 * changes, they are deactivated, or they sign out everywhere.
 */

/** `last_seen_at` is written at most this often, so reads do not each write. */
const TOUCH_INTERVAL_MS = 60_000;

export interface SessionInfo {
  id: string;
  userId: string;
  expiresAt: Date;
}

/** Starts a session and returns its token, which only the cookie holds. */
export async function createSession(
  services: Pick<Services, "clock" | "config">,
  executor: Executor,
  userId: string,
  method: string,
  request: RequestInfo | null,
): Promise<{ token: string; session: SessionInfo }> {
  const now = services.clock.now();
  const token = newToken();
  const expiresAt = new Date(now.getTime() + services.config.sessions.absoluteMs);
  const id = newId(now.getTime());
  await executor.insert(sessions).values({
    id,
    tokenHash: hashToken(token),
    userId,
    method,
    createdAt: now,
    lastSeenAt: now,
    expiresAt,
    ipAddress: request?.ipAddress ?? null,
    userAgent: request?.userAgent?.slice(0, 500) ?? null,
  });
  await executor.update(users).set({ lastSignInAt: now }).where(eq(users.id, userId));
  return { token, session: { id, userId, expiresAt } };
}

/**
 * The live session a token belongs to, or null. A session past either
 * lifetime, or of a deactivated person, is deleted and not returned.
 */
export async function resolveSession(
  services: Pick<Services, "clock" | "config" | "db">,
  token: string,
): Promise<SessionInfo | null> {
  if (token.length < 16 || token.length > 128) return null;
  const now = services.clock.now();
  const [row] = await services.db
    .select({
      id: sessions.id,
      userId: sessions.userId,
      lastSeenAt: sessions.lastSeenAt,
      expiresAt: sessions.expiresAt,
      active: users.active,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, hashToken(token)));
  if (!row) return null;
  const idleEnd = row.lastSeenAt.getTime() + services.config.sessions.idleMs;
  if (!row.active || now.getTime() >= row.expiresAt.getTime() || now.getTime() >= idleEnd) {
    await services.db.delete(sessions).where(eq(sessions.id, row.id));
    return null;
  }
  if (now.getTime() - row.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
    await services.db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.id));
  }
  return { id: row.id, userId: row.userId, expiresAt: row.expiresAt };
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

/** Deletes sessions past their absolute or idle lifetime. Run by the pruning job. */
export async function pruneSessions(
  services: Pick<Services, "clock" | "config" | "db">,
): Promise<number> {
  const now = services.clock.now();
  const idleCutoff = new Date(now.getTime() - services.config.sessions.idleMs);
  const deleted = await services.db
    .delete(sessions)
    .where(or(lt(sessions.expiresAt, now), lt(sessions.lastSeenAt, idleCutoff)))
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
