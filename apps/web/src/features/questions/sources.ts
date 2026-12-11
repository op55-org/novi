import {
  type MetadataProvider,
  metadataRoutes,
  type Question,
  questionRoutes,
  type SourceQuestion,
} from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { apiQuery, useListsParts } from "../../api/index.ts";
import { questionInfo } from "./metadata.ts";

/**
 * Saved questions as data beside tables: the ones a person may build on,
 * as the server lists them for each data source, and a question's columns
 * read before an edit names it, so the edit is checked against them.
 */

/** How many saved questions a part of a list holds. */
const PART = 50;

/** What the lists of saved questions hold for each data source, read a part at a time. */
export interface SavedQuestionLists {
  /** The questions of each data source read so far, in the server's order (by name). */
  bySource: ReadonlyMap<string, readonly SourceQuestion[]>;
  /** Some list's first part is still on its way. */
  pending: boolean;
  /** Some list could not be read at all. */
  failed: boolean;
  /** Reads again the lists that could not be read. */
  retry: () => void;
  /** Whether some list has more parts. */
  hasMore: boolean;
  /**
   * Reads the next part of the first list that has more, so the lists,
   * shown one after another, fill in the order they are shown.
   */
  loadMore: () => void;
  loadingMore: boolean;
  /** The next part of the list being read could not be: `loadMore` asks again. */
  moreFailed: boolean;
}

/**
 * The saved questions of each data source the person may build on, those
 * whose names or descriptions hold `search` when it is not empty, a part
 * at a time: the first part of each, more as the person scrolls.
 */
export function useSavedQuestions(
  datasourceIds: readonly string[],
  search: string,
): SavedQuestionLists {
  const q = search.trim().slice(0, 200);
  const lists = useListsParts(
    metadataRoutes.questions,
    datasourceIds.map((id) => ({
      params: { id },
      query: { limit: PART, ...(q === "" ? {} : { q }) },
    })),
    (answer) => answer.questions,
  );
  const bySource = new Map<string, readonly SourceQuestion[]>();
  datasourceIds.forEach((id, index) => {
    const list = lists[index];
    if (list) bySource.set(id, list.items);
  });
  const growing = lists.find((list) => list.hasMore);
  return {
    bySource,
    pending: lists.some((list) => list.isPending),
    failed: lists.some((list) => list.error !== null && list.items.length === 0),
    retry: () => {
      for (const list of lists) if (list.error !== null && list.items.length === 0) list.refetch();
    },
    hasMore: growing !== undefined,
    loadMore: () => growing?.loadMore(),
    loadingMore: growing?.loadingMore ?? false,
    moreFailed: growing?.moreFailed ?? false,
  };
}

/** `value`, once it has stopped changing for `delay` milliseconds. */
export function useSettled<T>(value: T, delay = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/**
 * Reads a saved question, as the page's metadata will (the same cache), so
 * an edit that makes the question read it is checked against its columns.
 */
export function useReadQuestion(): (id: string) => Promise<Question> {
  const queryClient = useQueryClient();
  return useCallback(
    (id: string) => queryClient.fetchQuery(apiQuery(questionRoutes.get, { params: { id } })),
    [queryClient],
  );
}

/** `provider`, knowing `question` too. */
export function withQuestion(provider: MetadataProvider, question: Question): MetadataProvider {
  return {
    table: (ref) => provider.table(ref),
    question: (id) => (id === question.id ? questionInfo(question) : provider.question(id)),
    source: (id) => provider.source?.(id),
  };
}
