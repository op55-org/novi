import {
  type CollectionMatch,
  type CollectionNode,
  collectionRoutes,
  searchRoutes,
} from "@novi/core";
import { type InfiniteData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronsUpDown, Folder, Search, UserRound } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { apiKey, apiQuery, useListParts, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  cx,
  LoadMore,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  useFieldControl,
} from "../../ui/index.ts";
import { type Audienced, audienceWords, sameAudience } from "./audience.ts";
import { Branches } from "./branches.tsx";
import { collectionName } from "./items.tsx";

/** A collection chosen in the picker: its name, who can open it, and the collections above it. */
export interface PickedCollection extends Audienced {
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

/** How long typing rests before the server is asked, in milliseconds. */
const SEARCH_REST_MS = 200;

/**
 * Chooses a collection: the tree as the sidebar shows it, a level at a
 * time, in a list that opens from the field, or what the server's search
 * finds as the person types, a part at a time. Each collection the person
 * may add to is a choice, and each says who can open what is in it: the
 * chosen one in the field, those in the tree where it differs from the one
 * they are in, and every search result. Loading, a failure to load (with
 * Retry), and no collection to choose are each said in a few words.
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
  const [typed, setTyped] = useState("");
  const chosen = useChosen(value, picked);
  const ids = useId();

  const nodes = tops.data?.collections ?? [];
  const failed = tops.isError && tops.data === undefined;
  const nothing =
    tops.data !== undefined &&
    !nodes.some((node) => node.hasChildren || (choosable(node) && !exclude?.has(node.id)));
  const nameOf = (node: Pick<CollectionNode, "id" | "name" | "personalOwnerId">) =>
    collectionName(node, me);
  const toggle = (nodeId: string) =>
    setExpanded((now) => {
      const next = new Set(now);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });

  const choose = (node: CollectionNode, path: PickedCollection["path"]) => {
    const next: PickedCollection = {
      id: node.id,
      name: nameOf(node),
      path,
      personalOwnerId: node.personalOwnerId,
      audience: node.audience,
    };
    setPicked(next);
    onValueChange(node.id, next);
    setOpen(false);
  };

  const choice = (node: CollectionNode, path: PickedCollection["path"], audience: boolean) => {
    const can = choosable(node) && !exclude?.has(node.id);
    const Icon = node.id === me.user.personalCollectionId ? UserRound : Folder;
    // Who can open it describes the choice (hidden from its name, which is the collection's alone).
    const described = `${ids}-${node.id}`;
    return (
      <button
        type="button"
        className="app-picker-tree__choice"
        aria-pressed={node.id === value}
        aria-describedby={audience ? described : undefined}
        disabled={!can}
        onClick={() => choose(node, path)}
      >
        <Icon className="app-tree__icon" aria-hidden />
        <span className="app-nav__text">{nameOf(node)}</span>
        {audience ? (
          <span className="app-audience" id={described} aria-hidden>
            {audienceWords(node, me)}
          </span>
        ) : null}
      </button>
    );
  };
  // In the tree, a collection says who can open it where that differs from the one it is in.
  const row = (node: CollectionNode, ancestors: readonly CollectionNode[]) => {
    const above = ancestors.at(-1);
    return choice(
      node,
      ancestors.map((step) => ({ id: step.id, name: nameOf(step) })),
      above === undefined || !sameAudience(above.audience, node.audience),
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
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setTyped("");
        }}
      >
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
            <span className="ui-combobox__value app-picker__value">
              <span>{chosen.name}</span>
              {chosen.who ? (
                <span className="app-audience">
                  <span className="visually-hidden">, </span>
                  {audienceWords(chosen.who, me)}
                </span>
              ) : null}
            </span>
          ) : (
            <span className="ui-input__placeholder">{placeholder}</span>
          )}
          <ChevronsUpDown aria-hidden />
        </PopoverTrigger>
        <PopoverContent padding="none" className="app-picker-tree" aria-label={t("Collections")}>
          <div className="app-picker-tree__search">
            <span className="ui-input ui-input--affixed" data-size="compact">
              <span className="ui-input__icon" aria-hidden>
                <Search />
              </span>
              <input
                type="search"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                aria-label={t("Search collections")}
                placeholder={t("Search collections")}
              />
            </span>
          </div>
          {typed.trim() === "" ? (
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
          ) : (
            <Found
              words={typed.trim()}
              choice={(match) =>
                choice(
                  match,
                  match.path.map((step) => ({
                    id: step.id,
                    name: step.name ?? t("Restricted collection"),
                  })),
                  true,
                )
              }
            />
          )}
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

/** The words after typing has rested, so each key does not ask the server. */
function useRested(words: string): string {
  const [rested, setRested] = useState(words);
  useEffect(() => {
    const timer = window.setTimeout(() => setRested(words), SEARCH_REST_MS);
    return () => window.clearTimeout(timer);
  }, [words]);
  return rested;
}

/** What the server's search finds, a part at a time, each with where it is. */
function Found({
  words,
  choice,
}: {
  words: string;
  choice: (match: CollectionMatch) => ReactNode;
}) {
  const me = useMe();
  const rested = useRested(words);
  const parts = useListParts(
    searchRoutes.collections,
    { query: { q: rested } },
    (answer) => answer.collections,
    { enabled: rested !== "" },
  );
  if (parts.isPending || rested !== words) {
    return (
      <div className="app-tree__loading" aria-hidden>
        <Skeleton width="60%" />
        <Skeleton width="45%" />
      </div>
    );
  }
  if (parts.error && parts.items.length === 0) {
    return (
      <div className="app-tree__error">
        <span>{t("Novi could not search the collections.")}</span>{" "}
        <Button size="compact" variant="quiet" onClick={parts.refetch}>
          {t("Retry")}
        </Button>
      </div>
    );
  }
  if (parts.items.length === 0) {
    return (
      <p className="app-tree__error" role="status">
        {t("No collection matches.")}
      </p>
    );
  }
  return (
    <ul className="app-tree app-picker-tree__found">
      {parts.items.map((match) => (
        <li key={match.id}>
          <div className="app-tree__row">{choice(match)}</div>
          {match.path.length > 0 ? (
            <span className="app-picker-tree__where">
              {match.path
                .map((step) =>
                  step.name === null
                    ? t("Restricted collection")
                    : collectionName(
                        { id: step.id, name: step.name, personalOwnerId: match.personalOwnerId },
                        me,
                      ),
                )
                .join(" / ")}
            </span>
          ) : null}
        </li>
      ))}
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

/**
 * The chosen collection's name and who can open it: as it was picked, or
 * as a list this page read already shows it (the tree's tops, a level
 * opened, the page of a collection); read only when none does.
 */
function useChosen(
  value: string | null,
  picked: PickedCollection | null,
): { name: string; who: Audienced | null } | null {
  const me = useMe();
  const queryClient = useQueryClient();
  let known: { name: string; who: Audienced } | null = null;
  if (value !== null && picked?.id === value) known = { name: picked.name, who: picked };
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
    if (node) known = { name: collectionName(node, me), who: node };
  }
  const read = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: value ?? "" } }),
    enabled: value !== null && known === null,
  });
  if (value === null) return null;
  if (known) return known;
  return read.data ? { name: collectionName(read.data, me), who: read.data } : null;
}
