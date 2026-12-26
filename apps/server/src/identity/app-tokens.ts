import { APP_TOKEN_PREFIX, REFRESH_TOKEN_PREFIX } from "@novi/core";
import { and, eq, getTableColumns, gt, isNull } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { DB_NOW } from "../db/now.ts";
import { accessTokens, agentClients, agentCodes } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { hashToken } from "../platform/tokens.ts";
import { type AuditActor, audit } from "../services/audit.ts";
import type { RequestInfo, Services } from "../services.ts";
import {
  type HeldToken,
  invocationOf,
  isLive,
  newPrefixedToken,
  prefixedToken,
  randomPart,
  randomPartOf,
  type TokenRow,
} from "./access-tokens.ts";

/**
 * What an app holds once its person allowed it: a token like any other
 * (`access-tokens.ts`), whose text the app trades for a new one as it goes.
 *
 * The connection is one row for as long as it lasts. Its access token lives
 * an hour, and its refresh token is replaced each time it is used, in the
 * row, by one statement that names the one it replaces: of two uses at
 * once, on any servers, one writes and the other finds the row changed. A
 * refresh token has two parts, one that stays and one that changes, so one
 * that was used already is known as such from the row alone, whenever it
 * comes back: someone has a copy, nobody can tell who, and the connection
 * ends (RFC 9700, 4.14.2).
 */

/** How long an app's access token lives when the app can refresh it. */
export const APP_TOKEN_MS = 60 * 60_000;

/** What an app is sent, once: only hashes are kept. */
export interface AppSecrets {
  access: string;
  /** Null for an app that did not ask to refresh: its access token then lives as long as the connection. */
  refresh: string | null;
}

/** The columns that hold an app's secrets, as hashes. */
type SecretColumns = Pick<
  TokenRow,
  "tokenHash" | "secretExpiresAt" | "refreshFamilyHash" | "refreshHash"
>;

/** New secrets for a connection made now, and what its row keeps of them. */
export function newAppSecrets(
  refreshes: boolean,
  now: Date,
): { secrets: AppSecrets; columns: SecretColumns } {
  const access = newPrefixedToken(APP_TOKEN_PREFIX);
  if (!refreshes) {
    return {
      secrets: { access, refresh: null },
      columns: {
        tokenHash: hashToken(access),
        secretExpiresAt: null,
        refreshFamilyHash: null,
        refreshHash: null,
      },
    };
  }
  const family = randomPart();
  const current = randomPart();
  return {
    secrets: { access, refresh: prefixedToken(REFRESH_TOKEN_PREFIX, family + current) },
    columns: {
      tokenHash: hashToken(access),
      secretExpiresAt: new Date(now.getTime() + APP_TOKEN_MS),
      refreshFamilyHash: hashToken(family),
      refreshHash: hashToken(current),
    },
  };
}

/** Seconds until an app's access token ends: its own end, or its connection's when that is sooner. */
export function secondsLeft(row: Pick<TokenRow, "expiresAt" | "secretExpiresAt">, now: Date) {
  const end = Math.min(
    row.expiresAt.getTime(),
    row.secretExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY,
  );
  return Math.max(0, Math.floor((end - now.getTime()) / 1000));
}

/** A refresh token's text in its two parts, or null for text that has not its form. */
function partsOf(text: string): { family: string; current: string } | null {
  const body = randomPartOf(text, REFRESH_TOKEN_PREFIX, 86);
  return body === null ? null : { family: body.slice(0, 43), current: body.slice(43) };
}

const heldColumns = { ...getTableColumns(accessTokens), clientKind: agentClients.kind };

/**
 * The connection a refresh token belongs to, ended or not, and whether this
 * token of it was used already; null for text that is no refresh token.
 */
export async function findRefreshToken(
  executor: Executor,
  text: string,
): Promise<{ row: HeldToken; spent: boolean } | null> {
  const parts = partsOf(text);
  if (parts === null) return null;
  const [row] = await executor
    .select(heldColumns)
    .from(accessTokens)
    .innerJoin(agentClients, eq(agentClients.id, accessTokens.clientId))
    .where(eq(accessTokens.refreshFamilyHash, hashToken(parts.family)));
  return row ? { row, spent: row.refreshHash !== hashToken(parts.current) } : null;
}

/**
 * Trades a refresh token for new secrets: the access token before it ends
 * with it. Null when it was used meanwhile, or the connection ended: the
 * caller then ends the connection if the token was used (`endReused`).
 */
export async function rotateAppToken(
  services: Pick<Services, "db" | "clock">,
  row: Pick<TokenRow, "id">,
  text: string,
): Promise<{ row: TokenRow; secrets: AppSecrets } | null> {
  const parts = partsOf(text);
  if (parts === null) return null;
  const now = services.clock.now();
  const access = newPrefixedToken(APP_TOKEN_PREFIX);
  const current = randomPart();
  const [rotated] = await services.db
    .update(accessTokens)
    .set({
      tokenHash: hashToken(access),
      secretExpiresAt: new Date(now.getTime() + APP_TOKEN_MS),
      refreshHash: hashToken(current),
    })
    .where(
      and(
        eq(accessTokens.id, row.id),
        eq(accessTokens.refreshHash, hashToken(parts.current)),
        isNull(accessTokens.revokedAt),
        gt(accessTokens.expiresAt, now),
      ),
    )
    .returning();
  if (!rotated) return null;
  return {
    row: rotated,
    secrets: { access, refresh: prefixedToken(REFRESH_TOKEN_PREFIX, parts.family + current) },
  };
}

/**
 * The connection a person has with an app now, or null. There is one at
 * most: allowing the app again ends it (`endReplaced`), and only what was
 * allowed last can be traded for another.
 */
export async function connectionOf(
  executor: Executor,
  userId: string,
  clientId: string,
  now: Date,
): Promise<TokenRow | null> {
  const [row] = await executor
    .select()
    .from(accessTokens)
    .where(
      and(
        eq(accessTokens.userId, userId),
        eq(accessTokens.clientId, clientId),
        isNull(accessTokens.revokedAt),
        gt(accessTokens.expiresAt, now),
      ),
    );
  return row ?? null;
}

/**
 * Ends what an app has of a person, as they allow it anew: the connection,
 * its access and refresh tokens with it, and any code not yet traded, which
 * would make a second. Run in the transaction that keeps what they allowed,
 * once it has taken the person's row (`lockPerson`): from its end every
 * server refuses all of them, and until then none.
 */
export async function endReplaced(
  services: Pick<Services, "clock">,
  tx: Executor,
  actor: AuditActor & { subject: { type: "user" } },
  clientId: string,
): Promise<void> {
  const { userId } = actor.subject;
  await tx
    .update(agentCodes)
    .set({ redeemedAt: DB_NOW })
    .where(
      and(
        eq(agentCodes.userId, userId),
        eq(agentCodes.clientId, clientId),
        isNull(agentCodes.redeemedAt),
      ),
    );
  const held = await connectionOf(tx, userId, clientId, services.clock.now());
  if (held) await end(services, tx, held.id, actor, { ended: "replaced" }, userId);
}

/** Why Novi ended an app's connection by itself, as its audit event says. */
export type ReuseOf = "code" | "refresh-token";

/**
 * Ends a connection, because a code or a refresh token of it was used a
 * second time: at once, on every server. Ending one that has ended changes
 * nothing.
 */
export async function endReused(
  services: Pick<Services, "clock">,
  tx: Executor,
  tokenId: string,
  reused: ReuseOf,
  request: RequestInfo,
): Promise<void> {
  await end(services, tx, tokenId, { subject: { type: "system" }, request }, { reused });
}

/**
 * Ends the connection a token belongs to, as the app that holds it asks
 * (RFC 7009): its access token, or any refresh token it was given. Answers
 * whether the token was this client's; text that is no live token of
 * anyone's answers `none`, which the app is told is done.
 */
export async function endAppToken(
  services: Pick<Services, "db" | "clock">,
  text: string,
  clientId: string,
  request: RequestInfo,
): Promise<"ended" | "none" | "another's"> {
  const row =
    (await findRefreshToken(services.db, text))?.row ?? (await findAccess(services, text));
  if (!row) return "none";
  if (row.clientId !== clientId) return "another's";
  if (!isLive(row, services.clock.now())) return "none";
  await transaction(services.db, (tx) =>
    end(
      services,
      tx,
      row.id,
      { subject: { type: "user", userId: row.userId, invocation: invocationOf(row) }, request },
      {},
    ),
  );
  return "ended";
}

async function findAccess(
  services: Pick<Services, "db">,
  text: string,
): Promise<HeldToken | undefined> {
  if (randomPartOf(text, APP_TOKEN_PREFIX) === null) return undefined;
  const [row] = await services.db
    .select(heldColumns)
    .from(accessTokens)
    .innerJoin(agentClients, eq(agentClients.id, accessTokens.clientId))
    .where(eq(accessTokens.tokenHash, hashToken(text)));
  return row;
}

/** Revokes a token not yet revoked, with its audit event. */
async function end(
  services: Pick<Services, "clock">,
  tx: Executor,
  id: string,
  actor: AuditActor,
  details: Record<string, string>,
  /** The person who ended it; null for Novi itself, and for the app. */
  by: string | null = null,
): Promise<void> {
  const [ended] = await tx
    .update(accessTokens)
    .set({ revokedAt: services.clock.now(), revokedBy: by })
    .where(and(eq(accessTokens.id, id), isNull(accessTokens.revokedAt)))
    .returning({
      userId: accessTokens.userId,
      name: accessTokens.name,
      sentTo: accessTokens.sentTo,
    });
  if (!ended) return;
  await audit(services, tx, actor, {
    action: "token.revoke",
    entityType: "access-token",
    entityId: id,
    details: { owner: ended.userId, name: ended.name, sentTo: ended.sentTo ?? "", ...details },
  });
}
