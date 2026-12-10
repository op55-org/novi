import {
  type MetadataProvider,
  metadataRoutes,
  type Question,
  questionRoutes,
  type SourceQuestion,
} from "@novi/core";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { apiQuery } from "../../api/index.ts";

/**
 * Saved questions as data beside tables: the ones a person may build on,
 * as the server lists them for each data source, and a question's columns
 * read before an edit names it, so the edit is checked against them.
 */

/** How many a list reads at first; typing asks the server for the rest by name. */
const FIRST_PART = 100;

/** What a list of saved questions holds for each data source. */
export interface SavedQuestionLists {
  bySource: ReadonlyMap<string, readonly SourceQuestion[]>;
  /** Some list is still on its way. */
  pending: boolean;
  /** Some list could not be read. */
  failed: boolean;
  retry: () => void;
}

/**
 * The saved questions of each data source the person may build on, those
 * whose names hold `search` when it is not empty, the first part of each.
 */
export function useSavedQuestions(
  datasourceIds: readonly string[],
  search: string,
): SavedQuestionLists {
  const q = search.trim();
  const lists = useQueries({
    queries: datasourceIds.map((id) =>
      apiQuery(metadataRoutes.questions, {
        params: { id },
        query: { limit: FIRST_PART, ...(q === "" ? {} : { q: q.slice(0, 200) }) },
      }),
    ),
  });
  const bySource = new Map<string, SourceQuestion[]>();
  datasourceIds.forEach((id, index) => {
    const answer = lists[index]?.data;
    if (answer) bySource.set(id, answer.questions);
  });
  return {
    bySource,
    pending: lists.some((list) => list.isPending),
    failed: lists.some((list) => list.isError),
    retry: () => {
      for (const list of lists) if (list.isError) void list.refetch();
    },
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
    question: (id) =>
      id === question.id
        ? { name: question.name, columns: question.resultColumns }
        : provider.question(id),
  };
}
