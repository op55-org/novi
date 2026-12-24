import { type ChangedDashboard, type Dashboard, dashboardRoutes, isNoviError } from "@novi/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Copy, FolderInput, Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { apiKey, apiQuery, call, useMe } from "../../api/index.ts";
import { useLeaveSignal } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import { ConfirmDialog, errorMessage, type MenuEntry, useToast } from "../../ui/index.ts";
import {
  invalidateContent,
  MoveDialog,
  restoreItem,
  withWhoCanChange,
} from "../collections/dialogs.tsx";
import { collectionParam } from "../collections/items.tsx";
import { NewDashboardDialog, type StartChoice } from "./NewDashboardDialog.tsx";

/** A saved dashboard, as what is done with the whole of it needs it. */
export type PlacedDashboard = Pick<
  Dashboard,
  "id" | "name" | "description" | "collectionId" | "archived" | "cards"
> & {
  revision: number;
  actions: Pick<Dashboard["actions"], "edit" | "move" | "trash">;
};

/**
 * How many cards a copy of the dashboard leaves out, as the server said of
 * each when it was read: those of its own questions the person may not see.
 */
const leftOutOf = ({ cards }: Pick<Dashboard, "cards">): number =>
  cards.filter(
    (card) =>
      card.kind === "question" && !card.question.available && card.question.ownedByDashboard,
  ).length;

/** Shows a dashboard as a change of it answered; one the person sees no more is asked for again. */
export function showChanged(queryClient: QueryClient, changed: ChangedDashboard): void {
  const key = apiKey(dashboardRoutes.get, { params: { id: changed.id } });
  if ("outline" in changed) void queryClient.invalidateQueries({ queryKey: key });
  else queryClient.setQueryData(key, changed);
}

/** What the person was asked, of the dashboard as the page showed it then. */
interface Asked {
  what: "move" | "copy" | "trash";
  of: PlacedDashboard;
  /** What a copy is offered with. */
  start: StartChoice;
}

/**
 * What a dashboard's page does with the whole dashboard, as its row in its
 * collection does: move it, make a copy of it, and put it in the trash.
 * Returns the entries for the page's menu, those the person may choose,
 * and the dialog one opened.
 *
 * Each is sent for the dashboard as it was when its dialog opened, at that
 * revision. When someone saved it since, the server's refusal is said in
 * the dialog and the dashboard is read again, so pressing once more is
 * asked of the dashboard now on screen.
 */
export function usePlaceActions(dashboard: PlacedDashboard): {
  entries: MenuEntry[];
  dialog: ReactNode;
} {
  const me = useMe();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const leaving = useLeaveSignal(dashboard.id);
  const [asked, setAsked] = useState<Asked | null>(null);

  const ask = (what: Asked["what"]) =>
    setAsked({
      what,
      of: dashboard,
      start: {
        name: t("{name} (copy)", { name: dashboard.name }),
        description: dashboard.description,
        // Beside the one copied, or in the person's own items where they may not add to that.
        collectionId: dashboard.actions.edit
          ? dashboard.collectionId
          : me.user.personalCollectionId,
      },
    });
  const close = () => setAsked(null);

  const readOf = (id: string) => apiQuery(dashboardRoutes.get, { params: { id } });
  const show = (changed: ChangedDashboard) => showChanged(queryClient, changed);
  /** Sends what was asked; over a save someone else got ahead of, reads the dashboard again. */
  const send = async <T,>(of: PlacedDashboard, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (isNoviError(error) && error.code === "conflict") {
        const now = await queryClient
          .fetchQuery({ ...readOf(of.id), staleTime: 0 })
          .catch(() => null);
        if (now) {
          const { revision, collectionId, cards } = now;
          setAsked((current) =>
            current?.of.id === of.id
              ? { ...current, of: { ...current.of, revision, collectionId, cards } }
              : current,
          );
        }
      }
      throw error;
    }
  };

  const undoTrash = async (id: string, revision: number) => {
    try {
      await restoreItem({ type: "dashboard", id, revision });
      await Promise.all([
        invalidateContent(queryClient),
        queryClient.invalidateQueries({ queryKey: readOf(id).queryKey }),
      ]);
    } catch (error) {
      toast({
        tone: "error",
        title: t("Novi could not restore it"),
        description: errorMessage(withWhoCanChange(error)),
      });
    }
  };

  const moveToTrash = async (of: PlacedDashboard) => {
    const left = leaving();
    const trashed = await send(of, () =>
      call(dashboardRoutes.trash, { params: { id: of.id }, body: { revision: of.revision } }),
    ).catch((error: unknown) => {
      throw withWhoCanChange(error);
    });
    show(trashed);
    void invalidateContent(queryClient);
    // Whoever left the page while it was on its way stays where they went.
    if (!left.aborted) {
      await navigate({
        to: "/collection/$id",
        params: { id: collectionParam(of.collectionId) },
      });
    }
    toast({
      tone: "success",
      title: t("Moved “{name}” to the trash", { name: of.name }),
      // From anywhere: the page it was asked on is gone.
      action: { label: t("Undo"), onAction: () => void undoTrash(of.id, trashed.revision) },
    });
  };

  const { actions, archived } = dashboard;
  const entries: MenuEntry[] = [
    ...(actions.move
      ? [{ label: t("Move"), icon: <FolderInput aria-hidden />, onSelect: () => ask("move") }]
      : []),
    ...(archived
      ? []
      : [{ label: t("Make a copy"), icon: <Copy aria-hidden />, onSelect: () => ask("copy") }]),
    ...(actions.trash
      ? [
          {
            label: t("Move to trash"),
            icon: <Trash2 aria-hidden />,
            danger: true,
            onSelect: () => ask("trash"),
          },
        ]
      : []),
  ];

  if (asked === null) return { entries, dialog: null };
  const { what, of, start } = asked;
  const onOpenChange = (open: boolean) => (open ? undefined : close());
  if (what === "move") {
    return {
      entries,
      dialog: (
        <MoveDialog
          open
          onOpenChange={onOpenChange}
          item={{ ...of, type: "dashboard" }}
          move={async (collectionId) =>
            show(
              await send(of, () =>
                call(dashboardRoutes.move, {
                  params: { id: of.id },
                  body: { revision: of.revision, collectionId },
                }),
              ),
            )
          }
          onMoved={() => toast({ tone: "success", title: t("Moved “{name}”", { name: of.name }) })}
        />
      ),
    };
  }
  if (what === "copy") {
    const count = leftOutOf(of);
    return {
      entries,
      dialog: (
        <NewDashboardDialog
          open
          onOpenChange={onOpenChange}
          words={{
            title: t("Copy “{name}”", { name: of.name }),
            confirm: t("Make a copy"),
            description:
              count > 0
                ? t("{count} cards you can't see will not be copied.", { count })
                : undefined,
          }}
          collectionId={start.collectionId}
          initial={start}
          make={async (choice) => {
            const { dashboard, leftOut } = await send(of, () =>
              call(dashboardRoutes.copy, {
                params: { id: of.id },
                body: { ...choice, revision: of.revision },
              }),
            );
            // As the server left them out, which access changed since may have made another count.
            const note =
              leftOut > 0
                ? t("{count} cards you can't see were not copied.", { count: leftOut })
                : undefined;
            return { dashboard, note };
          }}
          onCreated={(copy, note) => {
            toast({
              tone: "success",
              title: t("Created “{name}”", { name: copy.name }),
              description: note,
            });
            void navigate({ to: "/dashboard/$id", params: { id: copy.id }, search: {} });
          }}
        />
      ),
    };
  }
  return {
    entries,
    dialog: (
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        tone="danger"
        title={t("Move “{name}” to the trash?", { name: of.name })}
        description={t(
          "People stop seeing the dashboard and the questions saved on it. You can restore it from the trash.",
        )}
        confirmLabel={t("Move to trash")}
        onConfirm={() => moveToTrash(of)}
      />
    ),
  };
}
