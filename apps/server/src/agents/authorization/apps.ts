import {
  type AgentAppWays,
  type AppKind,
  appMayConnect,
  idSchema,
  MAX_REGISTERED_APPS,
  NoviError,
  newId,
  type RegisteredApp,
} from "@novi/core";
import { and, asc, eq, exists, gt, isNull, lt, not, or, sql } from "drizzle-orm";
import { inIds, inTexts } from "../../db/arrays.ts";
import type { Executor } from "../../db/database.ts";
import { accessTokens, agentClients, agentCodes } from "../../db/schema.ts";
import { transaction } from "../../db/transactions.ts";
import { addressKey, type RateLimit, takeAttempt } from "../../identity/rate-limit.ts";
import type { UserSubject } from "../../identity/subject.ts";
import { constantTimeEqual, hashToken, newToken } from "../../platform/tokens.ts";
import { audit } from "../../services/audit.ts";
import type { Actor, RequestInfo, Services } from "../../services.ts";
import { isDocumentAddress } from "./documents.ts";
import { type AppClaim, claimedName, usableAddresses, wantsRefresh } from "./metadata.ts";

/**
 * The apps that connect by signing in: finding the one a request names, by
 * each way there is of being known, and keeping those registered here.
 *
 * | Kind | Kept |
 * | --- | --- |
 * | `document` | A row from the first time someone allows it, holding its address and name. Its document says the rest each time. |
 * | `dynamic` | A row from its registration. |
 * | `registered` | A row until an administrator removes it. |
 *
 * A row of the first two goes by itself (`pruneApps`): a day after it was
 * made, where nobody ever had the app connected; and thirty days after the
 * last connection through it ended, where someone had. Connected means a
 * token of it lives: one that ended is history, which goes with the app.
 */

/** An app as a request to connect names it. */
export interface App {
  kind: AppKind;
  /** Its row, when it has one: a `document` app nobody allowed yet has none. */
  id: string | null;
  /** Its identifier in the protocol: a document's address, or the row's id. */
  clientId: string;
  name: string;
  /** The address of its document; null for the other kinds. */
  address: string | null;
  redirectUris: readonly string[];
  /** Whether it is given refresh tokens. */
  refreshes: boolean;
}

/** An app that asks for a token: what it must be to get one. */
export interface KnownApp {
  id: string;
  kind: AppKind;
  /** SHA-256 of the secret it must prove itself with; null for a public app. */
  secretHash: string | null;
}

/**
 * Documents read because of one address's requests: 30 in 15 minutes. One
 * kept from before is not counted, so this is what a person who tries app
 * after app meets, and what bounds the requests one can make Novi send.
 */
export const DOCUMENTS_PER_ADDRESS: RateLimit = {
  name: "agent-app-document-address",
  max: 30,
  windowMs: 15 * 60_000,
};

/** Apps one address may register in a day. */
export const REGISTRATIONS_PER_ADDRESS: RateLimit = {
  name: "agent-app-registration-address",
  max: 100,
  windowMs: 24 * 60 * 60_000,
};

/**
 * Apps that registered themselves and nobody has connected, at most, over
 * the whole installation: the bound on the rows strangers can make. It takes
 * twenty networks a day at their own limit to reach it, and it clears by
 * itself a day after.
 */
export const MAX_UNUSED_REGISTRATIONS = 2_000;

/** How long an app that nobody registered by hand is kept while nobody ever had it connected. */
export const UNUSED_APP_MS = 24 * 60 * 60_000;

/**
 * How long such an app is remembered after the last connection through it
 * ended, so that its person can allow it again: an app that registered
 * itself goes on using the identifier it was given. It is remembered by its
 * ended tokens, which are kept as long (`ENDED_TOKEN_MS`).
 */
export const REMEMBERED_APP_MS = 30 * 24 * 60 * 60_000;

/** Serializes registrations while they are counted, across servers; an arbitrary constant. */
const REGISTRATION_LOCK = 7_366_840_147;

type ClientRow = typeof agentClients.$inferSelect;

/** Whether `kind` is an app's: every kind but the client personal tokens belong to. */
const isAppKind = (kind: ClientRow["kind"]): kind is AppKind => kind !== "personal";

/** The row of an app that registered or was registered, if `clientId` names one that may connect. */
async function rowOf(
  executor: Executor,
  ways: AgentAppWays,
  clientId: string,
): Promise<(ClientRow & { kind: AppKind }) | null> {
  if (!idSchema.safeParse(clientId).success) return null;
  const [row] = await executor.select().from(agentClients).where(eq(agentClients.id, clientId));
  if (!row || !isAppKind(row.kind) || row.kind === "document") return null;
  return appMayConnect(row.kind, ways) ? { ...row, kind: row.kind } : null;
}

/**
 * The app a request to connect names, or null when there is none: not
 * known, or known in a way that is turned off. Reads the document of one
 * identified so, and refuses in the person's words when it cannot.
 */
export async function findApp(
  services: Services,
  ways: AgentAppWays,
  clientId: string,
  request: RequestInfo,
): Promise<App | null> {
  if (isDocumentAddress(clientId)) {
    if (!appMayConnect("document", ways)) return null;
    const document = await services.appDocuments.read(clientId, async () => {
      await takeAttempt(services, DOCUMENTS_PER_ADDRESS, addressKey(request.ipAddress));
    });
    return { ...document, kind: "document", id: null, clientId };
  }
  const row = await rowOf(services.db, ways, clientId);
  return row === null
    ? null
    : {
        kind: row.kind,
        id: row.id,
        clientId,
        name: row.name,
        address: null,
        redirectUris: row.redirectUris ?? [],
        refreshes: row.refreshes ?? false,
      };
}

/** The app that asks for a token, or null when no app of that identifier may. */
export async function findKnownApp(
  services: Pick<Services, "db">,
  ways: AgentAppWays,
  clientId: string,
): Promise<KnownApp | null> {
  if (isDocumentAddress(clientId)) {
    if (!appMayConnect("document", ways)) return null;
    const [row] = await services.db
      .select({ id: agentClients.id })
      .from(agentClients)
      .where(eq(agentClients.address, clientId));
    return row ? { id: row.id, kind: "document", secretHash: null } : null;
  }
  const row = await rowOf(services.db, ways, clientId);
  return row && { id: row.id, kind: row.kind, secretHash: row.secretHash };
}

/**
 * Whether what an app proved itself with is right: its secret for one that
 * has a secret, and none for one that has not.
 */
export function provesItself(app: KnownApp, secret: string | null): boolean {
  if (app.secretHash === null) return secret === null;
  return secret !== null && constantTimeEqual(hashToken(secret), app.secretHash);
}

/** The row an app's code and token belong to, made for a `document` app the first time someone allows it. */
export async function keepApp(
  services: Pick<Services, "clock">,
  tx: Executor,
  app: App,
): Promise<string> {
  if (app.id !== null) {
    // Held until the code is written: a removal waits, or is found done.
    const [row] = await tx
      .select({ id: agentClients.id })
      .from(agentClients)
      .where(eq(agentClients.id, app.id))
      .for("key share");
    if (!row) throw new NoviError("not-found", "This app is no longer registered here.");
    return row.id;
  }
  const now = services.clock.now();
  const [row] = await tx
    .insert(agentClients)
    .values({
      id: newId(now.getTime()),
      kind: "document",
      name: app.name,
      address: app.address,
      createdAt: now,
    })
    .onConflictDoUpdate({ target: agentClients.address, set: { name: app.name } })
    .returning({ id: agentClients.id });
  if (!row) throw new Error("Keeping an app returned nothing.");
  return row.id;
}

/** Whether a token of an app lived at `at`, or has since. */
const connectedSince = (executor: Executor, at: Date) =>
  exists(
    executor
      .select({ one: sql`1` })
      .from(accessTokens)
      .where(
        and(
          eq(accessTokens.clientId, agentClients.id),
          gt(accessTokens.expiresAt, at),
          or(isNull(accessTokens.revokedAt), gt(accessTokens.revokedAt, at)),
        ),
      ),
  );

/** A code made for an app: someone is allowing it now, or did today. */
const allowedTo = (executor: Executor) =>
  exists(
    executor
      .select({ one: sql`1` })
      .from(agentCodes)
      .where(eq(agentCodes.clientId, agentClients.id)),
  );

/** The row an app has, when it has one: a document's app is looked for by its address. */
export async function rowIdOf(executor: Executor, app: App): Promise<string | null> {
  if (app.id !== null || app.address === null) return app.id;
  const [row] = await executor
    .select({ id: agentClients.id })
    .from(agentClients)
    .where(eq(agentClients.address, app.address));
  return row?.id ?? null;
}

/** An app's registration of itself refused, by the protocol's code (RFC 7591, 3.2.2). */
export interface RegistrationRefused {
  error: "invalid_redirect_uri" | "invalid_client_metadata" | "temporarily_unavailable";
  description: string;
}

/**
 * Registers an app that asks to be (RFC 7591), as a public one whatever it
 * asked for: no stranger is given a secret, which would prove nothing.
 */
export async function registerItself(
  services: Pick<Services, "db" | "clock">,
  claim: AppClaim,
): Promise<{ app: App; createdAt: Date } | RegistrationRefused> {
  const asked = claim.redirect_uris ?? [];
  const redirectUris = usableAddresses(asked);
  if (redirectUris.length === 0 || redirectUris.length < new Set(asked).size) {
    return {
      error: "invalid_redirect_uri",
      description:
        "Name up to 20 addresses, each https or a loopback address (http://127.0.0.1, http://[::1], http://localhost), without a fragment.",
    };
  }
  const now = services.clock.now();
  const id = newId(now.getTime());
  const app: App = {
    kind: "dynamic",
    id,
    clientId: id,
    name: claimedName(claim.client_name) ?? "An app without a name",
    address: null,
    redirectUris,
    refreshes: wantsRefresh(claim),
  };
  const full = await transaction(services.db, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${REGISTRATION_LOCK})`);
    const [held] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(agentClients)
      .where(
        and(
          eq(agentClients.kind, "dynamic"),
          // One whose connection ended is remembered, and is no stranger's row.
          not(connectedSince(tx, new Date(now.getTime() - REMEMBERED_APP_MS))),
          not(allowedTo(tx)),
        ),
      );
    if (Number(held?.count ?? 0) >= MAX_UNUSED_REGISTRATIONS) return true;
    await tx.insert(agentClients).values({
      id,
      kind: "dynamic",
      name: app.name,
      redirectUris,
      refreshes: app.refreshes,
      createdAt: now,
    });
    return false;
  });
  if (full) {
    return {
      error: "temporarily_unavailable",
      description: "Too many apps have registered here without being used. Try again later.",
    };
  }
  return { app, createdAt: now };
}

/**
 * Deletes the apps nobody registered by hand that nobody ever had
 * connected, a day after they were made (`UNUSED_APP_MS`), and those whose
 * last connection ended thirty days ago (`REMEMBERED_APP_MS`), with what is
 * left of their ended tokens. Run by the pruning job. An app is held before
 * it is judged: one someone is allowing
 * at this moment is passed over, and whoever allows it after finds it gone
 * (`keepApp`), so no code is given for an app that goes with it.
 */
export async function pruneApps(services: Pick<Services, "db" | "clock">): Promise<void> {
  const now = services.clock.now().getTime();
  await transaction(services.db, async (tx) => {
    const held = await tx
      .select({ id: agentClients.id })
      .from(agentClients)
      .where(
        and(
          inTexts(agentClients.kind, ["document", "dynamic"]),
          lt(agentClients.createdAt, new Date(now - UNUSED_APP_MS)),
        ),
      )
      .for("update", { skipLocked: true });
    if (held.length === 0) return;
    const ids = held.map((row) => row.id);
    // Judged by a statement of its own, which sees every code written before they were held.
    await tx
      .delete(agentClients)
      .where(
        and(
          inIds(agentClients.id, ids),
          not(connectedSince(tx, new Date(now - REMEMBERED_APP_MS))),
          not(allowedTo(tx)),
        ),
      );
  });
}

// ---------------------------------------------------------------------------
// Registered by hand
// ---------------------------------------------------------------------------

/** The apps administrators registered, by name, each with how many people have it connected. */
export async function registeredApps(
  services: Pick<Services, "db" | "clock">,
  id?: string,
): Promise<RegisteredApp[]> {
  const rows = await services.db
    .select({
      id: agentClients.id,
      name: agentClients.name,
      addresses: agentClients.redirectUris,
      secretHash: agentClients.secretHash,
      createdAt: agentClients.createdAt,
      people: sql<number>`count(distinct ${accessTokens.userId})::int`,
    })
    .from(agentClients)
    .leftJoin(
      accessTokens,
      and(
        eq(accessTokens.clientId, agentClients.id),
        isNull(accessTokens.revokedAt),
        gt(accessTokens.expiresAt, services.clock.now()),
      ),
    )
    .where(
      and(
        eq(agentClients.kind, "registered"),
        id === undefined ? undefined : eq(agentClients.id, id),
      ),
    )
    .groupBy(agentClients.id)
    .orderBy(asc(sql`lower(${agentClients.name})`), asc(agentClients.id));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    addresses: row.addresses ?? [],
    secret: row.secretHash !== null,
    createdAt: row.createdAt.toISOString(),
    people: Number(row.people),
  }));
}

/** Registers an app by hand; its secret, when it is to have one, is returned here and nowhere else. */
export async function registerByHand(
  services: Pick<Services, "db" | "clock">,
  actor: Actor & { subject: UserSubject },
  input: { name: string; addresses: readonly string[]; secret: boolean },
): Promise<{ app: RegisteredApp; secret: string | null }> {
  const now = services.clock.now();
  const id = newId(now.getTime());
  const secret = input.secret ? newToken() : null;
  await transaction(services.db, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${REGISTRATION_LOCK})`);
    const [held] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(agentClients)
      .where(eq(agentClients.kind, "registered"));
    if (Number(held?.count ?? 0) >= MAX_REGISTERED_APPS) {
      throw new NoviError(
        "conflict",
        `There are ${MAX_REGISTERED_APPS} registered apps already. Remove one that is no longer used first.`,
      );
    }
    await tx.insert(agentClients).values({
      id,
      kind: "registered",
      name: input.name,
      redirectUris: [...new Set(input.addresses)],
      secretHash: secret === null ? null : hashToken(secret),
      // An administrator set it up: it is given refresh tokens, and may leave them unused.
      refreshes: true,
      createdAt: now,
      createdBy: actor.subject.userId,
    });
    await audit(services, tx, actor, {
      action: "agent-app.create",
      entityType: "agent-app",
      entityId: id,
      details: { name: input.name, secret: input.secret },
    });
  });
  const [app] = await registeredApps(services, id);
  if (!app) throw new NoviError("not-found", "There is no such app.");
  return { app, secret };
}

/** Removes an app registered by hand, with every token and code it has: its next request is refused. */
export async function removeRegistered(
  services: Pick<Services, "db" | "clock">,
  actor: Actor & { subject: UserSubject },
  id: string,
): Promise<void> {
  await transaction(services.db, async (tx) => {
    const [removed] = await tx
      .delete(agentClients)
      .where(and(eq(agentClients.id, id), eq(agentClients.kind, "registered")))
      .returning({ name: agentClients.name });
    if (!removed) throw new NoviError("not-found", "There is no such app.");
    await audit(services, tx, actor, {
      action: "agent-app.delete",
      entityType: "agent-app",
      entityId: id,
      details: { name: removed.name },
    });
  });
}
