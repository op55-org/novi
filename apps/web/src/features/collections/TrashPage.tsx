import { type Item, trashRoutes } from "@novi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArchiveRestore } from "lucide-react";
import { useListParts } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  Loading,
  LoadMore,
  PageHeader,
  Skeleton,
  Table,
  useToast,
} from "../../ui/index.ts";
import { invalidateContent, restoreItem } from "./dialogs.tsx";
import { itemIcon, itemKind } from "./items.tsx";

/** What was moved to the trash, and the way back. */
export function TrashPage() {
  const trash = useListParts(trashRoutes.list, { query: {} }, (answer) => answer.items);
  return (
    <Page title={t("Trash")}>
      <PageHeader title={t("Trash")} />
      {trash.isPending ? (
        <Loading>
          <Skeleton height={160} radius="card" />
        </Loading>
      ) : trash.error ? (
        <ErrorState
          title={t("Novi could not load the trash")}
          error={trash.error}
          onRetry={trash.refetch}
        />
      ) : trash.items.length === 0 ? (
        <EmptyState title={t("The trash is empty")} />
      ) : (
        <>
          <Table
            caption={t("In the trash")}
            rows={trash.items}
            rowKey={(item) => `${item.type}:${item.id}`}
            rowLabel={(item) => item.name}
            columns={[
              {
                key: "name",
                header: t("Name"),
                rowHeader: true,
                cell: (item) => (
                  <span className="app-item-link" style={{ fontWeight: 400 }}>
                    {itemIcon(item.type)}
                    <span>{item.name}</span>
                  </span>
                ),
              },
              {
                key: "type",
                header: t("Type"),
                hideOnPhone: true,
                width: "140px",
                cell: (item) => <span className="app-item-meta">{itemKind(item.type)}</span>,
              },
              {
                key: "updated",
                header: t("Moved"),
                width: "160px",
                cell: (item) => (
                  <span className="app-item-meta">{formatRelative(item.updatedAt)}</span>
                ),
              },
              {
                key: "restore",
                header: t("Restore"),
                hideHeader: true,
                width: "1%",
                align: "end",
                cell: (item) => <RestoreButton item={item} />,
              },
            ]}
          />
          <LoadMore hasMore={trash.hasMore} onMore={trash.loadMore} loading={trash.loadingMore} />
        </>
      )}
    </Page>
  );
}

/**
 * Restore, where the server says it may be done now. Something whose
 * collection or dashboard is in the trash too says to restore that first.
 */
function RestoreButton({ item }: { item: Item }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const restore = useMutation({
    mutationFn: () => restoreItem(item),
    onSuccess: async () => {
      await invalidateContent(queryClient);
      toast({ tone: "success", title: t("Restored “{name}”", { name: item.name }) });
    },
    onError: (error) =>
      toast({
        tone: "error",
        title: t("Novi could not restore “{name}”", { name: item.name }),
        description: error.message,
      }),
  });
  if (!item.actions.restore) {
    return (
      <span className="app-item-meta">
        {item.type === "question" && item.dashboardId !== null
          ? t("Restore its dashboard first")
          : t("Restore its collection first")}
      </span>
    );
  }
  return (
    <Button
      size="compact"
      icon={<ArchiveRestore />}
      loading={restore.isPending}
      onClick={() => restore.mutate()}
      aria-label={t("Restore {name}", { name: item.name })}
    >
      {t("Restore")}
    </Button>
  );
}
