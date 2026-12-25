import {
  type FetchQueryOptions,
  hashKey,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";

/**
 * Reading what a page shows while the page's code is on its way. A page
 * whose code is loaded when it is first opened would ask for its dashboard
 * or its question only once that code runs: a trip to the server spent
 * waiting for the other. Its route starts the read instead, under the
 * entry the page itself reads, so the page finds it on its way or there.
 */

/** What a route's `loader` is given, as far as reading ahead goes. */
interface Opening {
  context: { queryClient: QueryClient };
  /** `stay` for another of the same page's things too, and when its loader runs again. */
  cause: "preload" | "enter" | "stay";
}

/** What each cache reads for a page whose code is on its way. */
const ahead = new WeakMap<QueryClient, QueryKey>();

/** The entry each cache's page was last entered for (`askOnEntering`). */
const entered = new WeakMap<QueryClient, string>();

/**
 * Starts reading `query` for a page being opened; for a route's `loader`.
 * A link that is only pointed at loads the page's code and reads nothing:
 * opening a dashboard or a question is recorded as the person's.
 */
export function readAhead<T>({ context, cause }: Opening, query: FetchQueryOptions<T>): void {
  if (cause === "enter") start(context.queryClient, query);
}

/**
 * Asks for what a page is opened for, whatever is held of it; for the
 * `loader` of a page whose thing other pages read beside their own. What
 * they read, or are still reading, was let out before the page was opened,
 * and opened nothing: it is dropped, and the page shows the answer to its
 * own request alone, which is also what records the thing as opened.
 */
export function askOnEntering<T>({ context, cause }: Opening, query: FetchQueryOptions<T>): void {
  if (cause === "preload") return;
  const { queryClient } = context;
  const { queryKey } = query;
  const thing = hashKey(queryKey);
  // Already open: its address changed, not what it is of.
  if (cause === "stay" && entered.get(queryClient) === thing) return;
  entered.set(queryClient, thing);
  queryClient.getQueryCache().find({ queryKey })?.reset();
  start(queryClient, query);
}

function start<T>(queryClient: QueryClient, query: FetchQueryOptions<T>): void {
  const { queryKey } = query;
  ahead.set(queryClient, queryKey);
  void queryClient.prefetchQuery(query).finally(() => {
    if (ahead.get(queryClient) === queryKey) ahead.delete(queryClient);
  });
}

/** Stops what is read for a page left before its code came; a page that came keeps its own read. */
export function stopReadingAhead(queryClient: QueryClient): void {
  const queryKey = ahead.get(queryClient);
  if (queryKey === undefined) return;
  ahead.delete(queryClient);
  void queryClient.cancelQueries({ queryKey, exact: true, type: "inactive" });
}
