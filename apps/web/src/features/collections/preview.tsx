import type { DataAudience, MovePreview } from "@novi/core";
import { collectionRoutes, dashboardRoutes, questionRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { seeingWords } from "./audience.ts";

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

/** Who could see a thing's data where it would go, where not all who could open it there could. */
export function dataThereWords(kind: Movable, data: DataAudience): string {
  const groups = seeingWords(data);
  return kind === "dashboard"
    ? t("There, only {groups} could see the data of {count} of its cards.", {
        groups,
        count: data.questions,
      })
    : t("There, only {groups} could see its data.", { groups });
}

/**
 * What a move's account says of the place chosen, under it: why the move
 * may not be made, who of those who could open the thing there could see
 * its data, and whose items it would leave where they could not follow it.
 */
export function ThereLines({ kind, account }: { kind: Movable; account: MovePreview }) {
  return (
    <>
      {account.refusal !== null ? (
        <p className="app-share__line" role="alert">
          {account.refusal}
        </p>
      ) : null}
      {account.data !== null ? (
        <p className="app-share__line">{dataThereWords(kind, account.data)}</p>
      ) : null}
      {account.owner !== null && !account.owner.canOpen ? (
        <p className="app-share__line">{losesWords(account.owner)}</p>
      ) : null}
    </>
  );
}
