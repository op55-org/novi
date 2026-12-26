import { type Dashboard, dashboardRoutes, isNoviError } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { apiKey, call } from "../../api/index.ts";
import { useSaveMutation } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import { Button, errorMessage, Notice, useToast } from "../../ui/index.ts";
import { invalidateContent, withWhoCanChange } from "../collections/dialogs.tsx";
import { showChanged } from "./placeActions.tsx";

/**
 * Says that the dashboard on the page is in the trash, with Restore for
 * whoever may take it out. It is asked of the revision on the page; when
 * someone changed the dashboard since, the refusal is said here and the
 * dashboard is read again, so the page shows what became of it and
 * pressing once more is asked of that.
 */
export function TrashNotice({
  dashboard,
}: {
  dashboard: Pick<Dashboard, "id" | "name"> & {
    revision: number;
    actions: Pick<Dashboard["actions"], "restore">;
  };
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const { id, name, revision, actions } = dashboard;
  const restore = useSaveMutation({
    target: id,
    mutationFn: () => call(dashboardRoutes.restore, { params: { id }, body: { revision } }),
    onSuccess: (restored) => {
      showChanged(queryClient, restored);
      void invalidateContent(queryClient);
      toast({ tone: "success", title: t("Restored “{name}”", { name }) });
    },
    onError: (error) => {
      if (isNoviError(error) && error.code === "conflict") {
        void queryClient.invalidateQueries({
          queryKey: apiKey(dashboardRoutes.get, { params: { id } }),
        });
      }
    },
  });
  return (
    <>
      <Notice
        role="note"
        action={
          actions.restore ? (
            <Button size="compact" loading={restore.isPending} onClick={() => restore.mutate()}>
              {t("Restore")}
            </Button>
          ) : undefined
        }
      >
        {t("This dashboard is in the trash.")}
      </Notice>
      {restore.error ? (
        <Notice role="alert" tone="danger" title={t("Novi could not restore it")}>
          {errorMessage(withWhoCanChange(restore.error))}
        </Notice>
      ) : null}
    </>
  );
}
