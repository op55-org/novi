import { randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import {
  AGENT_SCOPES,
  type AgentScope,
  completeScopes,
  isNoviError,
  MAX_TOKENS_PER_PERSON,
  NoviError,
  newId,
  PERSONAL_TOKEN_LENGTH,
  PERSONAL_TOKEN_PREFIX,
  personalTokenPattern,
} from "@novi/core";
import { and, eq, exists, gt, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { accessFor, contentAllows } from "../access/checker.ts";
import { inIds } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { holdContent } from "../db/held-content.ts";
import { accessTokens, collections, identities, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { hashToken } from "../platform/tokens.ts";
import { type AuditActor, audit, auditAll } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import type { Invocation } from "./invocation.ts";
import { confirmPerson } from "./presence.ts";
import { type Attempt, type RateLimit, takeAttempt } from "./rate-limit.ts";
import { holdPerson, loadUserSubject, type UserSubject } from "./subject.ts";
import { wayInIds } from "./ways-in.ts";

/**
 * Personal access tokens: what an agent comes with. A person makes one for
 * themselves, with the scopes they allow and, if they choose, the data
 * sources and collections it is limited to; it is shown once and only its
 * hash is kept. Every token belongs to a client: personal tokens to the one
 * built-in `personal` client, so tokens issued to registered clients by an
 * authorization flow fit the same rows.
 *
 * Tokens are verified apart from sessions: the app's routes read only the
 * session cookie, and the agents' endpoint only a bearer token.
 */

/** The client every personal access token belongs to (made by migration `0018`). */
export const PERSONAL_CLIENT_ID = "00000000-0000-7000-8000-000000000020";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** `value` in base62, left-padded with zeros to `width` characters. */
function base62(value: bigint, width: number): string {
  let text = "";
  let rest = value;
  while (rest > 0n) {
    text = BASE62[Number(rest % 62n)] + text;
    rest /= 62n;
  }
  return text.padStart(width, "0");
}

/** The checksum a token's text ends with: the CRC-32 of its random part, in six base62 characters. */
function checksum(body: string): string {
  return base62(BigInt(crc32(body)), 6);
}

/** A new token's text: the prefix, 256 random bits in base62, and its checksum. */
export function newPrefixedToken(prefix: string): string {
  const body = base62(BigInt(`0x${randomBytes(32).toString("hex")}`), 43);
  return `${prefix}${body}${checksum(body)}`;
}

/** A personal token, identifiable separately from other kinds of secrets. */
export function newPersonalToken(): string {
  return newPrefixedToken(PERSONAL_TOKEN_PREFIX);
}

/** Whether text has a personal token's form, its checksum included. Says nothing of whether it is one. */
export function looksLikePersonalToken(text: string): boolean {
  if (text.length !== PERSONAL_TOKEN_LENGTH || !personalTokenPattern.test(text)) return false;
  const body = text.slice(PERSONAL_TOKEN_PREFIX.length, -6);
  return checksum(body) === text.slice(-6);
}

type TokenRow = typeof accessTokens.$inferSelect;

/** The scopes a stored token holds, in their order; unknown ones are dropped, never guessed at. */
export function storedScopes(row: Pick<TokenRow, "scopes">): AgentScope[] {
  return AGENT_SCOPES.filter((scope) => row.scopes.includes(scope));
}

/** What a person may choose for a token, from the administrator's settings. */
export interface TokenPolicy {
  enabled: boolean;
  tokenDefaultDays: number;
  tokenMaxDays: number;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Makes a personal access token for the acting person and returns its text,
 * which is not kept. Refused while agents are off, past the longest
 * lifetime, for scopes whose needs are not chosen, past the most tokens
 * one person may hold, and unless the person shows it is them
 * (`confirmPerson`): a token outlasts the session it is made in, so a
 * session someone took must not be able to make one. What it may reach is
 * decided at each call, as the person is then: a limit only ever narrows.
 * The collections it is limited to must be there, though (`holdLimit`).
 */
export async function createAccessToken(
  services: Pick<Services, "db" | "clock" | "passwords">,
  actor: Actor & { subject: UserSubject },
  policy: TokenPolicy,
  input: {
    name: string;
    scopes: readonly AgentScope[];
    dataSourceIds?: readonly string[] | null | undefined;
    collectionIds?: readonly string[] | null | undefined;
    expiresInDays?: number | undefined;
    password?: string | undefined;
  },
): Promise<{ row: TokenRow; secret: string }> {
  if (actor.subject.invocation !== null) {
    throw new NoviError("forbidden", "An agent cannot make tokens.");
  }
  if (!policy.enabled) {
    throw new NoviError(
      "forbidden",
      "Agents are turned off on this installation. Ask an administrator to turn them on.",
    );
  }
  const days = input.expiresInDays ?? policy.tokenDefaultDays;
  if (days > policy.tokenMaxDays) {
    throw new NoviError(
      "invalid-request",
      `A token can live at most ${policy.tokenMaxDays} days here. Choose a shorter time.`,
      { details: { issues: [{ path: "body.expiresInDays", message: "Too long." }] } },
    );
  }
  const scopes = completeScopes(input.scopes);
  if (!scopes.ok) {
    throw new NoviError(
      "invalid-request",
      `The scope “${scopes.scope}” needs “${scopes.needs}” too.`,
      { details: { issues: [{ path: "body.scopes", message: "A scope needs another." }] } },
    );
  }
  await confirmPerson(services, actor.subject, input.password, "make a token");
  const made = await takeTokenMade(services, actor.subject.userId);
  const now = services.clock.now();
  const secret = newPersonalToken();
  const row = await transaction(services.db, async (tx) => {
    await holdLimit(tx, actor.subject, input.collectionIds ?? null);
    // One person's tokens are counted under a lock on their row, so tokens made at once cannot pass the limit.
    await holdPerson(tx, actor.subject.userId);
    const [held] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(accessTokens)
      .where(
        and(
          eq(accessTokens.userId, actor.subject.userId),
          isNull(accessTokens.revokedAt),
          gt(accessTokens.expiresAt, now),
        ),
      );
    if ((held?.count ?? 0) >= MAX_TOKENS_PER_PERSON) {
      throw new NoviError(
        "conflict",
        `You have ${MAX_TOKENS_PER_PERSON} tokens already. Revoke one you no longer use first.`,
      );
    }
    const [inserted] = await tx
      .insert(accessTokens)
      .values({
        id: newId(now.getTime()),
        clientId: PERSONAL_CLIENT_ID,
        userId: actor.subject.userId,
        name: input.name,
        tokenHash: hashToken(secret),
        scopes: scopes.scopes,
        datasourceIds: input.dataSourceIds ? [...new Set(input.dataSourceIds)] : null,
        collectionIds: input.collectionIds ? [...new Set(input.collectionIds)] : null,
        createdAt: now,
        expiresAt: new Date(now.getTime() + days * DAY_MS),
      })
      .returning();
    if (!inserted) throw new Error("Making a token returned nothing.");
    await audit(services, tx, actor, {
      action: "token.create",
      entityType: "access-token",
      entityId: inserted.id,
      details: {
        scopes: scopes.scopes,
        limitedToDataSources: inserted.datasourceIds !== null,
        limitedToCollections: inserted.collectionIds !== null,
        days,
      },
    });
    return inserted;
  }).catch(async (error: unknown) => {
    // Only a token made counts against the day's.
    await made.giveBack();
    throw error;
  });
  return { row, secret };
}

/**
 * Keeps the collections a token is about to be limited to from being
 * deleted for good until `tx` ends, and refuses when one is not there, or
 * is one its person may not see, which is answered alike. A deletion locks
 * the collections it takes before it reads which tokens name them
 * (`content/deletion.ts`). So either it waits and finds this token, which
 * the preview confirmed did not hold, or this waits and finds the
 * collection gone. Whatever writes a limit takes this first, before the
 * person's own row, in the order a deletion takes them.
 */
export async function holdLimit(
  tx: Executor,
  subject: UserSubject,
  collectionIds: readonly string[] | null,
): Promise<void> {
  if (collectionIds === null) return;
  const there = await holdContent(tx, { collections: collectionIds });
  const levels = await accessFor({ db: tx }, subject).collectionLevels([...there]);
  if (collectionIds.every((id) => contentAllows(levels.get(id) ?? "none", "view"))) return;
  throw new NoviError(
    "invalid-request",
    "A collection chosen for this token was deleted, or you do not have access to it. Choose again.",
    { details: { issues: [{ path: "body.collectionIds", message: "Not there." }] } },
  );
}

/**
 * Tokens a person may make in a day. Revoking one makes room under
 * `MAX_TOKENS_PER_PERSON`, and a revoked token is kept 30 days with its
 * audit events for good, so this is what bounds the rows a person can make
 * by making and revoking tokens in a loop.
 */
export const TOKENS_MADE_PER_PERSON: RateLimit = {
  name: "agent-tokens-made",
  max: 100,
  windowMs: DAY_MS,
};

/** Counts a token about to be made against its person's day, or refuses it. */
async function takeTokenMade(services: Pick<Services, "db">, userId: string): Promise<Attempt> {
  try {
    return await takeAttempt(services, TOKENS_MADE_PER_PERSON, userId);
  } catch (error) {
    if (!isNoviError(error) || error.code !== "rate-limited") throw error;
    const retry = error.details?.retryAfterSeconds;
    const hours = typeof retry === "number" ? Math.max(1, Math.ceil(retry / 3600)) : 24;
    throw new NoviError(
      "rate-limited",
      `You have made ${TOKENS_MADE_PER_PERSON.max} tokens today, the most in a day. Try again in ${hours === 1 ? "an hour" : `${hours} hours`}.`,
      { details: { retryAfterSeconds: typeof retry === "number" ? retry : DAY_MS / 1000 } },
    );
  }
}

/** A person's tokens, newest first. */
export function tokensOf(executor: Executor, userId: string): Promise<TokenRow[]> {
  return executor
    .select()
    .from(accessTokens)
    .where(eq(accessTokens.userId, userId))
    .orderBy(sql`${accessTokens.createdAt} desc`, sql`${accessTokens.id} desc`);
}

/**
 * Revokes a token: its next request is refused. `ownerId` limits it to that
 * person's tokens (the account page); an administrator passes null. A token
 * that is not there, or is someone else's, answers as one that does not
 * exist. Revoking one already revoked changes nothing.
 */
export async function revokeAccessToken(
  services: Pick<Services, "db" | "clock">,
  actor: Actor & { subject: UserSubject },
  id: string,
  ownerId: string | null,
): Promise<TokenRow> {
  const now = services.clock.now();
  return transaction(services.db, async (tx) => {
    const [row] = await tx
      .select()
      .from(accessTokens)
      .where(
        ownerId === null
          ? eq(accessTokens.id, id)
          : and(eq(accessTokens.id, id), eq(accessTokens.userId, ownerId)),
      )
      .for("update");
    if (!row) throw new NoviError("not-found", "There is no such token.");
    if (row.revokedAt !== null) return row;
    const [revoked] = await tx
      .update(accessTokens)
      .set({ revokedAt: now, revokedBy: actor.subject.userId })
      .where(eq(accessTokens.id, id))
      .returning();
    await audit(services, tx, actor, {
      action: "token.revoke",
      entityType: "access-token",
      entityId: id,
      details: { owner: row.userId },
    });
    return revoked ?? row;
  });
}

/** A token found by its text: its row, and the person it acts for as they are now. */
export interface VerifiedToken {
  row: TokenRow;
  subject: UserSubject;
}

/**
 * The live token a bearer token's text is, with its person, or null: text
 * that is not a token's form, a token that does not exist, was revoked, or
 * has expired, and a person who may not act through one (see
 * `mayActThroughToken`) all answer null alike.
 */
export async function verifyAccessToken(
  services: Pick<Services, "db" | "clock" | "signIn" | "config">,
  text: string,
): Promise<VerifiedToken | null> {
  const row = await findLiveToken(services, text);
  return row ? actingThrough(services, row) : null;
}

/**
 * That a token has no limit to collections, or one of them is there, not
 * counting those of `without`. A limit to collections narrows what content
 * a token reaches, and nothing else of it: one limited only to what is
 * gone would still read data. So it is no token at all. A limit may name
 * an id no collection has, so what stands is asked of the collections, not
 * read off the ids. Signing in asks it of the collections as they are, and
 * a deletion of what will be without those it takes: the same question, so
 * a deletion counts every token it ends.
 */
const limitStands = (without: readonly string[] = []) =>
  or(
    isNull(accessTokens.collectionIds),
    sql`exists (select 1 from ${collections}
      where ${collections.id} = any(${accessTokens.collectionIds})
        and not (${collections.id} = any(${sql.param([...without])}::uuid[])))`,
  );

/**
 * The first half of `verifyAccessToken`, one read: the token a bearer
 * token's text is, when it exists, has been neither revoked nor let
 * expire, and is not limited to collections that are all gone, or null.
 * Whether its person may act through it now is not decided:
 * `actingThrough` decides that. Lets a caller count the request against
 * the token's limits before the rest of the work.
 */
export async function findLiveToken(
  services: Pick<Services, "db" | "clock">,
  text: string,
): Promise<TokenRow | null> {
  if (!looksLikePersonalToken(text)) return null;
  const now = services.clock.now();
  const [row] = await services.db
    .select()
    .from(accessTokens)
    .where(and(eq(accessTokens.tokenHash, hashToken(text)), limitStands()));
  if (!row || row.revokedAt !== null || row.expiresAt.getTime() <= now.getTime()) return null;
  return row;
}

/**
 * The second half of `verifyAccessToken`: a live token with the person it
 * acts for as they are now, or null when they may not act through it
 * (`mayActThroughToken`).
 */
export async function actingThrough(
  services: Pick<Services, "db" | "signIn" | "config">,
  row: TokenRow,
): Promise<VerifiedToken | null> {
  if (!(await mayActThroughToken(services, row.userId))) return null;
  const person = await loadUserSubject(services.db, row.userId, null);
  if (!person) return null;
  return { row, subject: { ...person, invocation: invocationOf(row) } };
}

/**
 * Whether a person's tokens may act for them now. A token is the person's
 * standing permission, so it acts only while they could sign in at all:
 * active, with a password or an identity at a provider people can sign in
 * through (`ways-in.ts`). Whether single sign-on is required is not asked:
 * requiring it does not by itself stop tokens. And once an administrator
 * ended their sessions, it acts again only after they signed in since.
 */
async function mayActThroughToken(
  services: Pick<Services, "db" | "signIn" | "config">,
  userId: string,
): Promise<boolean> {
  const ways = await wayInIds(services, services.db);
  const [found] = await services.db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, userId),
        eq(users.active, true),
        or(
          isNotNull(users.passwordHash),
          exists(
            services.db
              .select({ one: sql`1` })
              .from(identities)
              .where(and(eq(identities.userId, users.id), inIds(identities.providerId, ways))),
          ),
        ),
        or(isNull(users.sessionsEndedAt), gt(users.lastSignInAt, users.sessionsEndedAt)),
      ),
    );
  return found !== undefined;
}

/**
 * Revokes every token of a person not yet revoked, as by `by` (the person,
 * an administrator, or null for Novi itself), and returns how many of them
 * still let an agent in until then (one expired is revoked too, and not
 * counted). For
 * deactivation (a token dies with its person's ability to sign in, and
 * stays dead if they are reactivated), and for the person's own answer to
 * a session someone took: signing out everywhere, changing their password,
 * setting a new one from a link.
 */
export async function revokePersonTokens(
  executor: Executor,
  userId: string,
  by: string | null,
  at: Date,
): Promise<number> {
  const revoked = await executor
    .update(accessTokens)
    .set({ revokedAt: at, revokedBy: by })
    .where(and(eq(accessTokens.userId, userId), isNull(accessTokens.revokedAt)))
    .returning({ expiresAt: accessTokens.expiresAt });
  return revoked.filter((token) => token.expiresAt > at).length;
}

/** The tokens limited to collections that go. */
export interface LimitedTokens {
  /** Live, and limited to nothing else that is there: these end. */
  ended: string[];
  /** Limited to nothing else that is there, and revoked or expired already. */
  closed: string[];
  /** With another collection that is there left. */
  narrowed: string[];
}

/**
 * The tokens limited to collections among `ids`, by what becomes of each
 * without them; with `lock`, no other change to one of them is under way
 * until the transaction ends.
 */
export async function tokensLimitedTo(
  executor: Executor,
  ids: readonly string[],
  now: Date,
  lock = false,
): Promise<LimitedTokens> {
  if (ids.length === 0) return { ended: [], closed: [], narrowed: [] };
  const rows = rowsOf(
    await executor.execute(sql`
      select id::text as id, case
          when ${limitStands(ids)} then 'narrowed'
          when revoked_at is null and expires_at > ${now}::timestamptz then 'ended'
          else 'closed'
        end as becomes
      from ${accessTokens} where collection_ids && ${sql.param([...ids])}::uuid[]
      order by id ${lock ? sql`for update` : sql``}`),
  );
  const of = (becomes: keyof LimitedTokens) =>
    rows.filter((row) => row.becomes === becomes).map((row) => String(row.id));
  return { ended: of("ended"), closed: of("closed"), narrowed: of("narrowed") };
}

/**
 * Takes collections deleted for good out of what these tokens are limited
 * to: the tokens the deletion's plan found, and no others. A limit never
 * widens: a token limited to nothing else that is there is revoked, and as
 * nothing is left of what it was for, deleted with them.
 */
export async function takeCollectionsFromTokens(
  services: Pick<Services, "clock">,
  tx: Executor,
  actor: AuditActor,
  ids: readonly string[],
  { ended, closed, narrowed }: LimitedTokens,
): Promise<void> {
  if (narrowed.length > 0) {
    await tx.execute(sql`
      update access_tokens set collection_ids = array(
        select c.id from unnest(collection_ids) with ordinality as c(id, at)
        where not (c.id = any(${sql.param([...ids])}::uuid[])) order by c.at)
      where id = any(${sql.param([...narrowed])}::uuid[])`);
  }
  await tx.delete(accessTokens).where(inIds(accessTokens.id, closed));
  const revoked = await tx.delete(accessTokens).where(inIds(accessTokens.id, ended)).returning({
    id: accessTokens.id,
    owner: accessTokens.userId,
    name: accessTokens.name,
  });
  await auditAll(
    services,
    tx,
    actor,
    revoked.map((row) => ({
      action: "token.revoke" as const,
      entityType: "access-token",
      entityId: row.id,
      details: { owner: row.owner, name: row.name },
    })),
  );
}

/**
 * What a person's answer to a session someone may have taken (signing out
 * everywhere, changing their password, setting one from a link) did to
 * their tokens, for its audit event: revokes them when `revoke` (the
 * person's choice), and says how many were revoked and how many still let
 * an agent in after. Both are recorded, so a person with no tokens and
 * one who chose to keep theirs read differently.
 */
export async function answerTakenSession(
  executor: Executor,
  userId: string,
  revoke: boolean,
  at: Date,
): Promise<{ tokensRevoked: number; tokensLeft: number }> {
  const tokensRevoked = revoke ? await revokePersonTokens(executor, userId, userId, at) : 0;
  return { tokensRevoked, tokensLeft: await liveTokenCount(executor, userId, at) };
}

/** How many of a person's tokens still let an agent in: neither revoked nor expired. */
export async function liveTokenCount(
  executor: Executor,
  userId: string,
  now: Date,
): Promise<number> {
  const [row] = await executor
    .select({ n: sql<number>`count(*)::int` })
    .from(accessTokens)
    .where(
      and(
        eq(accessTokens.userId, userId),
        isNull(accessTokens.revokedAt),
        gt(accessTokens.expiresAt, now),
      ),
    );
  return Number(row?.n ?? 0);
}

/** The invocation a token gives, between calls. */
export function invocationOf(row: TokenRow): Invocation {
  return {
    tokenId: row.id,
    client: { id: row.clientId, kind: "personal", name: row.lastClient },
    scopes: new Set(storedScopes(row)),
    dataSourceIds: row.datasourceIds === null ? null : new Set(row.datasourceIds),
    collectionIds: row.collectionIds === null ? null : new Set(row.collectionIds),
    tool: null,
  };
}

/** How often a token's last use is written. */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * How soon a client that names itself anew is written: soon, but not for
 * every request, so a client changing its name each time cannot make each
 * request a write.
 */
const RENAME_INTERVAL_MS = 5_000;

/**
 * Notes that a token was used, and by which client as it names itself (a
 * printable name of at most 120 characters, or nothing). Written at most
 * once a minute, or once in five seconds when the client changed; a
 * failure is not the request's.
 */
export async function touchAccessToken(
  services: Pick<Services, "db" | "clock">,
  row: TokenRow,
  client: string | null,
): Promise<void> {
  const now = services.clock.now();
  const named = client ?? row.lastClient;
  const since =
    row.lastUsedAt === null ? Number.POSITIVE_INFINITY : now.getTime() - row.lastUsedAt.getTime();
  const due =
    since >= TOUCH_INTERVAL_MS || (named !== row.lastClient && since >= RENAME_INTERVAL_MS);
  if (!due) return;
  await services.db
    .update(accessTokens)
    .set({ lastUsedAt: now, lastClient: named })
    .where(eq(accessTokens.id, row.id));
}

/**
 * A client's name as it is shown: printable, trimmed, bounded. One the
 * database cannot hold is refused before this (`agents/mcp.ts`): what is
 * made here is a shorter form of a name that could be kept, never another
 * text in place of one that could not.
 */
export function clientName(name: unknown, version: unknown): string | null {
  if (typeof name !== "string") return null;
  const clean = (text: string, atMost: number) =>
    text
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
      .trim()
      .slice(0, atMost)
      // The cut may have gone through a character.
      .replace(/\p{Cs}$/u, "");
  const base = clean(name, 80);
  if (base === "") return null;
  const suffix = typeof version === "string" ? clean(version, 30) : "";
  return suffix === "" ? base : `${base} ${suffix}`;
}

/** Deletes tokens that expired or were revoked more than 30 days ago. Run by the pruning job. */
export async function pruneAccessTokens(services: Pick<Services, "db" | "clock">): Promise<void> {
  const cutoff = new Date(services.clock.now().getTime() - 30 * DAY_MS);
  await services.db
    .delete(accessTokens)
    .where(or(lt(accessTokens.expiresAt, cutoff), lt(accessTokens.revokedAt, cutoff)));
}
