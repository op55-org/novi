import {
  collectionRoutes,
  dashboardRoutes,
  type Item,
  isNoviError,
  questionRoutes,
} from "@novi/core";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiKey, apiQuery, call } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { ConfirmDialog, DialogError, Loading, SkeletonText, useToast } from "../../ui/index.ts";
import { DeletionLines, goesWords, HeldNotice, isHeld } from "./deletion.tsx";
import { invalidateContent, withWhoCanChange } from "./dialogs.tsx";

const ROUTES = {
  collection: collectionRoutes,
  dashboard: dashboardRoutes,
  question: questionRoutes,
} as const;

/** Marks stale what a deletion for good may have changed besides the lists: dashboards that lost cards. */
function invalidateAfterDeletion(queryClient: QueryClient): Promise<void> {
  return Promise.all([
    invalidateContent(queryClient),
    ...[dashboardRoutes.get, questionRoutes.get].map((contract) =>
      queryClient.invalidateQueries({ queryKey: apiKey(contract) }),
    ),
  ]).then(() => undefined);
}

export interface DeleteDialogProps {
  /** The thing as the trash shows it now. */
  item: Pick<Item, "type" | "id" | "name" | "revision">;
  onOpenChange: (open: boolean) => void;
  /**
   * Takes its row away, before the dialog closes and before anything is read
   * again: focus goes back to the button that opened the dialog, and would be
   * lost with a button that goes a moment later.
   */
  onDeleted: () => void;
}

/**
 * Asks before something in the trash is deleted for good, which nothing
 * takes back. It shows the server's account of what goes with it and what
 * stands in its way, read afresh for each opening, and what it sends is
 * what it shows: the revision of the thing it names and the seal of the
 * account on the screen. When either is out of date the server deletes
 * nothing, and both are read again under the server's words. While the
 * name shown and the account are of two revisions, it cannot be confirmed.
 */
export function DeleteDialog({ item, onOpenChange, onDeleted }: DeleteDialogProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const routes = ROUTES[item.type] as typeof questionRoutes;
  const params = { id: item.id };
  const preview = useQuery({
    ...apiQuery(routes.deletePreview, { params }),
    // An account from another opening is not shown, and none is replaced under the person's pointer.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const account = preview.isError || preview.isFetching ? undefined : preview.data;
  const apart = account !== undefined && account.revision !== item.revision;

  return (
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      tone="danger"
      title={t("Delete “{name}” for good?", { name: item.name })}
      description={t("This cannot be undone.")}
      confirmLabel={t("Delete for good")}
      confirmDisabled={account === undefined || apart || isHeld(account)}
      onConfirm={async () => {
        if (account === undefined) return;
        try {
          await call(routes.delete, {
            params,
            body: { revision: item.revision, seal: account.seal },
          });
        } catch (error) {
          if (isNoviError(error) && (error.code === "conflict" || error.code === "not-found")) {
            void preview.refetch();
          }
          void invalidateContent(queryClient);
          throw withWhoCanChange(error);
        }
        onDeleted();
        void invalidateAfterDeletion(queryClient);
        toast({ tone: "success", title: t("Deleted “{name}” for good", { name: item.name }) });
      }}
    >
      {preview.isFetching ? (
        <Loading label={t("Loading what goes with it")}>
          <SkeletonText lines={3} />
        </Loading>
      ) : preview.isError ? (
        <DialogError error={withWhoCanChange(preview.error)} />
      ) : account === undefined ? null : apart ? (
        <p>{t("It changed since this list was read. Close this and look at it again.")}</p>
      ) : (
        <>
          <HeldNotice kind={item.type} account={account} />
          {isHeld(account) ? null : (
            <DeletionLines label={t("Deleted with it")} lines={goesWords(item.type, account)} />
          )}
        </>
      )}
    </ConfirmDialog>
  );
}
