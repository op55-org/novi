import { metadataFrom, settingsRoutes, toRelationInfo } from "@novi/core";
import { newQuery, type OpeningSettings } from "@novi/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { apiQuery, failedReads, useTables } from "../../api/index.ts";
import { openedDraft, type QuestionDraft, type TableStart } from "./draft.ts";

/**
 * A question started from a table opens as the query library says
 * (`newQuery`): on all of it, or on a recent period of a large one. That
 * takes the table and the instance's settings, which are read first, so a
 * large table is never read whole because the page did not know yet.
 */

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
  const [table] = useTables(
    start
      ? [
          {
            datasourceId: start.datasourceId,
            schema: start.source.schema,
            table: start.source.table,
          },
        ]
      : [],
  );
  const settings = useQuery({ ...apiQuery(settingsRoutes.get), enabled: start !== undefined });
  const read = table?.data;
  const opening = settings.data;
  const draft = useMemo(() => {
    if (!start || read === undefined || !opening) return undefined;
    const metadata = metadataFrom(read === null ? [] : [toRelationInfo(read)]);
    return openedDraft(newQuery(start.datasourceId, start.source, { metadata, opening }));
  }, [start, read, opening]);
  return { draft, ...failedReads(draft ? [] : [table, settings]) };
}

/** Reads how tables open, for an edit that starts a question on another table. */
export function useReadOpeningSettings(): () => Promise<OpeningSettings> {
  const queryClient = useQueryClient();
  return useCallback(() => queryClient.fetchQuery(apiQuery(settingsRoutes.get)), [queryClient]);
}
