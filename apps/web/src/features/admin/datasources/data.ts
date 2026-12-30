import {
  type DatasourceDetail,
  type DatasourceSummary,
  datasourceRoutes,
  metadataRoutes,
  type SyncState,
} from "@novi/core";
import { type Query, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { apiKey, apiQuery, endSourceTables, isForbidden, isNotFound } from "../../../api/index.ts";

export { isForbidden, isNotFound };

/**
 * Server state of the data source screens: the queries they read, how a
 * page follows a sync while it runs, and what to mark stale after a change.
 */

/** How often a page asks where a sync stands while one is waiting or running, in milliseconds. */
export const SYNC_POLL_MS = 2000;

/**
 * How long a page waits before each of its first looks at a sync: a small
 * source is read in well under a second, and one that takes longer is asked
 * about every `SYNC_POLL_MS` from then on.
 */
export const SYNC_FIRST_LOOKS_MS = [150, 300, 600, 1000];

/**
 * How often a page asks while a sync waits for the server's next pass, in
 * milliseconds: the next pass starts within a minute.
 */
export const SYNC_PASS_POLL_MS = 5000;

/**
 * Whether a sync is waiting or running: until its job has ended, whatever
 * the source says meanwhile, which is the sync's before while no server has
 * begun this one, and an attempt's where another follows.
 */
export function isSyncing(sync: SyncState | undefined): boolean {
  return sync?.status === "pending" || sync?.status === "running" || sync?.job !== undefined;
}

/**
 * Whether a sync stopped before it read every table and the server goes on
 * with it in its next pass: its time ran out, or it was stopped. One the
 * database ended does not go on until the next sync.
 */
export function syncContinues(sync: SyncState | undefined): boolean {
  return (
    sync?.status === "incomplete" &&
    (sync.progress?.stoppedBy === "time-limit" || sync.progress?.stoppedBy === "stopped")
  );
}

/** Whether a page showing a sync should keep asking where it stands. */
export function isFollowing(sync: SyncState | undefined): boolean {
  return isSyncing(sync) || syncContinues(sync);
}

/** The reads a query had made, answered or failed, when it began to follow a sync. */
const followedFrom = new WeakMap<object, number>();

/**
 * How long until a query asks about its syncs again, in milliseconds; false
 * when they have ended.
 */
function pollFor(query: Reads, syncs: readonly (SyncState | undefined)[]): number | false {
  if (!syncs.some(isSyncing)) {
    followedFrom.delete(query);
    return syncs.some(syncContinues) ? SYNC_PASS_POLL_MS : false;
  }
  const reads = query.state.dataUpdateCount + query.state.errorUpdateCount;
  const from = followedFrom.get(query) ?? reads;
  followedFrom.set(query, from);
  return SYNC_FIRST_LOOKS_MS[reads - from] ?? SYNC_POLL_MS;
}

/** What of a query its next read is timed by. */
type Reads = { state: Pick<Query["state"], "dataUpdateCount" | "errorUpdateCount"> };

/** The engines this server offers, with their forms. */
export const enginesQuery = () => ({ ...apiQuery(datasourceRoutes.engines), staleTime: 300_000 });

/** Every data source, followed while any of them is syncing. */
export const datasourcesQuery = () => ({
  ...apiQuery(datasourceRoutes.list),
  refetchInterval: (
    query: Reads & { state: { data?: { datasources: DatasourceSummary[] } | undefined } },
  ) =>
    pollFor(
      query,
      (query.state.data?.datasources ?? []).map((source) => source.sync),
    ),
});

/**
 * One data source as administrators see it, followed while it syncs. A
 * read that fails while the source is shown is asked again until it
 * answers, so what is shown does not stay behind without saying so.
 */
export const datasourceQuery = (id: string) => ({
  ...apiQuery(datasourceRoutes.get, { params: { id } }),
  refetchInterval: (
    query: Reads & {
      state: { data?: DatasourceDetail | undefined; status: string; error: unknown };
    },
  ) => {
    const { data, status, error } = query.state;
    const behind =
      status === "error" && data !== undefined && !isForbidden(error) && !isNotFound(error);
    return behind ? SYNC_POLL_MS : pollFor(query, [data?.sync]);
  },
});

/** Marks everything about data sources stale: the list, each source, and their tables. */
export function invalidateDatasources(queryClient: QueryClient): Promise<void> {
  return Promise.all(
    [
      datasourceRoutes.list,
      datasourceRoutes.get,
      metadataRoutes.anyToAsk,
      metadataRoutes.tableList,
      metadataRoutes.table,
      metadataRoutes.tableFields,
    ].map((contract) => queryClient.invalidateQueries({ queryKey: apiKey(contract) })),
  ).then(() => undefined);
}

/**
 * When a sync ends (the server's further passes included), marks the
 * source's tables and the list stale, so what sync found shows without a
 * reload: one this page followed, or one that began and ended between two
 * of its reads.
 */
export function useSyncEnd(id: string | undefined, sync: SyncState | undefined): void {
  const queryClient = useQueryClient();
  const was = useRef<SyncState | undefined>(sync);
  useEffect(() => {
    const before = was.current;
    was.current = sync;
    if (id === undefined || sync === undefined || before === undefined) return;
    const another = before.startedAt !== sync.startedAt;
    if ((isFollowing(before) || another) && !isFollowing(sync)) {
      void queryClient.invalidateQueries({ queryKey: apiKey(datasourceRoutes.list) });
      void queryClient.invalidateQueries({ queryKey: apiKey(metadataRoutes.anyToAsk) });
      void endSourceTables(queryClient, id);
    }
  }, [id, sync, queryClient]);
}
