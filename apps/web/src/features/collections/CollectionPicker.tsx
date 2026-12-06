import { type CollectionNode, collectionRoutes } from "@novi/core";
import { type InfiniteData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronsUpDown, Folder, UserRound } from "lucide-react";
import { useState } from "react";
import { apiKey, apiQuery, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  cx,
  Popover,
  PopoverContent,
  PopoverTrigger,
  useFieldControl,
} from "../../ui/index.ts";
import { Branches } from "./branches.tsx";
import { collectionName } from "./items.tsx";

/** A collection chosen in the picker: its name, and the collections above it that the tree showed. */
export interface PickedCollection {
  id: string;
  name: string;
  /** From the top of the tree down to the collection it is in. */
  path: { id: string; name: string }[];
}

export interface CollectionPickerProps {
  value: string | null;
  onValueChange: (id: string, picked: PickedCollection) => void;
  /** Collections that cannot be chosen or opened: the one being moved. */
  exclude?: ReadonlySet<string>;
  /** Whether a collection may be chosen; by default, one the person may add to. */
  choosable?: (node: CollectionNode) => boolean;
  /** What to say when no collection can be chosen. */
  noneText?: string;
  invalid?: boolean;
  id?: string;
  "aria-label"?: string;
}

/**
 * Chooses a collection: the tree as the sidebar shows it, a level at a
 * time, in a list that opens from the field; each collection the person
 * may add to is a choice, and each that holds others opens to them.
 * Loading, a failure to load (with Retry), and no collection to choose are
 * each said in a few words.
 */
export function CollectionPicker({
  value,
  onValueChange,
  exclude,
  choosable = (node) => node.canEdit,
  noneText = t("No collection you can add to."),
  invalid,
  id,
  "aria-label": ariaLabel,
}: CollectionPickerProps) {
  const me = useMe();
  const field = useFieldControl({ id, invalid });
  const tops = useQuery(apiQuery(collectionRoutes.tree));
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [picked, setPicked] = useState<PickedCollection | null>(null);
  const chosen = useChosenName(value, picked);

  const nodes = tops.data?.collections ?? [];
  const failed = tops.isError && tops.data === undefined;
  const nothing =
    tops.data !== undefined &&
    !nodes.some((node) => node.hasChildren || (choosable(node) && !exclude?.has(node.id)));
  const nameOf = (node: CollectionNode) => collectionName(node, me);
  const toggle = (nodeId: string) =>
    setExpanded((now) => {
      const next = new Set(now);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });

  const row = (node: CollectionNode, ancestors: readonly CollectionNode[]) => {
    const can = choosable(node) && !exclude?.has(node.id);
    const Icon = node.id === me.user.personalCollectionId ? UserRound : Folder;
    return (
      <button
        type="button"
        className="app-picker-tree__choice"
        aria-pressed={node.id === value}
        disabled={!can}
        onClick={() => {
          const next = {
            id: node.id,
            name: nameOf(node),
            path: ancestors.map((step) => ({ id: step.id, name: nameOf(step) })),
          };
          setPicked(next);
          onValueChange(node.id, next);
          setOpen(false);
        }}
      >
        <Icon className="app-tree__icon" aria-hidden />
        <span className="app-nav__text">{nameOf(node)}</span>
      </button>
    );
  };

  const placeholder = tops.isPending
    ? t("Loading collections…")
    : failed
      ? t("Novi could not load the collections.")
      : nothing
        ? noneText
        : t("Choose a collection");
  return (
    <div className="app-picker">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          id={field.id}
          aria-label={ariaLabel}
          aria-describedby={field["aria-describedby"]}
          aria-invalid={field["aria-invalid"]}
          aria-haspopup="dialog"
          disabled={tops.isPending || failed || nothing}
          className={cx("ui-input", "ui-input--trigger")}
        >
          {value !== null && chosen !== null && !failed ? (
            <span className="ui-combobox__value">
              <span>{chosen}</span>
            </span>
          ) : (
            <span className="ui-input__placeholder">{placeholder}</span>
          )}
          <ChevronsUpDown aria-hidden />
        </PopoverTrigger>
        <PopoverContent padding="none" className="app-picker-tree" aria-label={t("Collections")}>
          <ul className="app-tree">
            <Branches
              nodes={nodes}
              expanded={expanded}
              onToggle={toggle}
              row={row}
              nameOf={nameOf}
              closed={exclude}
            />
          </ul>
        </PopoverContent>
      </Popover>
      {failed ? (
        <Button size="compact" loading={tops.isFetching} onClick={() => void tops.refetch()}>
          {t("Retry")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The name of the chosen collection: as it was picked, or as a list this
 * page read already shows it (the tree's tops, a level opened, the page of
 * a collection); read only when none does.
 */
function useChosenName(value: string | null, picked: PickedCollection | null): string | null {
  const me = useMe();
  const queryClient = useQueryClient();
  let known: string | null = null;
  if (value !== null && picked?.id === value) known = picked.name;
  if (value !== null && known === null) {
    const tops = queryClient.getQueryData<{ collections: CollectionNode[] }>(
      apiKey(collectionRoutes.tree),
    );
    const seen = [
      ...(tops?.collections ?? []),
      ...queryClient
        .getQueriesData<InfiniteData<{ collections: CollectionNode[] }>>({
          queryKey: apiKey(collectionRoutes.children),
        })
        .flatMap(([, data]) => data?.pages.flatMap((page) => page.collections) ?? []),
    ];
    const node = seen.find((each) => each.id === value);
    if (node) known = collectionName(node, me);
  }
  const read = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: value ?? "" } }),
    enabled: value !== null && known === null,
  });
  if (value === null) return null;
  return known ?? (read.data ? collectionName(read.data, me) : null);
}
