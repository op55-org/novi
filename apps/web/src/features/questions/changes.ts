import { type ChangedQuestion, type Question, questionRoutes } from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { apiKey } from "../../api/index.ts";

/**
 * What a change to a question answered with. A person who may change a
 * question but no longer see its data (their access changed since the page
 * read it) is answered with its outline, without its query: the page then
 * reads the question again and shows what that read says, instead of
 * taking the outline for the question.
 */
export function takeChangedQuestion(
  queryClient: QueryClient,
  answer: ChangedQuestion,
): Question | null {
  const key = apiKey(questionRoutes.get, { params: { id: answer.id } });
  if ("outline" in answer) {
    void queryClient.invalidateQueries({ queryKey: key });
    return null;
  }
  // A read begun before the change would put the version it found over this one.
  void queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData(key, answer);
  return answer;
}
