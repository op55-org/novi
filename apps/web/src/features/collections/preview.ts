import { collectionRoutes, dashboardRoutes, questionRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";

/** What can be moved between collections. */
export type Movable = "collection" | "question" | "dashboard";

const ROUTES = {
  collection: collectionRoutes.movePreview,
  question: questionRoutes.movePreview,
  dashboard: dashboardRoutes.movePreview,
} as const;

/**
 * The server's account of moving a thing to collection `to` (`MovePreview`):
 * whether the person may and why not, who can open it there and see its
 * data, whose own items it is in, and a dashboard's questions in someone's
 * own items. Asked for while `enabled` and a destination is chosen; each
 * answer is kept with the destination it answers. Pages show what it says
 * and work out none of it.
 */
export function useMovePreview(kind: Movable, id: string, to: string | null, enabled: boolean) {
  return useQuery({
    ...apiQuery(ROUTES[kind] as typeof questionRoutes.movePreview, {
      params: { id },
      query: { to: to ?? "" },
    }),
    enabled: enabled && to !== null,
  });
}

/** The line under a destination that would take a thing from the person whose items it is in. */
export function losesWords(owner: { name: string }): string {
  return t("{name} will no longer be able to open it.", { name: owner.name });
}
