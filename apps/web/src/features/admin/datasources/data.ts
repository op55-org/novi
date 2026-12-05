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
import { apiKey, apiQuery } from "../../../api/index.ts";

/**
 * Server state of the data source screens: the queries they read, how a
 * page follows a sync while it runs, and what to mark stale after a change.
 */

/** How often a page asks where a sync stands while one is waiting or running, in milliseconds. */
export const SYNC_POLL_MS = 2000;

/** Whether a sync is waiting or running, so a page showing it should keep asking. */
export function isSyncing(sync: SyncState | undefined): boolean {
  return sync?.status === "pending" || sync?.status === "running";
}

/** The engines this server offers, with their forms. */
export const enginesQuery = () => ({ ...apiQuery(datasourceRoutes.engines), staleTime: 300_000 });

/** Every data source, followed while any of them is syncing. */
export const datasourcesQuery = () => ({
  ...apiQuery(datasourceRoutes.list),
  refetchInterval: (query: {
    state: { data?: { datasources: DatasourceSummary[] } | undefined };
  }) =>
    query.state.data?.datasources.some((source) => isSyncing(source.sync)) ? SYNC_POLL_MS : false,
});

/** One data source as administrators see it, followed while it syncs. */
export const datasourceQuery = (id: string) => ({
  ...apiQuery(datasourceRoutes.get, { params: { id } }),
  refetchInterval: (query: { state: { data?: DatasourceDetail | undefined } }) =>
    isSyncing(query.state.data?.sync) ? SYNC_POLL_MS : false,
});

/** A source's tables and fields. */
export const tablesQuery = (id: string) => apiQuery(metadataRoutes.tables, { params: { id } });

/** Marks everything about data sources stale: the list, each source, and their tables. */
export function invalidateDatasources(queryClient: QueryClient): Promise<void> {
  return Promise.all(
    [datasourceRoutes.list, datasourceRoutes.get, metadataRoutes.tables].map((contract) =>
      queryClient.invalidateQueries({ queryKey: apiKey(contract) }),
    ),
  ).then(() => undefined);
}

/**
 * When a sync this page watched ends, marks the source's tables and the
 * list stale, so what sync found shows without a reload.
 */
export function useSyncEnd(id: string | undefined, sync: SyncState | undefined): void {
  const queryClient = useQueryClient();
  const was = useRef(sync?.status);
  useEffect(() => {
    const before = was.current;
    was.current = sync?.status;
    if (id === undefined || sync === undefined) return;
    if ((before === "pending" || before === "running") && !isSyncing(sync)) {
      void queryClient.invalidateQueries({ queryKey: apiKey(datasourceRoutes.list) });
      void queryClient.invalidateQueries({
        queryKey: apiKey(metadataRoutes.tables, { params: { id } }),
      });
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
