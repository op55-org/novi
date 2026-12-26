import { isNoviError } from "@novi/core";
import { redirect } from "@tanstack/react-router";
import { authStatusQuery, meQuery } from "../api/index.ts";
import { arrive } from "../features/auth/arrival.ts";
import { safeNext } from "../features/auth/next.ts";
import type { RouterContext } from "./router.tsx";

/**
 * The routing guard. `auth/status` decides between setup, sign-in, and the
 * app; where it says that a provider names who the page's requests are
 * from, the page goes on as them by itself (`arrive`). The person is loaded
 * before any page of the app renders, so pages can rely on `useMe()`. The
 * answer names whoever is signed in, so a page's first open asks once.
 */
export async function guardSignedIn(
  { queryClient, session }: RouterContext,
  href: string,
): Promise<void> {
  const asked = await queryClient.ensureQueryData(authStatusQuery());
  if (asked.setupRequired) throw redirect({ to: "/setup" });
  const status = await arrive(queryClient, asked);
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
  const asked = await queryClient.fetchQuery(authStatusQuery());
  if (asked.setupRequired) throw redirect({ to: "/setup" });
  const status = await arrive(queryClient, asked);
  if (status.signedIn) {
    // Asked before leaving: a session another request does not carry (a proxy that says who is
    // signed in on some requests only) would come back here, and leave again, without end.
    try {
      await queryClient.ensureQueryData(meQuery());
    } catch (error) {
      if (isNoviError(error) && error.code === "unauthenticated") return session.foundNoOne();
      throw error;
    }
    throw redirect({ href: next ?? "/" });
  }
  session.foundNoOne();
}
