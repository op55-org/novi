import {
  type Collection,
  collectionRoutes,
  dashboardRoutes,
  type Item,
  isNoviError,
  questionRoutes,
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
import { apiQuery, call, useMe } from "../../api/index.ts";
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
  Link,
  Loading,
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
  withWhoCanChange,
} from "./dialogs.tsx";
import {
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
  const items = useQuery(apiQuery(collectionRoutes.items, { params: { id } }));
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
      <Link
        key={step.id}
        to="/collection/$id"
        params={{ id: collectionParam(step.id) }}
        data-quiet=""
      >
        {collectionName({ ...step, personalOwnerId: data.personalOwnerId }, me)}
      </Link>
    )),
    name,
  ];

  return (
    <Page title={name} crumbs={crumbs}>
      <CollectionHeader collection={data} name={name} />
      {data.archived ? <ArchivedNotice collection={data} /> : null}
      {items.isPending ? (
        <Loading label={t("Loading what is in the collection")}>
          <ListSkeleton />
        </Loading>
      ) : items.isError ? (
        <ErrorState
          title={t("Novi could not load what is in this collection")}
          error={items.error}
          onRetry={() => void items.refetch()}
          retrying={items.isRefetching}
        />
      ) : items.data.items.length === 0 ? (
        <EmptyCollection collection={data} />
      ) : (
        <ItemsTable items={items.data.items} parent={data} />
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

  const restore = useMutation({
    mutationFn: () => call(collectionRoutes.restore, { params: { id: collection.id } }),
    onSuccess: () => invalidateContent(queryClient),
    onError: (error) =>
      toast({
        tone: "error",
        title: t("Novi could not restore it"),
        description: errorText(withWhoCanChange(error)),
      }),
  });
  const mounted = useMounted();

  // Offered only where what the API says shows it will work: a name needs
  // edit here (a personal collection is named after its owner); moving and
  // the trash also need edit where it is.
  const live = !collection.archived;
  const personalTop = collection.personalOwnerId !== null && collection.parentId === null;
  const manage: MenuEntry[] = [
    ...(live && collection.canEdit && !personalTop
      ? [{ label: t("Rename"), icon: <Pencil aria-hidden />, onSelect: () => setRenaming(true) }]
      : []),
    ...(live && collection.canManage
      ? [
          { label: t("Move"), icon: <FolderInput aria-hidden />, onSelect: () => setMoving(true) },
          { kind: "separator" as const },
          {
            label: t("Move to trash"),
            icon: <Trash2 aria-hidden />,
            danger: true,
            onSelect: () => setTrashing(true),
          },
        ]
      : []),
  ];

  const canAdd = collection.canEdit && !collection.archived;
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
        item={{ type: "collection", id: collection.id, name, collectionId: collection.parentId }}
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
          try {
            await call(collectionRoutes.trash, { params: { id: collection.id } });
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
            action: { label: t("Undo"), onAction: () => restore.mutate() },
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
    mutationFn: () => call(collectionRoutes.restore, { params: { id: collection.id } }),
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
        collection.canManage ? (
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
  const canAdd = collection.canEdit && !collection.archived;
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

/** Collections first, then the rest, by name; or by when they changed. */
function sortItems(items: readonly Item[], sort: TableSort): Item[] {
  const sign = sort.direction === "ascending" ? 1 : -1;
  return [...items].sort((a, b) => {
    if (sort.key === "updated") return sign * a.updatedAt.localeCompare(b.updatedAt);
    if (sort.key === "type")
      return (
        sign * itemKind(a.type).localeCompare(itemKind(b.type)) || a.name.localeCompare(b.name)
      );
    const group = Number(b.type === "collection") - Number(a.type === "collection");
    return group || sign * a.name.localeCompare(b.name);
  });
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

/**
 * What a person may do to a thing a collection holds, from what the API
 * says: the thing's own edit, and, to move or trash a collection, edit on
 * the collection it is in. A question that belongs to a dashboard moves
 * with it.
 */
function actionsFor(item: Item, parentCanEdit: boolean) {
  if (!item.canEdit) return { rename: false, move: false, trash: false };
  if (item.type === "collection") {
    return { rename: true, move: parentCanEdit, trash: parentCanEdit };
  }
  return { rename: false, move: item.dashboardId === null, trash: true };
}

function ItemsTable({ items, parent }: { items: readonly Item[]; parent: Collection }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [sort, setSort] = useState<TableSort>({ key: "name", direction: "ascending" });
  const [renaming, setRenaming] = useState<Item | null>(null);
  const [moving, setMoving] = useState<Item | null>(null);
  const [trashing, setTrashing] = useState<Item | null>(null);
  const tree = useQuery(apiQuery(collectionRoutes.tree));

  const rows = useMemo(() => sortItems(items, sort), [items, sort]);

  const trash = (item: Item) => {
    if (item.type === "collection")
      return call(collectionRoutes.trash, { params: { id: item.id } });
    if (item.type === "dashboard") return call(dashboardRoutes.trash, { params: { id: item.id } });
    return call(questionRoutes.trash, { params: { id: item.id } });
  };
  const restore = async (item: Item) => {
    if (item.type === "collection")
      await call(collectionRoutes.restore, { params: { id: item.id } });
    else if (item.type === "dashboard")
      await call(dashboardRoutes.restore, { params: { id: item.id } });
    else await call(questionRoutes.restore, { params: { id: item.id } });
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
        rows={rows}
        rowKey={(item) => `${item.type}:${item.id}`}
        rowLabel={(item) => item.name}
        sort={sort}
        onSortChange={setSort}
        rowActions={(item) => {
          const can = actionsFor(item, parent.canEdit && !parent.archived);
          const entries: MenuEntry[] = [];
          if (can.rename) {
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
            try {
              await trash(item);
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
                  restore(item).catch((error: unknown) =>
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
