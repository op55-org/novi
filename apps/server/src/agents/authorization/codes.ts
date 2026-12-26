import { createHash } from "node:crypto";
import type { AgentScope } from "@novi/core";
import { and, eq, exists, gt, isNull, lt, sql } from "drizzle-orm";
import type { Executor } from "../../db/database.ts";
import { holdContent } from "../../db/held-content.ts";
import { DB_NOW, interval } from "../../db/now.ts";
import { accessTokens, agentCodes, drafts } from "../../db/schema.ts";
import { transaction } from "../../db/transactions.ts";
import {
  insertToken,
  mayActThroughToken,
  roomForToken,
  storedScopes,
  type TokenRow,
} from "../../identity/access-tokens.ts";
import { type AppSecrets, endReused, newAppSecrets } from "../../identity/app-tokens.ts";
import { constantTimeEqual, hashToken, newToken } from "../../platform/tokens.ts";
import type { RequestInfo, Services } from "../../services.ts";
import type { KnownApp } from "./apps.ts";

/**
 * Authorization codes: what a person's Allow gives an app, to trade once,
 * within a minute, for its token. A code is bound to everything the person
 * answered, and to the challenge only its app holds the verifier of
 * (RFC 7636). It is timed on the database's clock, and used by one
 * statement, so whichever servers two uses of it reach, one gets the token.
 */

/** How long a code may be traded for. */
export const CODE_MS = 60_000;

/** How long a code is kept after it was made, so a second use, or a second answer, is known. */
export const CODE_KEPT_MS = 24 * 60 * 60_000;

/** A verifier as RFC 7636 (4.1) writes it. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** The challenge a verifier answers, by S256. */
export function challengeOf(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** What a person answered, as a code holds it. */
export interface Allowed {
  /** The question answered: one is allowed once. */
  questionId: string;
  clientId: string;
  userId: string;
  name: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  scopes: AgentScope[];
  datasourceIds: string[] | null;
  collectionIds: string[] | null;
  days: number;
  refreshes: boolean;
}

/** Keeps what a person allowed and returns its code, or null when the question was answered already. */
export async function makeCode(tx: Executor, id: string, allowed: Allowed): Promise<string | null> {
  const code = newToken();
  const [made] = await tx
    .insert(agentCodes)
    .values({
      ...allowed,
      id,
      codeHash: hashToken(code),
      createdAt: DB_NOW,
      expiresAt: sql`${DB_NOW} + ${interval(CODE_MS)}`,
    })
    .onConflictDoNothing({ target: agentCodes.questionId })
    .returning({ id: agentCodes.id });
  return made ? code : null;
}

/** What an app sends to trade a code. */
export interface Trade {
  app: KnownApp;
  code: string;
  verifier: string;
  /** The address the code came to, where the app says it. */
  redirectUri: string | null;
  /** This installation's endpoint: the one a code traded here can be for. */
  resource: string;
}

/**
 * Trades a code for its app's token, or answers null: a code that is not
 * known, is another app's, has run out, was used, or is sent with another
 * address or verifier than the one it is bound to, a person who may no
 * longer act through a token, and a limit to a collection deleted since, all
 * alike.
 *
 * A second use of a code by whoever holds its verifier ends what the first
 * was given. Without the verifier it ends nothing (OAuth 2.1, 7.5.3): a
 * code can be seen on its way by someone who cannot use it, who must not
 * be able to end the connection either.
 */
export async function tradeCode(
  services: Pick<Services, "db" | "clock" | "signIn" | "config">,
  trade: Trade,
  request: RequestInfo,
): Promise<{ row: TokenRow; secrets: AppSecrets } | null> {
  const codeHash = hashToken(trade.code);
  const [found] = await services.db
    .select()
    .from(agentCodes)
    .where(eq(agentCodes.codeHash, codeHash));
  if (!found || found.clientId !== trade.app.id || found.resource !== trade.resource) return null;
  if (trade.redirectUri !== null && trade.redirectUri !== found.redirectUri) return null;
  if (!VERIFIER.test(trade.verifier)) return null;
  if (!constantTimeEqual(challengeOf(trade.verifier), found.challenge)) return null;

  return transaction(services.db, async (tx) => {
    const now = services.clock.now();
    // What the token is to be limited to is there, and stays until it is made (`holdLimit`).
    const limit = [...new Set(found.collectionIds ?? [])];
    const there = await holdContent(tx, { collections: limit });
    // Then the person, as every change of a person's tokens locks them; then the code.
    const room = await roomForToken(tx, found.userId, now);
    const mayAct = await mayActThroughToken(services, tx, found.userId);
    const [taken] = await tx
      .update(agentCodes)
      .set({ redeemedAt: DB_NOW })
      .where(
        and(
          eq(agentCodes.id, found.id),
          isNull(agentCodes.redeemedAt),
          gt(agentCodes.expiresAt, DB_NOW),
        ),
      )
      .returning();
    if (!taken) {
      const [used] = await tx
        .select({ tokenId: agentCodes.tokenId })
        .from(agentCodes)
        .where(eq(agentCodes.id, found.id));
      if (used?.tokenId) await endReused(services, tx, used.tokenId, "code", request);
      return null;
    }
    if (!room || !mayAct || there.size < limit.length) return null;
    const { secrets, columns } = newAppSecrets(taken.refreshes, now);
    const sentTo = new URL(taken.redirectUri).host;
    const row = await insertToken(
      services,
      tx,
      { subject: { type: "user", userId: taken.userId, invocation: null }, request },
      {
        ...columns,
        clientId: taken.clientId,
        name: taken.name,
        scopes: storedScopes(taken),
        datasourceIds: taken.datasourceIds,
        collectionIds: taken.collectionIds,
        resource: taken.resource,
        sentTo,
      },
      taken.days,
      { sentTo, name: taken.name },
    );
    await tx.update(agentCodes).set({ tokenId: row.id }).where(eq(agentCodes.id, taken.id));
    await keepDrafts(tx, row);
    return { row, secrets };
  });
}

/**
 * Hands a new connection the drafts its app made for the same person
 * through an earlier one and nobody has finished: an app that is allowed to
 * publish after it drafted publishes what it drafted.
 */
async function keepDrafts(tx: Executor, row: TokenRow): Promise<void> {
  await tx
    .update(drafts)
    .set({ tokenId: row.id })
    .where(
      and(
        eq(drafts.userId, row.userId),
        isNull(drafts.publishedAt),
        exists(
          tx
            .select({ one: sql`1` })
            .from(accessTokens)
            .where(
              and(eq(accessTokens.id, drafts.tokenId), eq(accessTokens.clientId, row.clientId)),
            ),
        ),
      ),
    );
}

/** Deletes codes made more than a day ago. Run by the pruning job. */
export async function pruneCodes(services: Pick<Services, "db">): Promise<void> {
  await services.db
    .delete(agentCodes)
    .where(lt(agentCodes.createdAt, sql`${DB_NOW} - ${interval(CODE_KEPT_MS)}`));
}
