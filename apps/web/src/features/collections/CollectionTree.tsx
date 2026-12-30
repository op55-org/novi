import { type CollectionNode, collectionRoutes, ROOT_COLLECTION_ID } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { Folder, FolderOpen, UserRound } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Link, ListFailure, Skeleton } from "../../ui/index.ts";
import { audienceWords, sameAudience } from "./audience.ts";
import { Branches } from "./branches.tsx";
import { collectionName, collectionParam } from "./items.tsx";
import { useCollectionOnScreen } from "./trail.tsx";

/**
 * The collections in the sidebar as a tree that opens to the collection
 * being viewed, or the one that what is viewed is in, and marks it: the
 * root by its name, open to what it holds; then any collection whose parent
 * the person may not see (at the top, without the names of what is above
 * it); then "My items" with what it holds. Each says who can open it, and
 * each in it where that changes. Each level is read when it opens.
 */
export function CollectionTree() {
  const me = useMe();
  const tops = useQuery(apiQuery(collectionRoutes.tree));
  const current = useCollectionOnScreen();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set([ROOT_COLLECTION_ID]),
  );
  const ids = useId();

  const { id: currentId, isPage, path } = current;
  // From the top of the tree it is in, as this person's tree has it: below the last collection
  // above it that they may not see, which is in no list of theirs.
  const steps = useMemo(() => {
    if (!currentId || !path) return [];
    const hidden = path.findLastIndex((step) => step.name === null);
    return [...path.slice(hidden + 1).map((step) => step.id), currentId];
  }, [path, currentId]);
  const way = useMemo(
    () => new Map(steps.map((id, index) => [steps[index - 1] ?? "", id])),
    [steps],
  );
  useEffect(() => {
    // What is in it is shown where it is the page; what holds a question or dashboard is found.
    const opened = isPage ? steps : steps.slice(0, -1);
    setExpanded((now) => (opened.every((id) => now.has(id)) ? now : new Set([...now, ...opened])));
  }, [isPage, steps]);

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
    return (
      <ListFailure onRetry={() => void tops.refetch()} retrying={tops.isFetching}>
        {t("Collections could not be loaded.")}
      </ListFailure>
    );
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
    const above = ancestors.at(-1);
    const says = above === undefined || !sameAudience(above.audience, node.audience);
    // Who can open it describes the link (hidden from its name, which is the collection's alone).
    const described = `${ids}-${node.id}`;
    const Icon =
      node.id === me.user.personalCollectionId
        ? UserRound
        : node.hasChildren && expanded.has(node.id)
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
          aria-current={!isPage && node.id === currentId ? "true" : undefined}
          aria-describedby={says ? described : undefined}
        >
          <span className="app-nav__text">{nameOf(node)}</span>
          {says ? (
            <span
              className="app-audience"
              id={described}
              title={audienceWords(node, me)}
              aria-hidden
            >
              {audienceWords(node, me)}
            </span>
          ) : null}
        </Link>
      </>
    );
  };
  const inOrder = [root, ...restricted, personal].filter((node) => node !== undefined);

  return (
    <ul className="app-tree">
      <Branches
        nodes={inOrder}
        expanded={expanded}
        onToggle={toggle}
        row={row}
        nameOf={nameOf}
        way={way}
      />
    </ul>
  );
}
