import {
  type DatasourceDetail,
  type DatasourceSummary,
  datasourceRoutes,
  isNoviError,
  metadataRoutes,
  type SyncState,
} from "@novi/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { apiKey, apiQuery, endSourceTables } from "../../../api/index.ts";

/**
 * Server state of the data source screens: the queries they read, how a
 * page follows a sync while it runs, and what to mark stale after a change.
 */

/** How often a page asks where a sync stands while one is waiting or running, in milliseconds. */
export const SYNC_POLL_MS = 2000;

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

/** How often to ask about a sync, in milliseconds; false when it has ended. */
function pollFor(sync: SyncState | undefined): number | false {
  if (isSyncing(sync)) return SYNC_POLL_MS;
  return syncContinues(sync) ? SYNC_PASS_POLL_MS : false;
}

/** The engines this server offers, with their forms. */
export const enginesQuery = () => ({ ...apiQuery(datasourceRoutes.engines), staleTime: 300_000 });

/** Every data source, followed while any of them is syncing. */
export const datasourcesQuery = () => ({
  ...apiQuery(datasourceRoutes.list),
  refetchInterval: (query: {
    state: { data?: { datasources: DatasourceSummary[] } | undefined };
  }) => {
    const polls = (query.state.data?.datasources ?? [])
      .map((source) => pollFor(source.sync))
      .filter((each): each is number => each !== false);
    return polls.length > 0 ? Math.min(...polls) : false;
  },
});

/**
 * One data source as administrators see it, followed while it syncs. A
 * read that fails while the source is shown is asked again until it
 * answers, so what is shown does not stay behind without saying so.
 */
export const datasourceQuery = (id: string) => ({
  ...apiQuery(datasourceRoutes.get, { params: { id } }),
  refetchInterval: (query: {
    state: { data?: DatasourceDetail | undefined; status: string; error: unknown };
  }) => {
    const { data, status, error } = query.state;
    const behind =
      status === "error" && data !== undefined && !isForbidden(error) && !isNotFound(error);
    return behind ? SYNC_POLL_MS : pollFor(data?.sync);
  },
});

/** Marks everything about data sources stale: the list, each source, and their tables. */
export function invalidateDatasources(queryClient: QueryClient): Promise<void> {
  return Promise.all(
    [
      datasourceRoutes.list,
      datasourceRoutes.get,
      metadataRoutes.tableList,
      metadataRoutes.table,
      metadataRoutes.tableFields,
    ].map((contract) => queryClient.invalidateQueries({ queryKey: apiKey(contract) })),
  ).then(() => undefined);
}

/**
 * When a sync this page followed ends (the server's further passes
 * included), marks the source's tables and the list stale, so what sync
 * found shows without a reload.
 */
export function useSyncEnd(id: string | undefined, sync: SyncState | undefined): void {
  const queryClient = useQueryClient();
  const was = useRef(isFollowing(sync));
  useEffect(() => {
    const before = was.current;
    was.current = isFollowing(sync);
    if (id === undefined || sync === undefined) return;
    if (before && !isFollowing(sync)) {
      void queryClient.invalidateQueries({ queryKey: apiKey(datasourceRoutes.list) });
      void endSourceTables(queryClient, id);
    }
  }, [id, sync, queryClient]);
}

/** Whether an error is the server's refusal because the person may not do this. */
export function isForbidden(error: unknown): boolean {
  return isNoviError(error) && error.code === "forbidden";
}

/** Whether an error says the thing asked for does not exist. */
export function isNotFound(error: unknown): boolean {
  return isNoviError(error) && error.code === "not-found";
}
