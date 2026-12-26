import { CONNECT_PATH, isNoviError } from "@novi/core";
import { redirect } from "@tanstack/react-router";
import { authStatusQuery, meQuery } from "../api/index.ts";
import { arrive } from "../features/auth/arrival.ts";
import { loadPage } from "../features/auth/away.ts";
import { safeNext } from "../features/auth/next.ts";
import type { RouterContext } from "./router.tsx";

/**
 * The pages drawn in a document the browser loaded at `CONNECT_PATH`: the
 * question an app asks, and signing in to answer it.
 */
const IN_AN_APPS_WINDOW: ReadonlySet<string> = new Set([CONNECT_PATH, "/auth/sign-in"]);

/**
 * Keeps the rest of the app out of a document loaded at `CONNECT_PATH`. The
 * server lets whoever opened that window keep a hold of it, for as long as
 * the document lives (`Cross-Origin-Opener-Policy`, `http/security.ts`), so
 * an app hears its person's answer. Any other page is therefore opened as a
 * document of its own, which the server parts from the window's opener, and
 * nothing of it is loaded or drawn here.
 */
export function guardDocument(
  { loadedAt }: Pick<RouterContext, "loadedAt">,
  to: { pathname: string; href: string },
  preload: boolean,
): undefined | Promise<undefined> {
  if (loadedAt !== CONNECT_PATH || IN_AN_APPS_WINDOW.has(to.pathname)) return undefined;
  if (!preload) loadPage(to.href);
  // Never answered: the page stays as it is until the browser has left it.
  return new Promise(() => {});
}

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
