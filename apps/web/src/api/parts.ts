import type { RouteContract, RouteInput, RouteResponse } from "@novi/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { call } from "./api.ts";
import type { CallArgs } from "./client.ts";
import { apiKey } from "./queries.ts";

/**
 * Lists the server gives a part at a time (`cursor` in, `nextCursor` out),
 * read as the person scrolls or searches. A part the server judged may hold
 * nothing while more remain; the next is then read at once, so a list
 * never says nothing was found while it has more. Kept under the route's
 * key, so invalidating the route covers every part.
 */

/** What a screen reads of a list in parts. */
export interface ListParts<T> {
  /** Every item of the parts read so far, in order. */
  items: T[];
  /** Whether more parts remain. */
  hasMore: boolean;
  /** Reads the next part, unless one is on its way. */
  loadMore: () => void;
  loadingMore: boolean;
  /** Nothing to show yet: the first part, or the parts after empty ones, are on their way. */
  isPending: boolean;
  /** Why the last part asked for could not be read; with no items, the list could not be. */
  error: Error | null;
  /** A part after the first could not be read: `loadMore` asks for it again. */
  moreFailed: boolean;
  refetch: () => void;
  /** The list is being read again from its first part (Retry). */
  refetching: boolean;
}

/**
 * The list a route gives for `input`, a part at a time. `itemsOf` picks the
 * items out of an answer. A list that changes `input` (a new search) starts
 * again from its first part.
 */
export function useListParts<R extends RouteContract, T>(
  contract: R,
  input: RouteInput<R>,
  itemsOf: (answer: RouteResponse<R>) => T[],
  options: { enabled?: boolean } = {},
): ListParts<T> {
  const query = useInfiniteQuery({
    queryKey: [...apiKey(contract, input), "parts"],
    queryFn: ({ pageParam, signal }) => {
      const query = {
        ...(input.query ?? {}),
        ...(pageParam === null ? {} : { cursor: pageParam }),
      };
      return call(contract, ...([{ ...input, query }, { signal }] as unknown as CallArgs<R>));
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last as { nextCursor: string | null }).nextCursor,
    enabled: options.enabled ?? true,
  });
  const pages = query.data?.pages;
  const items = useMemo(() => (pages ?? []).flatMap(itemsOf), [pages]);
  const last = pages?.at(-1);
  const lastEmpty = last !== undefined && itemsOf(last).length === 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage, isError, isFetchNextPageError } = query;
  useEffect(() => {
    if (lastEmpty && hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [lastEmpty, hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  return {
    items,
    hasMore: hasNextPage,
    loadMore: () => {
      if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
    },
    loadingMore: isFetchingNextPage,
    isPending: query.isPending || (items.length === 0 && hasNextPage && !isError),
    error: query.error,
    moreFailed: isFetchNextPageError,
    refetch: () => void query.refetch(),
    /** The list is being read again from its first part (Retry). */
    refetching: query.isFetching && !isFetchingNextPage,
  };
}
