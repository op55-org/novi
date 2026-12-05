import {
  collectionRoutes,
  dashboardRoutes,
  type Item,
  questionRoutes,
  trashRoutes,
} from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArchiveRestore, Trash2 } from "lucide-react";
import { apiQuery, call } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  Loading,
  PageHeader,
  Skeleton,
  Table,
  useToast,
} from "../../ui/index.ts";
import { invalidateContent } from "./dialogs.tsx";
import { itemIcon, itemKind } from "./items.tsx";

/** What was moved to the trash, and the way back. */
export function TrashPage() {
  const trash = useQuery(apiQuery(trashRoutes.list));
  return (
    <Page title={t("Trash")}>
      <PageHeader
        title={t("Trash")}
        description={t(
          "Collections, dashboards, and questions moved to the trash wait here. Restore one to put it back where it was.",
        )}
      />
      {trash.isPending ? (
        <Loading>
          <Skeleton height={160} radius="card" />
        </Loading>
      ) : trash.isError ? (
        <ErrorState
          title={t("Novi could not load the trash")}
          error={trash.error}
          onRetry={() => void trash.refetch()}
          retrying={trash.isRefetching}
        />
      ) : trash.data.items.length === 0 ? (
        <EmptyState
          icon={<Trash2 />}
          title={t("The trash is empty")}
          description={t(
            "When you move something to the trash, it waits here until you restore it.",
          )}
        />
      ) : (
        <Table
          caption={t("In the trash")}
          rows={trash.data.items}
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
      )}
    </Page>
  );
}

function RestoreButton({ item }: { item: Item }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const restore = useMutation({
    mutationFn: async () => {
      if (item.type === "collection")
        await call(collectionRoutes.restore, { params: { id: item.id } });
      else if (item.type === "dashboard")
        await call(dashboardRoutes.restore, { params: { id: item.id } });
      else await call(questionRoutes.restore, { params: { id: item.id } });
    },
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
  return (
    <Button
      size="compact"
      icon={<ArchiveRestore />}
      loading={restore.isPending}
      disabled={!item.canEdit}
      onClick={() => restore.mutate()}
      aria-label={t("Restore {name}", { name: item.name })}
    >
      {t("Restore")}
    </Button>
  );
}
