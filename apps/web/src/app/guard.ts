import { isNoviError } from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { authStatusQuery, meQuery } from "../api/index.ts";
import { safeNext } from "../features/auth/next.ts";
import { forgetSession } from "../features/auth/session.ts";

/**
 * The routing guard. `auth/status` decides between setup, sign-in, and the
 * app; the person is loaded before any page of the app renders, so pages
 * can rely on `useMe()`.
 */
export async function guardSignedIn(queryClient: QueryClient, href: string): Promise<void> {
  const status = await queryClient.ensureQueryData(authStatusQuery());
  if (status.setupRequired) throw redirect({ to: "/setup" });
  if (!status.signedIn) throw redirect({ to: "/auth/sign-in", search: { next: safeNext(href) } });
  try {
    await queryClient.ensureQueryData(meQuery());
  } catch (error) {
    if (isNoviError(error) && error.code === "unauthenticated") {
      forgetSession(queryClient);
      throw redirect({ to: "/auth/sign-in", search: { next: safeNext(href) } });
    }
    throw error;
  }
}

/** Sends someone who is already signed in on to where they were going, and a new installation to setup. */
export async function guardSignedOut(
  queryClient: QueryClient,
  next: string | undefined,
): Promise<void> {
  const status = await queryClient.fetchQuery(authStatusQuery());
  if (status.setupRequired) throw redirect({ to: "/setup" });
  if (status.signedIn) throw redirect({ href: next ?? "/" });
}
