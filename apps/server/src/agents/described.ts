import type { AccessToken } from "@novi/core";
import { type AccessChecker, contentAllows } from "../access/checker.ts";
import { inIds } from "../db/arrays.ts";
import { agentClients, collections, dataSources } from "../db/schema.ts";
import { storedScopes, type TokenRow } from "../identity/access-tokens.ts";
import type { Services } from "../services.ts";

/**
 * Tokens as people read them: on their account page, on the
 * administrators' list, and on the page an app asks from, which shows the
 * connection the person has with it already.
 */

/** What describing tokens needs beside their rows. */
export interface Described {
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
export async function namesOf(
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
export function describeToken(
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
