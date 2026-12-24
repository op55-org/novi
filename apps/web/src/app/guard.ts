import { isNoviError } from "@novi/core";
import { redirect } from "@tanstack/react-router";
import { authStatusQuery, meQuery } from "../api/index.ts";
import { safeNext } from "../features/auth/next.ts";
import type { RouterContext } from "./router.tsx";

/**
 * The routing guard. `auth/status` decides between setup, sign-in, and the
 * app; the person is loaded before any page of the app renders, so pages
 * can rely on `useMe()`. The first answer names them, so a page's first
 * open asks once.
 */
export async function guardSignedIn(
  { queryClient, session }: RouterContext,
  href: string,
): Promise<void> {
  const status = await queryClient.ensureQueryData(authStatusQuery());
  if (status.setupRequired) throw redirect({ to: "/setup" });
  if (!status.signedIn) {
    session.foundNoOne();
    throw redirect({ to: "/auth/sign-in", search: { next: safeNext(href) } });
  }
  const { queryKey } = meQuery();
  if (status.me && queryClient.getQueryData(queryKey) === undefined) {
    // As old as the answer it came with.
    const updatedAt = queryClient.getQueryState(authStatusQuery().queryKey)?.dataUpdatedAt;
    queryClient.setQueryData(queryKey, status.me, updatedAt === undefined ? {} : { updatedAt });
  }
  try {
    await queryClient.ensureQueryData(meQuery());
  } catch (error) {
    // The session ended between the two answers; the session has heard and starts clean.
    if (isNoviError(error) && error.code === "unauthenticated") {
      throw redirect({ to: "/auth/sign-in", search: { next: safeNext(href) } });
    }
    throw error;
  }
}

/** Sends someone who is already signed in on to where they were going, and a new installation to setup. */
export async function guardSignedOut(
  { queryClient, session }: RouterContext,
  next: string | undefined,
): Promise<void> {
  const status = await queryClient.fetchQuery(authStatusQuery());
  if (status.setupRequired) throw redirect({ to: "/setup" });
  if (status.signedIn) throw redirect({ href: next ?? "/" });
  session.foundNoOne();
}
