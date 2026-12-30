import { type CollectionNode, collectionRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useId } from "react";
import { apiQuery, useListParts } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { ListFailure, LoadMore, Skeleton } from "../../ui/index.ts";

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
  /**
   * The collections on the way to the one on screen, each by the one it is
   * in: a level shows its own though the part it comes in is not read yet.
   */
  way?: ReadonlyMap<string, string>;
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
  way,
}: Omit<BranchesProps, "nodes"> & { node: CollectionNode }) {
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
          way={way}
        />
      ) : null}
    </li>
  );
}

/**
 * What one collection holds, a part at a time. The one the page is in, or
 * is, stands past the end of what is read until its own part comes, which
 * is where its name puts it. Meanwhile more is read only when asked for:
 * what a scroll brought would push it away from who scrolled to it.
 */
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
  const next = rest.way?.get(id);
  const further =
    next !== undefined && parts.boundary !== null && !parts.items.some((node) => node.id === next);
  const { data: ahead } = useQuery({
    ...apiQuery(collectionRoutes.node, { params: { id: next ?? "" } }),
    enabled: further,
  });
  if (parts.isPending) {
    return (
      <div className="app-tree__loading" aria-hidden>
        <Skeleton width="60%" />
      </div>
    );
  }
  if (parts.firstError && parts.items.length === 0) {
    return (
      <ListFailure onRetry={parts.refetch} retrying={parts.refetching}>
        {t("Collections could not be loaded.")}
      </ListFailure>
    );
  }
  const branch = (node: CollectionNode) => <Branch key={node.id} {...rest} node={node} />;
  const past = further ? ahead : undefined;
  // One list by key, so the one past the end stays the same row as its part comes.
  return (
    <ul id={groupId}>
      {[
        ...parts.items.map(branch),
        parts.boundary ? (
          <li key="more">
            <LoadMore boundary={parts.boundary} onlyPressed={past !== undefined} />
          </li>
        ) : null,
        past ? branch(past) : null,
      ]}
    </ul>
  );
}
