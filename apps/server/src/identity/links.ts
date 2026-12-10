import { NoviError, newId } from "@novi/core";
import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { DB_NOW, interval } from "../db/now.ts";
import { type UserTokenKind, users, userTokens } from "../db/schema.ts";
import { hashToken, newToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";

/**
 * One-time links: the setup link, invitations, and password resets. The
 * token travels in the link's fragment (`#token=`), so it reaches neither
 * server logs nor `Referer` headers; only its hash is stored, and using it
 * deletes it in the same transaction as what it allows.
 */

const HOUR_MS = 60 * 60_000;

/** How long each kind of link works. */
export const LINK_LIFETIMES: Record<UserTokenKind, number> = {
  setup: 7 * 24 * HOUR_MS,
  invitation: 7 * 24 * HOUR_MS,
  "password-reset": 24 * HOUR_MS,
  recovery: HOUR_MS,
};

/** The page of the web app each kind of link opens. */
const LINK_PATHS: Record<UserTokenKind, string> = {
  setup: "/setup",
  invitation: "/auth/invitation",
  "password-reset": "/auth/reset-password",
  recovery: "/auth/reset-password",
};

export function linkUrl(origin: string, kind: UserTokenKind, token: string): string {
  return `${origin}${LINK_PATHS[kind]}#token=${token}`;
}

/**
 * Makes a link. An invitation or reset replaces the person's earlier links
 * of the same kind, so only the newest works.
 */
export async function issueLink(
  services: Pick<Services, "clock" | "config">,
  executor: Executor,
  input: {
    kind: UserTokenKind;
    userId: string | null;
    createdBy: string | null;
    lifetimeMs?: number;
  },
): Promise<{ token: string; url: string; expiresAt: Date }> {
  if (input.userId !== null) {
    await executor
      .delete(userTokens)
      .where(and(eq(userTokens.userId, input.userId), eq(userTokens.kind, input.kind)));
  }
  const token = newToken();
  const lifetime = input.lifetimeMs ?? LINK_LIFETIMES[input.kind];
  // On the database's clock, as its use is judged.
  const [issued] = await executor
    .insert(userTokens)
    .values({
      id: newId(services.clock.now().getTime()),
      kind: input.kind,
      tokenHash: hashToken(token),
      userId: input.userId,
      createdBy: input.createdBy,
      createdAt: DB_NOW,
      expiresAt: sql`${DB_NOW} + ${interval(lifetime)}`,
    })
    .returning({ expiresAt: userTokens.expiresAt });
  if (!issued) throw new Error("A link was not written.");
  const url = linkUrl(services.config.site.origin, input.kind, token);
  return { token, url, expiresAt: issued.expiresAt };
}

const EXPIRED = "This link has expired or was already used. Ask an administrator for a new one.";

/**
 * A live invitation, reset, or recovery link and whose it is, without
 * using it.
 */
export async function findPersonLink(
  services: Pick<Services, "clock" | "db">,
  token: string,
): Promise<{
  kind: "invitation" | "password-reset" | "recovery";
  userId: string;
  email: string;
  name: string;
  active: boolean;
  expiresAt: Date;
}> {
  const [row] = await services.db
    .select({
      kind: userTokens.kind,
      userId: users.id,
      email: users.email,
      name: users.name,
      active: users.active,
      expiresAt: userTokens.expiresAt,
    })
    .from(userTokens)
    .innerJoin(users, eq(users.id, userTokens.userId))
    .where(and(eq(userTokens.tokenHash, hashToken(token)), gt(userTokens.expiresAt, DB_NOW)));
  if (!row || row.kind === "setup") throw new NoviError("not-found", EXPIRED);
  return { ...row, kind: row.kind };
}

/**
 * Uses a link: deletes it if it is live and of one of `kinds`, and returns
 * whose it was. Run inside the transaction that does what the link allows,
 * so two requests with one link cannot both succeed.
 */
export async function consumeLink(
  executor: Executor,
  token: string,
  kinds: readonly UserTokenKind[],
): Promise<{ kind: UserTokenKind; userId: string | null }> {
  const [row] = await executor
    .delete(userTokens)
    .where(
      and(
        eq(userTokens.tokenHash, hashToken(token)),
        inArray(userTokens.kind, [...kinds]),
        gt(userTokens.expiresAt, DB_NOW),
      ),
    )
    .returning({ kind: userTokens.kind, userId: userTokens.userId });
  if (!row) {
    throw new NoviError(
      "not-found",
      kinds.includes("setup")
        ? "This setup link is not valid. Use the newest link the server printed."
        : EXPIRED,
    );
  }
  return row;
}

/**
 * Whether `token` is a live link of one of `kinds`, without using it: for
 * checking a link before slow work (hashing a password) is done for it.
 */
export async function isLiveLink(
  services: Pick<Services, "clock" | "db">,
  token: string,
  kinds: readonly UserTokenKind[],
): Promise<boolean> {
  const [row] = await services.db
    .select({ id: userTokens.id })
    .from(userTokens)
    .where(
      and(
        eq(userTokens.tokenHash, hashToken(token)),
        inArray(userTokens.kind, [...kinds]),
        gt(userTokens.expiresAt, DB_NOW),
      ),
    );
  return row !== undefined;
}

/**
 * Deletes every invitation, reset, and recovery link a person has: run in
 * the transaction that sets their password, so no other link can set it
 * again afterwards.
 */
export async function revokePersonLinks(executor: Executor, userId: string): Promise<void> {
  await executor
    .delete(userTokens)
    .where(
      and(
        eq(userTokens.userId, userId),
        inArray(userTokens.kind, ["invitation", "password-reset", "recovery"]),
      ),
    );
}

/** Deletes links that have expired. Run by the pruning job. */
export async function pruneLinks(services: Pick<Services, "clock" | "db">): Promise<void> {
  await services.db.delete(userTokens).where(lt(userTokens.expiresAt, DB_NOW));
}
