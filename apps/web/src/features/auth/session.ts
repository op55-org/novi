import { type AuthStatus, authRoutes, type Me } from "@novi/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { authStatusQuery, call, meQuery } from "../../api/index.ts";

/** Records a sign-in: the person and the status, so the guard lets them in without asking again. */
export function rememberSignIn(queryClient: QueryClient, me: Me): void {
  queryClient.setQueryData(meQuery().queryKey, me);
  queryClient.setQueryData(authStatusQuery().queryKey, (status: AuthStatus | undefined) =>
    status ? { ...status, signedIn: true, setupRequired: false } : status,
  );
}

/**
 * Forgets everything cached for the person who was signed in, keeping only
 * the status (now signed out), so the next person sees nothing of theirs.
 */
export function forgetSession(queryClient: QueryClient): void {
  const status = queryClient.getQueryData(authStatusQuery().queryKey);
  queryClient.clear();
  if (status) queryClient.setQueryData(authStatusQuery().queryKey, { ...status, signedIn: false });
}

/**
 * Signs out of this browser, or everywhere, then goes to the sign-in page
 * and forgets what was cached. Leaving the page first keeps it from asking
 * for its data again without a session.
 */
export function useSignOut(): (options?: { everywhere?: boolean }) => Promise<void> {
  const queryClient = useQueryClient();
  const router = useRouter();
  return async ({ everywhere = false } = {}) => {
    await call(everywhere ? authRoutes.signOutEverywhere : authRoutes.signOut);
    await router.navigate({ to: "/auth/sign-in", search: {} });
    forgetSession(queryClient);
  };
}
