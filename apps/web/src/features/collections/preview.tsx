import type { DataAudience, MovePreview } from "@novi/core";
import { collectionRoutes, dashboardRoutes, questionRoutes } from "@novi/core";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { apiQuery } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Button, Notice } from "../../ui/index.ts";
import { seeingWords } from "./audience.ts";

/** What can be moved between collections. */
export type Movable = "collection" | "question" | "dashboard";

const ROUTES = {
  collection: collectionRoutes.movePreview,
  question: questionRoutes.movePreview,
  dashboard: dashboardRoutes.movePreview,
} as const;

const previewQuery = (kind: Movable, id: string, to: string) =>
  apiQuery(ROUTES[kind] as typeof questionRoutes.movePreview, { params: { id }, query: { to } });

/** What the page knows of a move: see `useMovePreview`. */
export interface KnownMove {
  /** The server's account; undefined while it is asked for, or where it could not be read. */
  account: MovePreview | undefined;
  /** Whether it is being asked for. */
  asking: boolean;
  /** Whether it could not be read, and what asks for it again. */
  failed: boolean;
  again: () => void;
}

/**
 * The server's account of moving a thing to collection `to` (`MovePreview`):
 * whether the person may and why not, who can open it there and see its
 * data, whose own items it is in, and a dashboard's questions in someone's
 * own items. Asked for while `enabled` and a destination is chosen. Pages
 * show what it says and work out none of it.
 *
 * It is of how things stood when it was asked, and people act on it, so it
 * is asked for each time a dialog opens or turns to another place, and one
 * from before is never given in its stead: what is on a dashboard, and
 * where that is, changes between. Nor is one still on its way: closing the
 * dialog, or turning away, ends that request. Nothing is moved without it:
 * what a person would have been told of the move is in it.
 */
export function useMovePreview(
  kind: Movable,
  id: string,
  to: string | null,
  enabled: boolean,
): KnownMove {
  // While it is not wanted this looks at no question, and one nobody looks at is stopped and dropped.
  const wanted = enabled ? to : null;
  const asked = useQuery({
    ...previewQuery(kind, id, wanted ?? ""),
    enabled: wanted !== null,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const asking = asked.fetchStatus !== "idle";
  const failed = !asking && asked.isError;
  return {
    account: asking || failed ? undefined : asked.data,
    asking,
    failed,
    again: () => void asked.refetch(),
  };
}

/**
 * Asks for the account of moving a thing to `to` again, where it is shown,
 * once something was moved there. One still on its way is dropped, which
 * only marking it stale would wait for.
 */
export function askMovePreview(
  queryClient: QueryClient,
  { kind, id, to }: { kind: Movable; id: string; to: string },
): void {
  void queryClient.resetQueries({ queryKey: previewQuery(kind, id, to).queryKey, exact: true });
}

/** The line under a destination that would take a thing from the person whose items it is in. */
export function losesWords(owner: { name: string }): string {
  return t("{name} will no longer be able to open it.", { name: owner.name });
}

/** Who could see a thing's data where it would go, where not all who could open it there could. */
function dataThereWords(kind: Movable, data: DataAudience): string {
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
 * its data, and whose items it would leave where they could not follow it;
 * or that it could not be read, with a way to ask again.
 */
export function ThereLines({ kind, known }: { kind: Movable; known: KnownMove }) {
  const { account } = known;
  if (known.failed) {
    return (
      <Notice
        role="alert"
        title={t("Novi could not check this move")}
        action={
          <Button size="compact" onClick={known.again}>
            {t("Retry")}
          </Button>
        }
      />
    );
  }
  if (account === undefined) return null;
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
