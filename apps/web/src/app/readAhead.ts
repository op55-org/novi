import type { FetchQueryOptions, QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * Reading what a page shows while the page's code is on its way. A page
 * whose code is loaded when it is first opened would ask for its dashboard
 * or its question only once that code runs: a trip to the server spent
 * waiting for the other. Its route starts the read instead, under the
 * entry the page itself reads, so the page finds it on its way or there.
 */

/** What each cache reads for a page whose code is on its way. */
const ahead = new WeakMap<QueryClient, QueryKey>();

/**
 * Starts reading `query` for a page being opened; for a route's `loader`.
 * A link that is only pointed at loads the page's code and reads nothing:
 * opening a dashboard or a question is recorded as the person's.
 */
export function readAhead<T>(
  {
    context,
    cause,
  }: { context: { queryClient: QueryClient }; cause: "preload" | "enter" | "stay" },
  query: FetchQueryOptions<T>,
): void {
  if (cause !== "enter") return;
  const { queryClient } = context;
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
