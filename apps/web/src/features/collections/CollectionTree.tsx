import { collectionRoutes, ROOT_COLLECTION_ID } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useMatchRoute } from "@tanstack/react-router";
import { ChevronRight, Folder, FolderOpen, UserRound } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Link, Skeleton } from "../../ui/index.ts";
import {
  ancestry,
  childrenByParent,
  collectionIdFromParam,
  collectionName,
  collectionParam,
} from "./items.tsx";

/**
 * The collections in the sidebar, every one the person may see, as a tree
 * that opens to the collection being viewed: what the root holds, then any
 * collection whose parent they may not see (at the top, without the names
 * of what is above it), then "My items" with what it holds.
 */
export function CollectionTree() {
  const me = useMe();
  const tree = useQuery(apiQuery(collectionRoutes.tree));
  const matchRoute = useMatchRoute();
  const match = matchRoute({ to: "/collection/$id", fuzzy: false });
  const currentId = match ? collectionIdFromParam(match.id) : null;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const nodes = tree.data?.collections ?? [];
  const children = useMemo(() => childrenByParent(nodes), [nodes]);

  // Open the tree down to the collection being viewed, and show what it holds.
  useEffect(() => {
    if (!currentId || nodes.length === 0) return;
    const path = ancestry(nodes, currentId);
    setExpanded((current) =>
      path.every((id) => current.has(id)) ? current : new Set([...current, ...path]),
    );
  }, [currentId, nodes]);

  if (tree.isPending) {
    return (
      <div className="app-tree__loading" aria-hidden>
        <Skeleton width="70%" />
        <Skeleton width="55%" />
        <Skeleton width="62%" />
      </div>
    );
  }
  if (tree.isError) {
    return <p className="app-tree__error">{t("Collections could not be loaded.")}</p>;
  }

  const toggle = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const personal = nodes.find((node) => node.id === me.user.personalCollectionId);
  const seen = new Set(nodes.map((node) => node.id));
  // What the root holds, and what is under a collection the person may not see.
  const top = [
    ...(children.get(ROOT_COLLECTION_ID) ?? []),
    ...nodes
      .filter(
        (node) =>
          node.parentId !== null &&
          node.parentId !== ROOT_COLLECTION_ID &&
          !seen.has(node.parentId),
      )
      .sort((a, b) => a.name.localeCompare(b.name)),
  ];

  return (
    <ul className="app-tree">
      {top.map((node) => (
        <TreeNode
          key={node.id}
          id={node.id}
          name={node.name}
          childrenOf={children}
          expanded={expanded}
          onToggle={toggle}
          depth={0}
        />
      ))}
      {personal ? (
        <TreeNode
          id={personal.id}
          name={collectionName(personal, me)}
          personal
          childrenOf={children}
          expanded={expanded}
          onToggle={toggle}
          depth={0}
        />
      ) : null}
    </ul>
  );
}

interface TreeNodeProps {
  id: string;
  name: string;
  /** The person's own collection, drawn with their icon. */
  personal?: boolean;
  childrenOf: Map<string | null, { id: string; name: string }[]>;
  expanded: ReadonlySet<string>;
  onToggle: (id: string) => void;
  depth: number;
}

function TreeNode({
  id,
  name,
  personal = false,
  childrenOf,
  expanded,
  onToggle,
  depth,
}: TreeNodeProps) {
  const groupId = useId();
  const kids = childrenOf.get(id) ?? [];
  const open = expanded.has(id);
  const Icon = personal ? UserRound : open ? FolderOpen : Folder;
  return (
    <li>
      <div className="app-tree__row">
        {kids.length > 0 ? (
          <button
            type="button"
            className="app-tree__toggle"
            aria-expanded={open}
            aria-controls={groupId}
            aria-label={
              open ? t("Hide what is in {name}", { name }) : t("Show what is in {name}", { name })
            }
            onClick={() => onToggle(id)}
          >
            <ChevronRight aria-hidden />
          </button>
        ) : null}
        <Icon className="app-tree__icon" aria-hidden />
        <Link
          to="/collection/$id"
          params={{ id: collectionParam(id) }}
          className="app-nav__item"
          data-quiet=""
          activeOptions={{ exact: true }}
        >
          <span className="app-nav__text">{name}</span>
        </Link>
      </div>
      {kids.length > 0 && open && depth < 20 ? (
        <ul id={groupId}>
          {kids.map((kid) => (
            <TreeNode
              key={kid.id}
              id={kid.id}
              name={kid.name}
              childrenOf={childrenOf}
              expanded={expanded}
              onToggle={onToggle}
              depth={depth + 1}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
