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
  "id" | "name" | "description" | "collectionId" | "archived" | "copyLeavesOut"
> & {
  revision: number;
  actions: Pick<Dashboard["actions"], "edit" | "move" | "trash">;
};

/** Shows a dashboard as a change of it answered; one the person sees no more is asked for again. */
export function showChanged(queryClient: QueryClient, changed: ChangedDashboard): void {
  const key = apiKey(dashboardRoutes.get, { params: { id: changed.id } });
  if ("outline" in changed) void queryClient.invalidateQueries({ queryKey: key });
  else queryClient.setQueryData(key, changed);
}

/** What the person was asked, of the dashboard as the page showed it then. */
interface Asked {
  /** The one opening of the one dialog this is: an answer to another changes nothing here. */
  opening: symbol;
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

  /** What a copy of the dashboard is offered with. */
  const startOf = (of: PlacedDashboard): StartChoice => ({
    name: t("{name} (copy)", { name: of.name }),
    description: of.description,
    // Beside the one copied, or in the person's own items where they may not add to that.
    collectionId: of.actions.edit ? of.collectionId : me.user.personalCollectionId,
  });
  const ask = (what: Asked["what"]) =>
    setAsked({ opening: Symbol(what), what, of: dashboard, start: startOf(dashboard) });
  const readOf = (id: string) => apiQuery(dashboardRoutes.get, { params: { id } });
  const show = (changed: ChangedDashboard) => showChanged(queryClient, changed);
  /**
   * Sends what one opening of a dialog asked. Over a save someone else got
   * ahead of, the dashboard is read again, whole, and the dialog asks of
   * that: what it names is what the next press is sent for. Only the
   * opening that asked is told: closing it ends its say, so a late answer
   * never changes what another dialog asks to confirm.
   */
  const send = async <T,>({ opening, of }: Asked, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (isNoviError(error) && error.code === "conflict") {
        const now = await queryClient
          .fetchQuery({ ...readOf(of.id), staleTime: 0 })
          .catch(() => null);
        if (now) {
          setAsked((current) =>
            current?.opening === opening ? { ...current, of: now, start: startOf(now) } : current,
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

  const moveToTrash = async (asking: Asked) => {
    const { of } = asking;
    const left = leaving();
    const trashed = await send(asking, () =>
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
  const { opening, what, of, start } = asked;
  const onOpenChange = (open: boolean) => {
    if (!open) setAsked((current) => (current?.opening === opening ? null : current));
  };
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
              await send(asked, () =>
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
    const count = of.copyLeavesOut;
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
                ? t(
                    "{count} cards will not be copied: you can't see them, or they are built on a question that is not copied.",
                    { count },
                  )
                : undefined,
          }}
          collectionId={start.collectionId}
          initial={start}
          make={async (choice) => {
            const { dashboard, leftOut } = await send(asked, () =>
              call(dashboardRoutes.copy, {
                params: { id: of.id },
                body: { ...choice, revision: of.revision },
              }),
            );
            // As the server left them out, which a change since the page was read may count otherwise.
            const note =
              leftOut > 0
                ? t(
                    "{count} cards were not copied: you can't see them, or they are built on a question that was not copied.",
                    { count: leftOut },
                  )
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
        onConfirm={() => moveToTrash(asked)}
      />
    ),
  };
}
