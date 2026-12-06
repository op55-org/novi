import { groupRoutes, isNoviError, type UserDetail, userRoutes } from "@novi/core";
import { type QueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { apiKey, apiQuery, call } from "../../../api/index.ts";

/**
 * Server state of the people and groups screens: the queries they read and
 * what to mark stale after a change. Memberships are read and changed in
 * `memberships.ts`.
 */

/** People asked for at a time. */
export const PEOPLE_PAGE = 50;

/** One part of the list of people. */
export interface PeoplePage {
  users: UserDetail[];
  /** Where the next part starts; null at the end. */
  nextCursor: string | null;
  /** How many people match, when the server says. */
  total: number | undefined;
}

/**
 * One part of the people matching `search` (a name, an email, or a group's
 * name), from `cursor`, as the server reads it.
 */
async function fetchPeoplePage(
  search: string,
  cursor: string | null,
  signal: AbortSignal,
): Promise<PeoplePage> {
  const part = await call(
    userRoutes.list,
    {
      query: {
        limit: PEOPLE_PAGE,
        ...(search === "" ? {} : { q: search }),
        ...(cursor === null ? {} : { cursor }),
      },
    },
    { signal },
  );
  return { users: part.users, nextCursor: part.nextCursor, total: part.total };
}

/** What `usePeople` gives a screen. */
export interface PeopleList {
  people: UserDetail[];
  total: number | undefined;
  hasMore: boolean;
  loadMore: () => void;
  loadingMore: boolean;
  isPending: boolean;
  error: Error | null;
  refetch: () => void;
  refetching: boolean;
}

/**
 * The people matching a search, a part at a time: the one way the screens
 * read the list. `loadMore` asks for the next part, as the list scrolls.
 */
export function usePeople(search: string): PeopleList {
  const term = search.trim();
  const query = useInfiniteQuery({
    queryKey: [...apiKey(userRoutes.list), "parts", term.toLocaleLowerCase()],
    queryFn: ({ pageParam, signal }) => fetchPeoplePage(term, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: (previous) => previous,
  });
  return {
    people: query.data?.pages.flatMap((page) => page.users) ?? [],
    total: query.data?.pages[0]?.total,
    hasMore: query.hasNextPage,
    loadMore: () => {
      if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
    },
    loadingMore: query.isFetchingNextPage,
    isPending: query.isPending,
    error: query.error,
    refetch: () => void query.refetch(),
    refetching: query.isRefetching && !query.isFetchingNextPage,
  };
}

/** One person. */
export const personQuery = (id: string) => apiQuery(userRoutes.get, { params: { id } });

/** Every group, the built-in ones first. */
export const groupsQuery = () => apiQuery(groupRoutes.list);

/** Marks everything about people and groups stale: lists, people, groups, and members. */
export function invalidatePeople(queryClient: QueryClient): Promise<void> {
  return Promise.all(
    [userRoutes.list, userRoutes.get, groupRoutes.list, groupRoutes.members].map((contract) =>
      queryClient.invalidateQueries({ queryKey: apiKey(contract) }),
    ),
  ).then(() => undefined);
}

/** A value that follows `value` once it has stopped changing for `ms`, for searches as typed. */
export function useSettled<T>(value: T, ms = 150): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** Whether an error is the server's refusal because the person may not do this. */
export function isForbidden(error: unknown): boolean {
  return isNoviError(error) && error.code === "forbidden";
}

/** Whether an error says the thing asked for does not exist. */
export function isNotFound(error: unknown): boolean {
  return isNoviError(error) && error.code === "not-found";
}

/** Whether a person can sign in now, has yet to accept their invitation, or was deactivated. */
export type PersonStatus = "active" | "invited" | "deactivated";

export function statusOf(user: Pick<UserDetail, "active" | "hasPassword" | "lastSignInAt">) {
  if (!user.active) return "deactivated" as const;
  if (!user.hasPassword && user.lastSignInAt === null) return "invited" as const;
  return "active" as const;
}
