import {
  type CollectionMatch,
  type CollectionNode,
  collectionRoutes,
  searchRoutes,
} from "@novi/core";
import { notifyManager, type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronsUpDown, Folder, UserRound } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from "react";
import { apiKey, apiQuery, searchWords, useListParts, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  cx,
  ListFailure,
  LoadMore,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchField,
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
 * Retry), and no collection to choose are each said in a few words. The
 * chosen one is shown whenever anything the page read says what it is: a
 * tree that failed is said where its choices would be. A form that puts
 * something in it asks `useShownCollection` whether it is shown.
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
  const { shown, reading, reread } = useShownCollection(value, picked);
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

  const placeholder =
    tops.isPending || reading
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
          disabled={nothing || (shown === null && tops.data === undefined)}
          className={cx("ui-input", "ui-input--trigger")}
        >
          {shown ? (
            <span className="ui-combobox__value app-picker__value">
              <span>{shown.name}</span>
              <span className="app-audience">
                <span className="visually-hidden">, </span>
                {audienceWords(shown.who, me)}
              </span>
            </span>
          ) : (
            <span className="ui-input__placeholder">{placeholder}</span>
          )}
          <ChevronsUpDown aria-hidden />
        </PopoverTrigger>
        <PopoverContent padding="none" className="app-picker-tree" aria-label={t("Collections")}>
          <div className="app-picker-tree__search">
            <SearchField
              size="compact"
              value={typed}
              onValueChange={setTyped}
              aria-label={t("Search collections")}
              placeholder={t("Search collections")}
            />
          </div>
          {typed.trim() === "" ? (
            failed ? (
              <ListFailure onRetry={() => void tops.refetch()}>
                {t("Novi could not load the collections.")}
              </ListFailure>
            ) : tops.data === undefined ? (
              <Reading />
            ) : (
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
            )
          ) : (
            <Found
              words={searchWords(typed)}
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
      {failed && shown === null && !reading ? (
        <Button
          size="compact"
          onClick={() => {
            void tops.refetch();
            reread();
          }}
        >
          {t("Retry")}
        </Button>
      ) : null}
    </div>
  );
}

/** Where the choices will be, while they are read. */
function Reading() {
  return (
    <div className="app-tree__loading" aria-hidden>
      <Skeleton width="60%" />
      <Skeleton width="45%" />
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
  if (parts.isPending || rested !== words) return <Reading />;
  if (parts.firstError && parts.items.length === 0) {
    return (
      <ListFailure onRetry={parts.refetch} retrying={parts.refetching}>
        {t("Novi could not search the collections.")}
      </ListFailure>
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
      {parts.boundary ? (
        <li>
          <LoadMore boundary={parts.boundary} />
        </li>
      ) : null}
    </ul>
  );
}

/** The collection in a list this page has read: the tree's tops, or a level opened in it. */
function listedCollection(queryClient: QueryClient, id: string): CollectionNode | undefined {
  type Listed = { collections: CollectionNode[] };
  return [
    queryClient.getQueryData<Listed>(apiKey(collectionRoutes.tree)),
    ...queryClient
      .getQueriesData<Listed>({ queryKey: apiKey(collectionRoutes.children) })
      .map(([, data]) => data),
  ]
    .flatMap((data) => data?.collections ?? [])
    .find((node) => node.id === id);
}

/**
 * What a picker's field shows of the collection it holds: its name and who
 * can open it, as it was `picked`, as a list this page read has it, or by
 * a read of its own, which is asked only when neither says; null when
 * nothing does. What a dialog puts somewhere is seen by whoever can open
 * that place, so its save acts only on one that is `shown`, and waits
 * while `reading`. The dialog and its picker give the same `value` and
 * `picked`, and so agree.
 */
export function useShownCollection(
  value: string | null,
  picked: PickedCollection | null,
): { shown: { name: string; who: Audienced } | null; reading: boolean; reread: () => void } {
  const me = useMe();
  const queryClient = useQueryClient();
  const chosen = value !== null && picked?.id === value ? picked : null;
  const listed = useSyncExternalStore(
    useCallback(
      (changed: () => void) =>
        queryClient.getQueryCache().subscribe(notifyManager.batchCalls(changed)),
      [queryClient],
    ),
    () => (value === null ? undefined : listedCollection(queryClient, value)),
  );
  const asked = value !== null && chosen === null && listed === undefined;
  const read = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: value ?? "" } }),
    enabled: asked,
  });
  const found = value === null ? undefined : (listed ?? read.data);
  return {
    shown: chosen
      ? { name: chosen.name, who: chosen }
      : found
        ? { name: collectionName(found, me), who: found }
        : null,
    reading: asked && read.isPending,
    reread: () => {
      if (asked) void read.refetch();
    },
  };
}
