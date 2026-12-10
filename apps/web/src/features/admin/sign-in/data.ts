import { signInProviderRoutes, signInSettingsRoutes } from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { apiKey, apiQuery } from "../../../api/index.ts";

/** Server state of the sign-in screens: the queries they read, and what a change marks stale. */

/** The kinds of provider this server can use, with their forms. */
export const providerKindsQuery = () => ({
  ...apiQuery(signInProviderRoutes.kinds),
  staleTime: 300_000,
});

/** Every sign-in provider. */
export const providersQuery = () => apiQuery(signInProviderRoutes.list);

/** One provider, without its secrets. */
export const providerQuery = (id: string) => apiQuery(signInProviderRoutes.get, { params: { id } });

/**
 * What turning a provider off or deleting it would do now: read afresh
 * each time its confirmation opens, never from an earlier answer.
 */
export const providerImpactQuery = (id: string) => ({
  ...apiQuery(signInProviderRoutes.impact, { params: { id } }),
  staleTime: 0,
  gcTime: 0,
});

/** Whether single sign-on is required, and who could not sign in were it. */
export const signInSettingsQuery = () => apiQuery(signInSettingsRoutes.get);

/**
 * Marks what a change to providers touches stale: the providers, the
 * requirement (who could not sign in), and the kinds (the next free
 * address).
 */
export function invalidateSignIn(queryClient: QueryClient): Promise<void> {
  return Promise.all(
    [
      signInProviderRoutes.list,
      signInProviderRoutes.get,
      signInProviderRoutes.kinds,
      signInSettingsRoutes.get,
    ].map((contract) => queryClient.invalidateQueries({ queryKey: apiKey(contract) })),
  ).then(() => undefined);
}
