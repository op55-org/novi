import { agentAdminRoutes, agentAppAdminRoutes } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { apiKey } from "../../../api/index.ts";

/**
 * Reads both lists of the agents' page again: the registered apps, each with
 * how many people have it connected, and everyone's tokens and apps. What is
 * ended in one is counted in the other, so whatever ends something here
 * reads both.
 */
export function useReadListsAgain(): () => Promise<void> {
  const queryClient = useQueryClient();
  return async () => {
    await Promise.all(
      [agentAppAdminRoutes.list, agentAdminRoutes.tokens].map((route) =>
        queryClient.invalidateQueries({ queryKey: apiKey(route) }),
      ),
    );
  };
}
