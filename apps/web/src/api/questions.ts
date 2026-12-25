import {
  NoviError,
  QUESTIONS_PER_READ,
  type Question,
  questionRoutes,
  spelledId,
} from "@novi/core";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { apiKey, call } from "./api.ts";
import { GatheredReads } from "./gather.ts";

/**
 * Saved questions, for a screen that reads them beside what it was opened
 * at: a dashboard's cards, what a question is built on, one just chosen.
 * Each keeps the entry reading it alone has (`apiQuery(questionRoutes.get,
 * …)`), with its own answer or its own refusal, and those asked for at one
 * moment are read in one request of at most `QUESTIONS_PER_READ`.
 */

/** Query options for one question's entry, read with the questions asked for at the same moment. */
export function questionQuery(queryClient: QueryClient, id: string) {
  return queryOptions<Question>({
    queryKey: apiKey(questionRoutes.get, { params: { id } }),
    // The answer names each question by its id as the server spells it.
    queryFn: ({ signal }) => readsOf(queryClient).read(spelledId(id), signal),
  });
}

/** Each cache's reads, so tests and pages with caches of their own read apart. */
const reads = new WeakMap<QueryClient, GatheredReads<string, Question>>();

function readsOf(queryClient: QueryClient): GatheredReads<string, Question> {
  let found = reads.get(queryClient);
  if (!found) {
    found = new GatheredReads({ most: QUESTIONS_PER_READ, keyOf: (id) => id, ask });
    reads.set(queryClient, found);
  }
  return found;
}

async function ask(ids: string[], signal: AbortSignal): Promise<(id: string) => Question> {
  const answer = await call(questionRoutes.read, { body: { ids } }, { signal });
  const byId = new Map(
    answer.questions.map((read) => ["question" in read ? read.question.id : read.id, read]),
  );
  return (id) => {
    const read = byId.get(id);
    if (read && "question" in read) return read.question;
    const { code, message, details } = read?.error ?? {
      code: "internal" as const,
      message: "Novi's server left a question out of its answer. Reload the page.",
    };
    throw new NoviError(code, message, details === undefined ? undefined : { details });
  };
}
