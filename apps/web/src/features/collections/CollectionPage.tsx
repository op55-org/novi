import {
  type Collection,
  type CollectionSort,
  type CollectionSortDirection,
  collectionRoutes,
  type Item,
  isNoviError,
} from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import {
  ChartColumnBig,
  Ellipsis,
  FolderInput,
  FolderPlus,
  LayoutDashboard,
  Pencil,
  Plus,
  SquareCode,
  Trash2,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { apiQuery, call, useListParts, useMe } from "../../api/index.ts";
import { useShell } from "../../app/shell/context.ts";
import { Page } from "../../app/shell/Page.tsx";
import { formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  IconButton,
  Loading,
  LoadMore,
  Menu,
  type MenuEntry,
  NoAccess,
  Notice,
  PageHeader,
  Skeleton,
  Table,
  type TableSort,
  useToast,
} from "../../ui/index.ts";
import {
  invalidateContent,
  MoveDialog,
  RenameCollectionDialog,
  restoreItem,
  trashItem,
  withWhoCanChange,
} from "./dialogs.tsx";
import {
  CollectionCrumbLink,
  childrenByParent,
  collectionIdFromParam,
  collectionName,
  collectionParam,
  ItemLink,
  itemKind,
} from "./items.tsx";

const route = getRouteApi("/app/collection/$id");

/** What a collection holds, with what the person may do to each thing in it. */
export function CollectionPage() {
  const { id: param } = route.useParams();
  const id = collectionIdFromParam(param);
  const collection = useQuery(apiQuery(collectionRoutes.get, { params: { id } }));
  // The order is the server's: a new one starts the list again, from its first part.
  const [sort, setSort] = useState<TableSort>(BY_NAME);
  const items = useListParts(
    collectionRoutes.items,
    { params: { id }, query: orderOf(sort) },
    (answer) => answer.items,
  );
  // Once the table is on the page, it stays while another order loads, so its header keeps focus.
  const tableShown = useRef(false);
  if (!items.isPending && !items.error && items.items.length > 0) tableShown.current = true;
  const me = useMe();

  if (collection.isError) {
    const error = collection.error;
    if (isNoviError(error) && error.code === "forbidden") {
      return (
        <Page title={t("Collection")}>
          <NoAccess what={t("this collection")} headingLevel={1} />
        </Page>
      );
    }
    if (isNoviError(error) && error.code === "not-found") {
      return (
        <Page title={t("Collection not found")}>
          <EmptyState
            title={t("This collection does not exist")}
            description={t("It may have been deleted, or the link is mistyped.")}
            headingLevel={1}
          />
        </Page>
      );
    }
    return (
      <Page title={t("Collection")}>
        <ErrorState
          title={t("Novi could not load this collection")}
          error={error}
          onRetry={() => void collection.refetch()}
          retrying={collection.isRefetching}
          headingLevel={1}
        />
      </Page>
    );
  }

  if (collection.isPending) {
    return (
      <Page title={t("Collection")}>
        <Loading label={t("Loading the collection")}>
          <Skeleton width={260} height={28} />
          <div style={{ height: 28 }} />
          <ListSkeleton />
        </Loading>
      </Page>
    );
  }

  const data = collection.data;
  const name = collectionName(data, me);
  const crumbs: ReactNode[] = [
    ...data.path.map((step) => (
      <CollectionCrumbLink key={step.id} step={step} personalOwnerId={data.personalOwnerId} />
    )),
    name,
  ];

  return (
    <Page title={name} crumbs={crumbs}>
      <CollectionHeader collection={data} name={name} />
      {data.archived ? <ArchivedNotice collection={data} /> : null}
      {items.error ? (
        <ErrorState
          title={t("Novi could not load what is in this collection")}
          error={items.error}
          onRetry={items.refetch}
        />
      ) : items.isPending && !tableShown.current ? (
        <Loading label={t("Loading what is in the collection")}>
          <ListSkeleton />
        </Loading>
      ) : !items.isPending && items.items.length === 0 ? (
        <EmptyCollection collection={data} />
      ) : (
        <>
          <ItemsTable
            items={items.isPending ? [] : items.items}
            sort={sort}
            onSortChange={setSort}
          />
          {items.isPending ? (
            <Loading label={t("Loading what is in the collection")}>
              <ListSkeleton />
            </Loading>
          ) : (
            <LoadMore hasMore={items.hasMore} onMore={items.loadMore} loading={items.loadingMore} />
          )}
        </>
      )}
    </Page>
  );
}

function ListSkeleton() {
  return (
    <div className="app-list-skeleton" aria-hidden>
      {[60, 45, 52, 38].map((width) => (
        <div key={width}>
          <Skeleton width={16} height={16} />
          <Skeleton width={`${width}%`} />
        </div>
      ))}
    </div>
  );
}

function CollectionHeader({ collection, name }: { collection: Collection; name: string }) {
  const shell = useShell();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const [moving, setMoving] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const tree = useQuery(apiQuery(collectionRoutes.tree));

  // A collection cannot move into itself or anything inside it.
  const inside = useMemo(() => {
    const children = childrenByParent(tree.data?.collections ?? []);
    const found = new Set<string>([collection.id]);
    const stack = [collection.id];
    while (stack.length > 0) {
      const next = stack.pop();
      for (const child of children.get(next ?? null) ?? []) {
        if (!found.has(child.id)) {
          found.add(child.id);
          stack.push(child.id);
        }
      }
    }
    return found;
  }, [tree.data, collection.id]);

  // Undo restores over the revision the trash answered with.
  const restore = useMutation({
    mutationFn: (revision: number) =>
      call(collectionRoutes.restore, { params: { id: collection.id }, body: { revision } }),
    onSuccess: () => invalidateContent(queryClient),
    onError: (error) =>
      toast({
        tone: "error",
        title: t("Novi could not restore it"),
        description: errorText(withWhoCanChange(error)),
      }),
  });
  const mounted = useMounted();

  // Offered exactly as the server says the person may.
  const can = collection.actions;
  const manage: MenuEntry[] = [
    ...(can.rename
      ? [{ label: t("Rename"), icon: <Pencil aria-hidden />, onSelect: () => setRenaming(true) }]
      : []),
    ...(can.move
      ? [{ label: t("Move"), icon: <FolderInput aria-hidden />, onSelect: () => setMoving(true) }]
      : []),
    ...(can.trash
      ? [
          ...(can.rename || can.move ? [{ kind: "separator" as const }] : []),
          {
            label: t("Move to trash"),
            icon: <Trash2 aria-hidden />,
            danger: true,
            onSelect: () => setTrashing(true),
          },
        ]
      : []),
  ];

  const canAdd = can.edit;
  return (
    <>
      <PageHeader
        title={name}
        description={collection.description}
        actions={
          <>
            {manage.length > 0 ? (
              <Menu
                align="end"
                entries={manage}
                trigger={
                  <IconButton variant="quiet" label={t("Collection actions")} icon={<Ellipsis />} />
                }
              />
            ) : null}
            {canAdd ? (
              <Menu
                align="end"
                trigger={
                  <Button variant="primary" icon={<Plus />}>
                    {t("New")}
                  </Button>
                }
                entries={[
                  {
                    label: t("Question"),
                    icon: <ChartColumnBig aria-hidden />,
                    onSelect: () => void navigate({ to: "/question/new", search: {} }),
                  },
                  {
                    label: t("SQL query"),
                    icon: <SquareCode aria-hidden />,
                    onSelect: () => void navigate({ to: "/question/new", search: { mode: "sql" } }),
                  },
                  {
                    label: t("Dashboard"),
                    icon: <LayoutDashboard aria-hidden />,
                    onSelect: () => shell.newDashboard(collection.id),
                  },
                  {
                    label: t("Collection"),
                    icon: <FolderPlus aria-hidden />,
                    onSelect: () => shell.newCollection(collection.id),
                  },
                ]}
              />
            ) : null}
          </>
        }
      />
      <RenameCollectionDialog
        open={renaming}
        onOpenChange={setRenaming}
        collection={collection}
        onRenamed={() => toast({ tone: "success", title: t("Saved") })}
      />
      <MoveDialog
        open={moving}
        onOpenChange={setMoving}
        item={{
          type: "collection",
          id: collection.id,
          name,
          collectionId: collection.parentId,
          revision: collection.revision,
        }}
        exclude={inside}
        onMoved={() => toast({ tone: "success", title: t("Moved “{name}”", { name }) })}
      />
      <ConfirmDialog
        open={trashing}
        onOpenChange={setTrashing}
        tone="danger"
        title={t("Move “{name}” to the trash?", { name })}
        description={t(
          "It and everything in it move to the trash, and people stop seeing them. You can restore them from the trash.",
        )}
        confirmLabel={t("Move to trash")}
        onConfirm={async () => {
          let trashed: Collection;
          try {
            trashed = await call(collectionRoutes.trash, {
              params: { id: collection.id },
              body: { revision: collection.revision },
            });
          } catch (error) {
            throw withWhoCanChange(error);
          }
          void invalidateContent(queryClient);
          // Whoever left the page while it was on its way stays where they went.
          const parent = collection.parentId;
          if (mounted.current) {
            await navigate(
              parent
                ? { to: "/collection/$id", params: { id: collectionParam(parent) } }
                : { to: "/" },
            );
          }
          toast({
            tone: "success",
            title: t("Moved “{name}” to the trash", { name }),
            action: { label: t("Undo"), onAction: () => restore.mutate(trashed.revision) },
          });
        }}
      />
    </>
  );
}

function ArchivedNotice({ collection }: { collection: Collection }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const restore = useMutation({
    mutationFn: () =>
      call(collectionRoutes.restore, {
        params: { id: collection.id },
        body: { revision: collection.revision },
      }),
    onSuccess: async () => {
      await invalidateContent(queryClient);
      toast({ tone: "success", title: t("Restored “{name}”", { name: collection.name }) });
    },
    onError: (error) =>
      toast({ tone: "error", title: t("Novi could not restore it"), description: error.message }),
  });
  return (
    <Notice
      className="app-notice"
      role="status"
      action={
        collection.actions.restore ? (
          <Button size="compact" loading={restore.isPending} onClick={() => restore.mutate()}>
            {t("Restore")}
          </Button>
        ) : undefined
      }
    >
      {t("This collection is in the trash, so people do not see it.")}
    </Notice>
  );
}

function EmptyCollection({ collection }: { collection: Collection }) {
  const shell = useShell();
  const canAdd = collection.actions.edit;
  return (
    <EmptyState
      title={t("Nothing here yet")}
      action={
        canAdd ? (
          <Button onClick={() => shell.newCollection(collection.id)}>{t("New collection")}</Button>
        ) : undefined
      }
    />
  );
}

/** By name, rising: collections first, then the rest. */
const BY_NAME: TableSort = { key: "name", direction: "ascending" };

/** A header's order as the server takes it. */
function orderOf(sort: TableSort): { sort: CollectionSort; direction: CollectionSortDirection } {
  const key: CollectionSort =
    sort.key === "type" ? "type" : sort.key === "updated" ? "updated" : "name";
  return { sort: key, direction: sort.direction === "descending" ? "desc" : "asc" };
}

/** Whether the component is still on the page, for answers that arrive after it left. */
function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** An error's words, for a toast. */
function errorText(error: unknown): string | undefined {
  return error instanceof Error ? error.message : undefined;
}

/** What a collection holds, in the order the server gave it, which the headers choose. */
function ItemsTable({
  items,
  sort,
  onSortChange,
}: {
  items: readonly Item[];
  sort: TableSort;
  onSortChange: (sort: TableSort) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState<Item | null>(null);
  const [moving, setMoving] = useState<Item | null>(null);
  const [trashing, setTrashing] = useState<Item | null>(null);
  const tree = useQuery(apiQuery(collectionRoutes.tree));

  const restore = async (item: Pick<Item, "type" | "id" | "revision">) => {
    await restoreItem(item);
    await invalidateContent(queryClient);
  };

  const excludeFor = (item: Item): Set<string> => {
    if (item.type !== "collection") return new Set();
    const children = childrenByParent(tree.data?.collections ?? []);
    const found = new Set<string>([item.id]);
    const stack = [item.id];
    while (stack.length > 0) {
      const next = stack.pop() ?? null;
      for (const child of children.get(next) ?? []) {
        found.add(child.id);
        stack.push(child.id);
      }
    }
    return found;
  };

  return (
    <>
      <Table
        caption={t("What is in this collection")}
        columns={[
          {
            key: "name",
            header: t("Name"),
            sortable: true,
            rowHeader: true,
            cell: (item) => (
              <>
                <ItemLink item={item} />
                {item.description ? (
                  <span className="app-item-description">{item.description}</span>
                ) : null}
              </>
            ),
          },
          {
            key: "type",
            header: t("Type"),
            sortable: true,
            hideOnPhone: true,
            width: "140px",
            cell: (item) => <span className="app-item-meta">{itemKind(item.type)}</span>,
          },
          {
            key: "updated",
            header: t("Changed"),
            sortable: true,
            hideOnPhone: true,
            width: "160px",
            cell: (item) => (
              <time className="app-item-meta" dateTime={item.updatedAt}>
                {formatRelative(item.updatedAt)}
              </time>
            ),
          },
        ]}
        rows={items}
        rowKey={(item) => `${item.type}:${item.id}`}
        rowLabel={(item) => item.name}
        sort={sort}
        onSortChange={onSortChange}
        rowActions={(item) => {
          const can = item.actions;
          const entries: MenuEntry[] = [];
          // A question or dashboard is renamed on its own page.
          if (can.rename && item.type === "collection") {
            entries.push({
              label: t("Rename"),
              icon: <Pencil aria-hidden />,
              onSelect: () => setRenaming(item),
            });
          }
          if (can.move) {
            entries.push({
              label: t("Move"),
              icon: <FolderInput aria-hidden />,
              onSelect: () => setMoving(item),
            });
          }
          if (can.trash) {
            if (entries.length > 0) entries.push({ kind: "separator" });
            entries.push({
              label: t("Move to trash"),
              icon: <Trash2 aria-hidden />,
              danger: true,
              onSelect: () => setTrashing(item),
            });
          }
          return entries;
        }}
      />
      {renaming ? (
        <RenameCollectionDialog
          open
          onOpenChange={(open) => (open ? undefined : setRenaming(null))}
          collection={renaming}
          onRenamed={() => toast({ tone: "success", title: t("Saved") })}
        />
      ) : null}
      {moving ? (
        <MoveDialog
          open
          onOpenChange={(open) => (open ? undefined : setMoving(null))}
          item={moving}
          exclude={excludeFor(moving)}
          onMoved={() =>
            toast({ tone: "success", title: t("Moved “{name}”", { name: moving.name }) })
          }
        />
      ) : null}
      {trashing ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : setTrashing(null))}
          tone="danger"
          title={t("Move “{name}” to the trash?", { name: trashing.name })}
          description={
            trashing.type === "collection"
              ? t(
                  "It and everything in it move to the trash, and people stop seeing them. You can restore them from the trash.",
                )
              : trashing.type === "dashboard"
                ? t(
                    "People stop seeing the dashboard and the questions saved on it. You can restore it from the trash.",
                  )
                : t(
                    "People stop seeing the question, and dashboards that show it say it is gone. You can restore it from the trash.",
                  )
          }
          confirmLabel={t("Move to trash")}
          onConfirm={async () => {
            const item = trashing;
            let trashed: { revision: number };
            try {
              trashed = await trashItem(item);
            } catch (error) {
              throw withWhoCanChange(error);
            }
            void invalidateContent(queryClient);
            toast({
              tone: "success",
              title: t("Moved “{name}” to the trash", { name: item.name }),
              action: {
                label: t("Undo"),
                onAction: () => {
                  restore({ ...item, revision: trashed.revision }).catch((error: unknown) =>
                    toast({
                      tone: "error",
                      title: t("Novi could not restore it"),
                      description: errorText(withWhoCanChange(error)),
                    }),
                  );
                },
              },
            });
          }}
        />
      ) : null}
    </>
  );
}
