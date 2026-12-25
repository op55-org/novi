import {
  type MetadataProvider,
  metadataFrom,
  type Source,
  settingsRoutes,
  type TableMetadata,
  toRelationInfo,
} from "@novi/core";
import { newQuery, type OpeningSettings } from "@novi/query";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useRef } from "react";
import { apiQuery, askTable, call, holdAsked } from "../../api/index.ts";
import type { KeptWork } from "../../app/keep.ts";
import {
  type DraftRead,
  namesStart,
  openedDraft,
  type QuestionDraft,
  readDraftAddress,
  type TableStart,
} from "./draft.ts";

/**
 * A question started from a table opens as the query library says
 * (`newQuery`): on all of it, or on a recent period of a large one. That
 * takes the table and the instance's settings, both as they are now: an
 * answer from before may be of a table that has grown large since, and
 * would open it whole. So each attempt at an opening asks for both itself,
 * opens by that pair, and where either cannot be read opens nothing.
 */

/** What decides how a question on a table opens: one attempt's two answers. */
export interface OpeningRead {
  /** The table; none where it is not there for the person. */
  tables: TableMetadata[];
  opening: OpeningSettings;
}

/**
 * Asks the server for the table and the settings: never an answer the page
 * holds, nor one on its way since before. When one of the two fails, or
 * `signal` ends, the other is stopped and disowned. The pair is then what
 * the page holds as well, so what it says next is of the same table.
 */
export async function readOpening(
  queryClient: QueryClient,
  datasourceId: string,
  source: Extract<Source, { type: "table" }>,
  signal?: AbortSignal,
): Promise<OpeningRead> {
  const address = { datasourceId, schema: source.schema, table: source.table };
  const attempt = new AbortController();
  const asked = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;
  try {
    const [table, opening] = await Promise.all([
      askTable(address, asked),
      call(settingsRoutes.get, undefined, { signal: asked }),
    ]);
    asked.throwIfAborted();
    holdAsked(queryClient, address, table);
    const settings = apiQuery(settingsRoutes.get).queryKey;
    void queryClient.cancelQueries({ queryKey: settings, exact: true });
    queryClient.setQueryData(settings, opening);
    return { tables: table ? [table] : [], opening };
  } catch (error) {
    attempt.abort(error);
    throw error;
  }
}

/** The metadata an opening's table is known by. */
const metadataOf = ({ tables }: OpeningRead): Pick<MetadataProvider, "table"> =>
  metadataFrom(tables.map(toRelationInfo));

/**
 * What names an address on the page: its `q`, and for a new question on a
 * table the entry of the browser's history it stands in as well. Two
 * questions started from one table have the same `q`, and each is its own:
 * it opens by what is so when it is started, and going back or forward to
 * its entry finds it as it opened.
 */
export function usePlace(keep: KeptWork, q: string | undefined): string | undefined {
  // The router knows the next address a moment before the page is given it: an entry is this
  // address's only while the router is at it.
  const entry = useRouterState({
    select: ({ location }) =>
      (location.search as { q?: unknown }).q === q ? location.state.__TSR_key : undefined,
  });
  const held = useRef<{ q: string; place: string } | undefined>(undefined);
  if (q === undefined || !namesStart(q)) return q;
  if (entry !== undefined || held.current?.q !== q) {
    held.current = { q, place: [q, keep.scope(), entry ?? ""].join(" ") };
  }
  return held.current.place;
}

/**
 * The questions started from tables in this tab, as each opened, by its
 * place. In memory alone: a page loaded again starts them again. A place
 * names the session it is of, so no one is shown another's.
 */
const opened = new WeakMap<KeptWork, Map<string, QuestionDraft>>();

/** Keeps the question a start opened as, for as long as the app stays loaded. */
export function keepOpened(keep: KeptWork, place: string, draft: QuestionDraft): void {
  const starts = opened.get(keep) ?? new Map<string, QuestionDraft>();
  opened.set(keep, starts.set(place, draft));
}

/** The question the start at a place opened as; undefined for one that has not, and for no start. */
export const openedAt = (keep: KeptWork, place: string): QuestionDraft | undefined =>
  opened.get(keep)?.get(place);

/** What a place names: a start that has opened, as the question it opened as. */
export function readPlace(keep: KeptWork, place: string): DraftRead {
  const draft = openedAt(keep, place);
  if (draft) return { kind: "draft", draft };
  return readDraftAddress(keep, place.split(" ", 1)[0] ?? "");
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
 * Opens the new question on a table at `place`; nothing without one. A
 * table that is not there for the person opens too: the editor says what is
 * wrong.
 */
export function useOpening(start: TableStart | undefined, place: string | undefined): Opening {
  const queryClient = useQueryClient();
  const read = useQuery({
    // An opening is its place's alone, and is kept with it once it is read (`keepOpened`).
    queryKey: ["question-opening", start && place ? place : null],
    queryFn: async ({ signal }) => {
      if (!start) return null;
      const { datasourceId, source } = start;
      const known = await readOpening(queryClient, datasourceId, source, signal);
      const { opening } = known;
      return openedDraft(newQuery(datasourceId, source, { metadata: metadataOf(known), opening }));
    },
    enabled: start !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
  return {
    draft: read.data ?? undefined,
    error: read.isFetching ? null : read.error,
    retry: () => void read.refetch({ cancelRefetch: false }),
  };
}
