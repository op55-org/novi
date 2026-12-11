import { authRoutes, type Me } from "@novi/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { call, meQuery } from "../../api/index.ts";
import type { Session } from "../../app/session.ts";

/** The page's session (see `app/session.ts`): who it holds things for. */
export function useSession(): Session {
  return useRouter().options.context.session;
}

/**
 * Records a newer answer for the person signed in here, such as the one a
 * password change gives with the session it starts. The same person: the
 * page keeps what it holds.
 */
export function rememberMe(queryClient: QueryClient, me: Me): void {
  queryClient.setQueryData(meQuery().queryKey, me);
}

/** The signed-in person's answer, kept up to date in this session's cache. */
export function useRememberMe(): (me: Me) => void {
  const queryClient = useQueryClient();
  return (me) => rememberMe(queryClient, me);
}

/**
 * Signs out of this browser, or everywhere, which revokes the person's
 * tokens for agents too unless `revokeTokens` is false. The page then
 * drops everything it held, every tab of this browser with it, and goes to
 * sign in.
 */
export function useSignOut(): (options?: {
  everywhere?: boolean;
  revokeTokens?: boolean;
}) => Promise<void> {
  const session = useSession();
  return async ({ everywhere = false, revokeTokens = true } = {}) => {
    if (everywhere) await call(authRoutes.signOutEverywhere, { body: { revokeTokens } });
    else await call(authRoutes.signOut);
    await session.signedOut();
  };
}
