import {
  type MetadataProvider,
  metadataFrom,
  type Source,
  settingsRoutes,
  toRelationInfo,
} from "@novi/core";
import { newQuery, type OpeningSettings } from "@novi/query";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { apiQuery, fetchTables } from "../../api/index.ts";
import { openedDraft, type QuestionDraft, type TableStart } from "./draft.ts";

/**
 * A question started from a table opens as the query library says
 * (`newQuery`): on all of it, or on a recent period of a large one. That
 * takes the table and the instance's settings, both as they are now: what
 * the page holds from before may be of a table that has grown large since,
 * and would open it whole. So both are read for each opening, and where
 * either cannot be, nothing opens.
 */

/** What decides how a question on a table opens. */
export interface OpeningRead {
  /** Knows the table, where it is there for the person. */
  metadata: Pick<MetadataProvider, "table">;
  opening: OpeningSettings;
}

/** Reads the table and the settings from the server, whatever the page holds of them. */
export async function readOpening(
  queryClient: QueryClient,
  datasourceId: string,
  source: Extract<Source, { type: "table" }>,
  signal?: AbortSignal,
): Promise<OpeningRead> {
  const address = { datasourceId, schema: source.schema, table: source.table };
  const [tables, opening] = await Promise.all([
    fetchTables(queryClient, [address], signal, { current: true }),
    queryClient.fetchQuery({ ...apiQuery(settingsRoutes.get), staleTime: 0 }),
  ]);
  const held = tables.flatMap((table) => (table ? [toRelationInfo(table)] : []));
  return { metadata: metadataFrom(held), opening };
}

/** A start as far as it has opened. */
export interface Opening {
  /** The question it opens as; undefined until what decides it is read. */
  draft: QuestionDraft | undefined;
  /** Why what decides it could not be read; null while it is being read. */
  error: unknown;
  retry: () => void;
}

/**
 * Opens a new question on a table; nothing without one. A table that is
 * not there for the person opens too: the editor says what is wrong.
 */
export function useOpening(start: TableStart | undefined): Opening {
  const queryClient = useQueryClient();
  // Each page opens its own, and keeps none once it has: an opening is never another's.
  const page = useId();
  const read = useQuery({
    queryKey: ["question-opening", page, start ?? null],
    queryFn: async ({ signal }) => {
      if (!start) return null;
      const { datasourceId, source } = start;
      const known = await readOpening(queryClient, datasourceId, source, signal);
      return openedDraft(newQuery(datasourceId, source, known));
    },
    enabled: start !== undefined,
    // Fixed once read. The reads it makes try again themselves before they fail.
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: false,
  });
  return {
    draft: read.data ?? undefined,
    error: read.isFetching ? null : read.error,
    retry: () => void read.refetch({ cancelRefetch: false }),
  };
}
