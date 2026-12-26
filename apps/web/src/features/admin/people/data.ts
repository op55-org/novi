import { groupRoutes, isNoviError, type UserDetail, userRoutes } from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";

import { apiKey, apiQuery, useListParts } from "../../../api/index.ts";

/**
 * Server state of the people and groups screens: the queries they read and
 * what to mark stale after a change. Memberships are read and changed in
 * `memberships.ts`.
 */

/** People matching the search and the count over all the parts, where known; `keep` as a list's. */
export function usePeople(search: string, { keep = false }: { keep?: boolean } = {}) {
  const list = useListParts(userRoutes.list, { query: { limit: 50 } }, (part) => part.users, {
    search,
    keep,
  });
  return { ...list, total: list.first?.total };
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
