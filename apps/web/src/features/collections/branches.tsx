import { type CollectionNode, collectionRoutes } from "@novi/core";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useId } from "react";
import { useListParts } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Button, LoadMore, Skeleton } from "../../ui/index.ts";

/**
 * The collection tree a level at a time, as the sidebar and the collection
 * picker show it: each collection that holds others opens to them, read a
 * part at a time as the list scrolls, so a tree of any size draws only
 * what is open.
 */

export interface BranchesProps {
  nodes: readonly CollectionNode[];
  expanded: ReadonlySet<string>;
  onToggle: (id: string) => void;
  /** What a collection's row shows: a link in the sidebar, a choice in a picker. */
  row: (node: CollectionNode, ancestors: readonly CollectionNode[]) => ReactNode;
  /** How a collection is named, for its toggle. */
  nameOf: (node: CollectionNode) => string;
  /** Collections that do not open: the one being moved. */
  closed?: ReadonlySet<string>;
  /** The collections above these, nearest last. */
  ancestors?: readonly CollectionNode[];
  depth?: number;
}

/** Collections as rows of a tree; each that is open shows what it holds. */
export function Branches(props: BranchesProps) {
  return (
    <>
      {props.nodes.map((node) => (
        <Branch key={node.id} {...props} node={node} />
      ))}
    </>
  );
}

function Branch({
  node,
  expanded,
  onToggle,
  row,
  nameOf,
  closed,
  ancestors = [],
  depth = 0,
}: BranchesProps & { node: CollectionNode }) {
  const groupId = useId();
  const opens = node.hasChildren && !closed?.has(node.id) && depth < 30;
  const open = opens && expanded.has(node.id);
  const name = nameOf(node);
  return (
    <li>
      <div className="app-tree__row">
        {opens ? (
          <button
            type="button"
            className="app-tree__toggle"
            aria-expanded={open}
            aria-controls={open ? groupId : undefined}
            aria-label={
              open ? t("Hide what is in {name}", { name }) : t("Show what is in {name}", { name })
            }
            onClick={() => onToggle(node.id)}
          >
            <ChevronRight aria-hidden />
          </button>
        ) : null}
        {row(node, ancestors)}
      </div>
      {open ? (
        <Children
          id={node.id}
          groupId={groupId}
          expanded={expanded}
          onToggle={onToggle}
          row={row}
          nameOf={nameOf}
          closed={closed}
          ancestors={[...ancestors, node]}
          depth={depth + 1}
        />
      ) : null}
    </li>
  );
}

/** What one collection holds, a part at a time. */
function Children({
  id,
  groupId,
  ...rest
}: Omit<BranchesProps, "nodes"> & { id: string; groupId: string }) {
  const parts = useListParts(
    collectionRoutes.children,
    { params: { id } },
    (answer) => answer.collections,
  );
  if (parts.isPending) {
    return (
      <div className="app-tree__loading" aria-hidden>
        <Skeleton width="60%" />
      </div>
    );
  }
  if (parts.error && parts.items.length === 0) {
    return (
      <div className="app-tree__error">
        <span>{t("Collections could not be loaded.")}</span>{" "}
        <Button size="compact" variant="quiet" onClick={parts.refetch}>
          {t("Retry")}
        </Button>
      </div>
    );
  }
  return (
    <ul id={groupId}>
      <Branches {...rest} nodes={parts.items} />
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
    </ul>
  );
}
