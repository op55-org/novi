import { type Item, settingsRoutes, type TrashedItem, trashRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArchiveRestore, Trash2 } from "lucide-react";
import { useState } from "react";
import { apiQuery, useListParts, useMe } from "../../api/index.ts";
import { useSaveMutation } from "../../app/saving.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  Loading,
  LoadMore,
  PageHeader,
  Skeleton,
  Table,
  useToast,
} from "../../ui/index.ts";
import { DeleteDialog } from "./DeleteDialog.tsx";
import { invalidateContent, restoreItem } from "./dialogs.tsx";
import { itemIcon, itemKind, placeName } from "./items.tsx";

/**
 * What was moved to the trash, the way back, and the way out: deleting for
 * good, offered where the server says the person may. Where an
 * administrator has the trash empty itself, the page says after how long.
 */
export function TrashPage() {
  const me = useMe();
  const trash = useListParts(trashRoutes.list, { query: {} }, (answer) => answer.items, {
    keep: true,
  });
  const keptDays = useQuery(apiQuery(settingsRoutes.get)).data?.trashKeptDays ?? null;
  // Held here, not in its row: the row goes when the list is read again.
  const [picked, setPicked] = useState<TrashedItem | null>(null);
  // Deleted for good here, while the list that lacks them is on its way.
  const [gone, setGone] = useState<readonly Item[]>([]);
  const deleting = picked && (trash.items.find((each) => sameItem(each, picked)) ?? picked);
  return (
    <Page title={t("Trash")} unread={trash.unread}>
      <PageHeader
        title={t("Trash")}
        description={
          keptDays === null
            ? undefined
            : t(
                "What is here is deleted for good after {count} days, unless something still needs it.",
                { count: keptDays },
              )
        }
      />
      {trash.isPending ? (
        <Loading>
          <Skeleton height={160} radius="card" />
        </Loading>
      ) : trash.firstError ? (
        <ErrorState
          title={t("Novi could not load the trash")}
          error={trash.firstError}
          onRetry={trash.refetch}
        />
      ) : trash.items.length === 0 ? (
        <EmptyState title={t("The trash is empty")} />
      ) : (
        <>
          <Table
            caption={t("In the trash")}
            rows={trash.items.filter((item) => !gone.some((each) => sameItem(each, item)))}
            rowKey={(item) => `${item.type}:${item.id}`}
            rowLabel={(item) => item.name}
            columns={[
              {
                key: "name",
                header: t("Name"),
                rowHeader: true,
                cell: (item) => (
                  <>
                    <span className="app-item-link app-trash-name">
                      {itemIcon(item.type)}
                      <span>{item.name}</span>
                    </span>
                    <span className="app-item-description app-trash-place">
                      {placeName(item.place, me)}
                      <span className="app-trash-when">
                        {" · "}
                        {formatRelative(item.archivedAt)}
                      </span>
                    </span>
                  </>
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
                key: "moved",
                header: t("Moved"),
                hideOnPhone: true,
                width: "160px",
                cell: (item) => (
                  <span className="app-item-meta">{formatRelative(item.archivedAt)}</span>
                ),
              },
              {
                key: "actions",
                header: t("Actions"),
                hideHeader: true,
                width: "1%",
                align: "end",
                cell: (item) => (
                  <span className="app-trash-actions">
                    <RestoreButton item={item} />
                    {item.actions.delete ? (
                      <IconButton
                        size="compact"
                        icon={<Trash2 />}
                        label={t("Delete {name} for good", { name: item.name })}
                        onClick={() => setPicked(item)}
                      />
                    ) : null}
                  </span>
                ),
              },
            ]}
          />
          <LoadMore boundary={trash.boundary} />
        </>
      )}
      {deleting ? (
        <DeleteDialog
          key={`${deleting.type}:${deleting.id}`}
          item={deleting}
          onOpenChange={(open) => (open ? undefined : setPicked(null))}
          onDeleted={() => setGone((before) => [...before, deleting])}
        />
      ) : null}
    </Page>
  );
}

const sameItem = (a: Item, b: Item) => a.type === b.type && a.id === b.id;

/**
 * Restore, where the server says it may be done now. Something whose
 * collection or dashboard is in the trash too says to restore that first.
 */
function RestoreButton({ item }: { item: Item }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const restore = useSaveMutation({
    target: item.id,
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
    return <span className="app-item-meta">{t("Restore its collection first")}</span>;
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
