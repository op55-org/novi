import type { RouteContract, RouteInput, RouteResponse } from "@novi/core";
import { useInfiniteQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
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

/**
 * Several lists of one route, each read a part at a time as `useListParts`
 * reads one, where how many lists there are changes: the saved questions
 * of each data source a picker lists, say. Each part is a query of its
 * own, under its list's key and the cursor it starts at, asked for once the
 * part before it has said where it starts. A list whose input changes (a
 * new search) starts again from its first part.
 */
export function useListsParts<R extends RouteContract, T>(
  contract: R,
  inputs: readonly RouteInput<R>[],
  itemsOf: (answer: RouteResponse<R>) => T[],
  options: { enabled?: boolean } = {},
): ListParts<T>[] {
  const client = useQueryClient();
  const enabled = options.enabled ?? true;
  // How many parts of each list are wanted, by the list's key: one when it is not here.
  const [wanted, setWanted] = useState<ReadonlyMap<string, number>>(() => new Map());
  const plans = inputs.map((input) => {
    const key = [...apiKey(contract, input), "part"];
    const id = JSON.stringify(key);
    const cursors: (string | null)[] = [null];
    const count = wanted.get(id) ?? 1;
    while (cursors.length < count) {
      const before = client.getQueryData<{ nextCursor: string | null }>([...key, cursors.at(-1)]);
      if (!before?.nextCursor) break;
      cursors.push(before.nextCursor);
    }
    return { input, key, id, cursors };
  });
  const results = useQueries({
    queries: plans.flatMap((plan) =>
      plan.cursors.map((cursor) => ({
        queryKey: [...plan.key, cursor],
        queryFn: ({ signal }: { signal: AbortSignal }) => {
          const query = { ...(plan.input.query ?? {}), ...(cursor === null ? {} : { cursor }) };
          return call(
            contract,
            ...([{ ...plan.input, query }, { signal }] as unknown as CallArgs<R>),
          ) as Promise<RouteResponse<R>>;
        },
        enabled,
      })),
    ),
  });
  /** Wants `count` parts of the list `id`, forgetting lists no longer read. */
  const want = (more: ReadonlyMap<string, number>) =>
    setWanted((current) => {
      const next = new Map<string, number>();
      for (const plan of plans) {
        const count = more.get(plan.id) ?? current.get(plan.id);
        if (count !== undefined) next.set(plan.id, count);
      }
      return next;
    });

  let offset = 0;
  const read = plans.map((plan) => {
    const parts = results.slice(offset, offset + plan.cursors.length);
    offset += plan.cursors.length;
    const answers: RouteResponse<R>[] = [];
    for (const part of parts) {
      if (part.data === undefined) break;
      answers.push(part.data);
    }
    const last = answers.at(-1);
    const hasMore =
      last !== undefined && (last as { nextCursor: string | null }).nextCursor !== null;
    // The part after the last one read: on its way, failed, or not asked for yet.
    const next = parts[answers.length];
    const items = answers.flatMap(itemsOf);
    const error = parts.find((part) => part.isError)?.error ?? null;
    const loadingMore = answers.length > 0 && next?.fetchStatus === "fetching";
    const list: ListParts<T> = {
      items,
      hasMore,
      loadMore: () => {
        if (!hasMore || loadingMore) return;
        if (next) {
          if (next.isError) void next.refetch();
          return;
        }
        want(new Map([[plan.id, answers.length + 1]]));
      },
      loadingMore,
      isPending:
        parts[0] === undefined ||
        parts[0].isPending ||
        (items.length === 0 && hasMore && error === null),
      error,
      moreFailed: answers.length > 0 && next?.isError === true,
      refetch: () => {
        for (const part of parts) void part.refetch();
      },
      refetching: parts.some((part) => part.fetchStatus === "fetching") && !loadingMore,
    };
    // A part that held nothing while more remain: the next is read at once.
    const empty = last !== undefined && itemsOf(last).length === 0;
    const advance = empty && hasMore && next === undefined ? answers.length + 1 : undefined;
    return { id: plan.id, list, advance };
  });
  const advancing = JSON.stringify(
    read.flatMap((each) => (each.advance === undefined ? [] : [[each.id, each.advance]])),
  );
  useEffect(() => {
    const counts = JSON.parse(advancing) as [string, number][];
    if (counts.length > 0) want(new Map(counts));
  }, [advancing]);
  return read.map((each) => each.list);
}
