import {
  type AccessToken,
  type AgentSettingsRead,
  agentAdminRoutes,
  agentAppAdminRoutes,
  draftRoutes,
  tokenRoutes,
} from "@novi/core";
import { and, eq, getTableColumns, gt, isNull, sql } from "drizzle-orm";
import { type AccessChecker, accessFor, contentAllows } from "../access/checker.ts";
import { inIds } from "../db/arrays.ts";
import { cursorSeal, judgedPart, type KeyPart, readKeyed } from "../db/pages.ts";
import { accessTokens, agentClients, collections, dataSources, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Router } from "../http/router.ts";
import {
  createAccessToken,
  pruneAccessTokens,
  revokeAccessToken,
  storedScopes,
  type TokenRow,
  tokensOf,
} from "../identity/access-tokens.ts";
import { audit } from "../services/audit.ts";
import type { Services } from "../services.ts";
import { signingInPossible } from "./addresses.ts";
import {
  pruneApps,
  registerByHand,
  registeredApps,
  removeRegistered,
} from "./authorization/apps.ts";
import { pruneCodes } from "./authorization/codes.ts";
import { policyOf, registerConnect } from "./authorization/connect.ts";
import { pruneUsage } from "./budgets.ts";
import { discardDraft, listDrafts, pruneDrafts, readDraft } from "./drafts.ts";
import { readAgentSettings, readAgentSettingsAt, writeAgentSettings } from "./settings.ts";

/**
 * The routes people and administrators manage agents with: a person's
 * tokens and the apps they connected, everyone's for an administrator, the
 * settings, the apps registered by hand, the question an app that asks to
 * connect puts to a person, and the drafts agents leave, which the person's
 * page opens. All are the app's own routes
 * and take the session cookie alone; the tools are served at `/mcp`.
 */

/** What describing tokens needs beside their rows. */
interface Described {
  sources: Map<string, string>;
  collections: Map<string, string>;
  /** The client each token belongs to. */
  clients: Map<string, Pick<typeof agentClients.$inferSelect, "kind" | "address">>;
}

/**
 * The names of the data sources and collections tokens are limited to, and
 * the clients they belong to. A person sees only the names they may still
 * see; an administrator (no checker) sees every one.
 */
async function namesOf(
  services: Pick<Services, "db">,
  rows: readonly TokenRow[],
  checker: AccessChecker | null,
): Promise<Described> {
  const sourceIds = [...new Set(rows.flatMap((row) => row.datasourceIds ?? []))];
  const collectionIds = [...new Set(rows.flatMap((row) => row.collectionIds ?? []))];
  const sourceRows =
    sourceIds.length === 0
      ? []
      : await services.db
          .select({ id: dataSources.id, name: dataSources.name })
          .from(dataSources)
          .where(inIds(dataSources.id, sourceIds));
  const collectionRows =
    collectionIds.length === 0
      ? []
      : await services.db
          .select({ id: collections.id, name: collections.name })
          .from(collections)
          .where(inIds(collections.id, collectionIds));
  const clientIds = [...new Set(rows.map((row) => row.clientId))];
  const clientRows =
    clientIds.length === 0
      ? []
      : await services.db
          .select({ id: agentClients.id, kind: agentClients.kind, address: agentClients.address })
          .from(agentClients)
          .where(inIds(agentClients.id, clientIds));
  const sources = new Map<string, string>();
  for (const row of sourceRows) {
    if (!checker || (await checker.hasAnyDataAccess(row.id))) sources.set(row.id, row.name);
  }
  const named = new Map<string, string>();
  const levels = checker
    ? await checker.collectionLevels(collectionRows.map((row) => row.id))
    : null;
  for (const row of collectionRows) {
    if (!levels || contentAllows(levels.get(row.id) ?? "none", "view")) named.set(row.id, row.name);
  }
  return {
    sources,
    collections: named,
    clients: new Map(clientRows.map((row) => [row.id, row])),
  };
}

/** A token as the API describes it. */
function describeToken(
  row: TokenRow,
  names: Described,
  owner?: { id: string; name: string },
): AccessToken {
  const client = names.clients.get(row.clientId);
  return {
    id: row.id,
    name: row.name,
    app:
      client === undefined || client.kind === "personal"
        ? null
        : { kind: client.kind, address: client.address, sentTo: row.sentTo ?? "" },
    scopes: storedScopes(row),
    dataSources:
      row.datasourceIds === null
        ? null
        : row.datasourceIds.map((id) => ({ id, name: names.sources.get(id) ?? null })),
    collections:
      row.collectionIds === null
        ? null
        : row.collectionIds.map((id) => ({ id, name: names.collections.get(id) ?? null })),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    lastClient: row.lastClient,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    ...(owner ? { owner } : {}),
  };
}

export function registerAgents(router: Router, services: Services): void {
  registerConnect(router, services);

  router.route(tokenRoutes.list, async ({ subject }) => {
    const settings = await readAgentSettings(services.db);
    const rows = await tokensOf(services.db, subject.userId);
    const names = await namesOf(services, rows, accessFor(services, subject));
    return {
      policy: policyOf(services, settings),
      tokens: rows.map((row) => describeToken(row, names)),
    };
  });

  router.route(tokenRoutes.create, async ({ subject, actor, body }) => {
    const settings = await readAgentSettings(services.db);
    const { row, secret } = await createAccessToken(services, actor, settings, body);
    const names = await namesOf(services, [row], accessFor(services, subject));
    return { token: describeToken(row, names), secret };
  });

  router.route(tokenRoutes.revoke, async ({ subject, actor, params }) => {
    const row = await revokeAccessToken(services, actor, params.id, subject.userId);
    return describeToken(row, await namesOf(services, [row], accessFor(services, subject)));
  });

  const { site } = services.config;
  const settingsRead = async (): Promise<AgentSettingsRead> => ({
    ...(await readAgentSettingsAt(services.db)),
    signingIn: signingInPossible(site),
  });

  router.route(agentAdminRoutes.settings, settingsRead);

  router.route(agentAdminRoutes.updateSettings, async ({ subject, actor, body }) => {
    await transaction(services.db, async (tx) => {
      const changed = await writeAgentSettings(tx, body, {
        userId: subject.userId,
        at: services.clock.now(),
      });
      await audit(services, tx, actor, {
        action: "agents.settings",
        entityType: "settings",
        entityId: null,
        details: { changed },
      });
    });
    return settingsRead();
  });

  router.route(agentAppAdminRoutes.list, async () => ({ apps: await registeredApps(services) }));

  router.route(agentAppAdminRoutes.create, async ({ actor, body }) =>
    registerByHand(services, actor, body),
  );

  router.route(agentAppAdminRoutes.remove, async ({ actor, params }) => {
    await removeRegistered(services, actor, params.id);
    return { ok: true as const };
  });

  router.route(agentAdminRoutes.tokens, async ({ subject, query }) => {
    const now = services.clock.now();
    const parts: KeyPart[] = [
      { expr: sql`${accessTokens.createdAt}`, kind: "instant", direction: "desc" },
      { expr: sql`${accessTokens.id}`, kind: "text", direction: "desc" },
    ];
    const live = and(isNull(accessTokens.revokedAt), gt(accessTokens.expiresAt, now));
    const part = await judgedPart<TokenRow, TokenRow>({
      parts,
      sources: [
        (cursor, limit) =>
          readKeyed<TokenRow>(
            services.db,
            accessTokens,
            getTableColumns(accessTokens),
            parts,
            live,
            cursor,
            limit,
          ),
      ],
      cursor: query.cursor,
      limit: query.limit ?? 50,
      // An administrator sees every token.
      judge: async (rows) => [...rows],
      seal: cursorSeal(services.secrets, subject, "agent-tokens"),
    });
    const ownerIds = [...new Set(part.items.map((row) => row.userId))];
    const owners =
      ownerIds.length === 0
        ? []
        : await services.db
            .select({ id: users.id, name: users.name })
            .from(users)
            .where(inIds(users.id, ownerIds));
    const byId = new Map(owners.map((owner) => [owner.id, owner]));
    const names = await namesOf(services, part.items, null);
    return {
      tokens: part.items.map((row) =>
        describeToken(row, names, byId.get(row.userId) ?? { id: row.userId, name: "" }),
      ),
      nextCursor: part.nextCursor,
    };
  });

  router.route(agentAdminRoutes.revoke, async ({ actor, params }) => {
    const row = await revokeAccessToken(services, actor, params.id, null);
    const [owner] = await services.db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(eq(users.id, row.userId));
    return describeToken(row, await namesOf(services, [row], null), owner);
  });

  router.route(draftRoutes.list, async ({ subject, query }) => {
    const part = await listDrafts(services, subject, query);
    return { drafts: part.items, nextCursor: part.nextCursor };
  });

  router.route(draftRoutes.discard, async ({ subject, params }) => {
    await discardDraft(services, subject, params.id);
    return { ok: true as const };
  });

  router.route(draftRoutes.get, async ({ subject, params }) =>
    readDraft(services, subject, params.id),
  );

  services.jobs.register(
    "agents-prune",
    async () => {
      await pruneAccessTokens(services);
      await pruneCodes(services);
      await pruneApps(services);
      await pruneDrafts(services);
      await pruneUsage(services);
    },
    { timeoutMs: 5 * 60_000 },
  );
  services.jobs.schedule("queue-agents-prune", 60 * 60_000, async () => {
    await services.jobs.enqueue(services.db, {
      kind: "agents-prune",
      dedupeKey: "agents-prune",
      maxAttempts: 1,
    });
  });
}
