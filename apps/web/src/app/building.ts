import { datasourceRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "../api/index.ts";
import { buildsQuestions } from "../features/questions/start.ts";

/**
 * Whether the person has data to build a question on, as the list of data
 * sources the server gives them says: a new question is offered only then.
 * Undefined until the list is read; false when it cannot be.
 */
export function useCanBuildQuestions(): boolean | undefined {
  const list = useQuery(apiQuery(datasourceRoutes.list));
  if (list.isPending) return undefined;
  return list.data?.datasources.some(buildsQuestions) ?? false;
}
