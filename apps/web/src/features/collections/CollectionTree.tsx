import { type CollectionNode, collectionRoutes, ROOT_COLLECTION_ID } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useMatchRoute } from "@tanstack/react-router";
import { Folder, FolderOpen, UserRound } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { apiQuery, useListParts, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Button, Link, LoadMore, Skeleton } from "../../ui/index.ts";
import { audienceWords, sameAudience } from "./audience.ts";
import { Branches } from "./branches.tsx";
import { collectionIdFromParam, collectionName, collectionParam } from "./items.tsx";

/**
 * The collections in the sidebar as a tree that opens to the collection
 * being viewed: what the root holds, then any collection whose parent the
 * person may not see (at the top, without the names of what is above it),
 * then "My items" with what it holds. Each level is read when it opens.
 */
export function CollectionTree() {
  const me = useMe();
  const tops = useQuery(apiQuery(collectionRoutes.tree));
  const matchRoute = useMatchRoute();
  const match = matchRoute({ to: "/collection/$id", fuzzy: false });
  const currentId = match ? collectionIdFromParam(match.id) : null;
  // The page of the collection being viewed reads it; its path is what opens here.
  const current = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: currentId ?? "" } }),
    enabled: false,
  });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const ids = useId();

  const path = current.data?.id === currentId ? current.data?.path : undefined;
  useEffect(() => {
    if (!currentId || !path) return;
    const opened = [...path.map((step) => step.id), currentId];
    setExpanded((now) => (opened.every((id) => now.has(id)) ? now : new Set([...now, ...opened])));
  }, [currentId, path]);

  if (tops.isPending) {
    return (
      <div className="app-tree__loading" aria-hidden>
        <Skeleton width="70%" />
        <Skeleton width="55%" />
        <Skeleton width="62%" />
      </div>
    );
  }
  if (tops.isError) {
    return <p className="app-tree__error">{t("Collections could not be loaded.")}</p>;
  }

  const toggle = (id: string) =>
    setExpanded((now) => {
      const next = new Set(now);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const nodes = tops.data.collections;
  const root = nodes.find((node) => node.id === ROOT_COLLECTION_ID);
  const personal = nodes.find((node) => node.id === me.user.personalCollectionId);
  const restricted = nodes.filter((node) => node !== root && node !== personal);
  const nameOf = (node: CollectionNode) => collectionName(node, me);
  // A collection says who can open it where that differs from the one it is in: at the top,
  // and wherever its own grants change it.
  const row = (node: CollectionNode, ancestors: readonly CollectionNode[]) => {
    const above = ancestors.at(-1) ?? (node.parentId === root?.id ? root : undefined);
    const says = above === undefined || !sameAudience(above.audience, node.audience);
    // Who can open it describes the link (hidden from its name, which is the collection's alone).
    const described = `${ids}-${node.id}`;
    const Icon =
      node.id === me.user.personalCollectionId
        ? UserRound
        : expanded.has(node.id)
          ? FolderOpen
          : Folder;
    return (
      <>
        <Icon className="app-tree__icon" aria-hidden />
        <Link
          to="/collection/$id"
          params={{ id: collectionParam(node.id) }}
          className="app-nav__item"
          data-quiet=""
          activeOptions={{ exact: true }}
          aria-describedby={says ? described : undefined}
        >
          <span className="app-nav__text">{nameOf(node)}</span>
          {says ? (
            <span className="app-audience" id={described} aria-hidden>
              {audienceWords(node, me)}
            </span>
          ) : null}
        </Link>
      </>
    );
  };
  const branches = (list: readonly CollectionNode[]) => (
    <Branches nodes={list} expanded={expanded} onToggle={toggle} row={row} nameOf={nameOf} />
  );

  return (
    <ul className="app-tree">
      {root?.hasChildren ? <Level id={root.id} draw={branches} /> : null}
      {branches(restricted)}
      {personal ? branches([personal]) : null}
    </ul>
  );
}

/**
 * What one collection holds, drawn as rows of the list it is in: the root's,
 * at the top. A first part that could not be read says so, with Retry, as a
 * nested level does: never drawn as a collection with nothing in it.
 */
function Level({ id, draw }: { id: string; draw: (list: readonly CollectionNode[]) => ReactNode }) {
  const parts = useListParts(
    collectionRoutes.children,
    { params: { id } },
    (answer) => answer.collections,
  );
  if (parts.isPending) {
    return (
      <li className="app-tree__loading" aria-hidden>
        <Skeleton width="62%" />
      </li>
    );
  }
  if (parts.error && parts.items.length === 0) {
    return (
      <li className="app-tree__error">
        <span>{t("Collections could not be loaded.")}</span>{" "}
        <Button size="compact" variant="quiet" onClick={parts.refetch}>
          {t("Retry")}
        </Button>
      </li>
    );
  }
  return (
    <>
      {draw(parts.items)}
      {parts.hasMore ? (
        <li>
          <LoadMore
            hasMore
            onMore={parts.loadMore}
            loading={parts.loadingMore}
            failed={parts.moreFailed}
          />
        </li>
      ) : null}
    </>
  );
}
