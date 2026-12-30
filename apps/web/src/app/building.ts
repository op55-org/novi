import { metadataRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "../api/index.ts";

/** Whether there is any data the person may build a question on, as the server says it. */
export const anyToAskQuery = () => apiQuery(metadataRoutes.anyToAsk);

/**
 * Whether a new question is offered: to everyone but those the server says
 * have no data to ask of. While that is not known it is offered, and so it
 * is once the latest reading failed, whatever an earlier one said: the
 * builder's own page says what is wrong.
 */
export function useOffersQuestion(): boolean {
  const { data, isError, failureCount } = useQuery(anyToAskQuery());
  return isError || failureCount > 0 || (data?.any ?? true);
}
