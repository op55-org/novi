import {
  ADMIN_GROUP_ID,
  type CollectionNode,
  type ContentGrant,
  type ContentLevel,
  type ContentPermissions,
  collectionRoutes,
  type GroupSummary,
  permissionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { apiQuery, call } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import {
  Button,
  Combobox,
  EmptyState,
  ErrorState,
  IconButton,
  LoadMore,
  matches,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  useShownPart,
  useToast,
} from "../../../ui/index.ts";
import { isForbidden } from "../people/data.ts";
import { ListSkeleton, SearchField } from "../people/PeoplePage.tsx";
import { DraftBar } from "./DraftBar.tsx";
import {
  changesBetween,
  contentKey,
  type GrantChange,
  type GrantMap,
  grantMap,
  inheritedContentLevel,
  rebase,
  withContentLevel,
} from "./draft.ts";
import { PermissionsScreen } from "./PermissionsScreen.tsx";
import { contentChoices, contentLevelWords } from "./words.ts";

/** What each group may see and edit in the collections, from the top one down. */
export function CollectionPermissionsPage() {
  const permissions = useQuery(apiQuery(permissionRoutes.content));
  const tree = useQuery(apiQuery(collectionRoutes.tree));
  const error = permissions.error ?? tree.error;
  return (
    <PermissionsScreen view="collections">
      {permissions.isPending || tree.isPending ? (
        <ListSkeleton label={t("Loading permissions")} />
      ) : permissions.isError || tree.isError ? (
        isForbidden(error) ? (
          <EmptyState title={t("You don't have access to permissions")} />
        ) : (
          <ErrorState
            title={t("Novi could not load the permissions on collections")}
            error={error}
            onRetry={() => {
              void permissions.refetch();
              void tree.refetch();
            }}
            retrying={permissions.isRefetching || tree.isRefetching}
          />
        )
      ) : (
        <ContentGrantsEditor
          initial={permissions.data}
          collections={tree.data.collections.filter((node) => node.personalOwnerId === null)}
        />
      )}
    </PermissionsScreen>
  );
}

/** A collection as these screens place it: its name, its path, and its ancestors nearest first. */
interface Place {
  id: string;
  name: string;
  /** "Marketing / Campaigns": its path from under the top collection. */
  label: string;
  ancestors: string[];
}

function places(collections: readonly CollectionNode[]): Map<string, Place> {
  const byId = new Map(collections.map((node) => [node.id, node]));
  const out = new Map<string, Place>();
  for (const node of collections) {
    const ancestors: string[] = [];
    const names = [node.name];
    let parent = node.parentId;
    while (parent !== null && !ancestors.includes(parent)) {
      ancestors.push(parent);
      const up = byId.get(parent);
      if (!up) break;
      if (up.id !== ROOT_COLLECTION_ID) names.unshift(up.name);
      parent = up.parentId;
    }
    out.set(node.id, { id: node.id, name: node.name, label: names.join(" / "), ancestors });
  }
  return out;
}

interface Held {
  revision: number;
  read: GrantMap<ContentGrant>;
  held: GrantMap<ContentGrant>;
}

function ContentGrantsEditor({
  initial,
  collections,
}: {
  initial: ContentPermissions;
  collections: readonly CollectionNode[];
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [state, setState] = useState<Held>(() => {
    const read = grantMap(initial.grants, contentKey);
    return { revision: initial.revision, read, held: read };
  });
  const [announcement, setAnnouncement] = useState("");
  const [search, setSearch] = useState("");
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());
  const placeById = useMemo(() => places(collections), [collections]);
  const root = placeById.get(ROOT_COLLECTION_ID);
  const rootName = root?.name ?? t("The top collection");
  const groups = useMemo(
    () => initial.groups.filter((group) => group.id !== ADMIN_GROUP_ID),
    [initial.groups],
  );
  const groupName = (id: string) =>
    initial.groups.find((group) => group.id === id)?.name ?? t("A removed group");
  const placeName = (id: string) =>
    id === ROOT_COLLECTION_ID ? rootName : (placeById.get(id)?.label ?? t("a removed collection"));

  const changes = changesBetween(state.read, state.held);
  const changeWords = changes.map((change) => describeChange(change, groupName, placeName));
  const update = (next: Map<string, ContentGrant>, said: string) => {
    setState((current) => ({ ...current, held: next }));
    setAnnouncement(said);
  };
  const latest = () =>
    queryClient.fetchQuery({ ...apiQuery(permissionRoutes.content), staleTime: 0 });
  const found = useMemo(
    () => (search.trim() === "" ? groups : groups.filter((group) => matches(group.name, search))),
    [groups, search],
  );
  const part = useShownPart(found);

  return (
    <>
      {groups.length > 8 ? (
        <div className="perm-toolbar">
          <SearchField value={search} onChange={setSearch} label={t("Search groups")} />
        </div>
      ) : null}
      <ul className="perm-list" aria-label={t("Groups on collections")}>
        {part.shown.map((group) => (
          <GroupContent
            key={group.id}
            group={group}
            grants={state.held}
            placeById={placeById}
            rootName={rootName}
            placeName={placeName}
            added={added}
            onAdd={(key) => setAdded((current) => new Set(current).add(key))}
            onChange={update}
          />
        ))}
        {search.trim() === "" ? (
          <li className="perm-group">
            <p className="perm-sentence">
              {tRich("{group} can do everything", {
                group: <strong className="perm-group__name">{groupName(ADMIN_GROUP_ID)}</strong>,
              })}
            </p>
          </li>
        ) : null}
      </ul>
      <LoadMore hasMore={part.hasMore} onMore={part.more} />
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
      <DraftBar
        changes={changeWords}
        subject={t("the permissions on collections")}
        onSave={async () => {
          const saved = await call(permissionRoutes.replaceContent, {
            body: { revision: state.revision, grants: [...state.held.values()] },
          });
          queryClient.setQueryData(apiQuery(permissionRoutes.content).queryKey, saved);
          const read = grantMap(saved.grants, contentKey);
          setState({ revision: saved.revision, read, held: read });
          setAdded(new Set());
          toast({ tone: "success", title: t("Saved") });
        }}
        onDiscard={() => {
          const before = state.held;
          setState((current) => ({ ...current, held: current.read }));
          setAdded(new Set());
          toast({
            title: t("Discarded"),
            action: {
              label: t("Undo"),
              onAction: () => setState((current) => ({ ...current, held: before })),
            },
          });
        }}
        onTakeTheirs={async () => {
          const theirs = await latest();
          const read = grantMap(theirs.grants, contentKey);
          setState({ revision: theirs.revision, read, held: read });
          setAdded(new Set());
        }}
        onKeepMine={async () => {
          const theirs = await latest();
          const read = grantMap(theirs.grants, contentKey);
          setState({ revision: theirs.revision, read, held: rebase(read, changes) });
        }}
      />
    </>
  );
}

function describeChange(
  change: GrantChange<ContentGrant>,
  groupName: (id: string) => string,
  placeName: (id: string) => string,
): string {
  const grant = change.after ?? change.before;
  if (!grant) return "";
  const group = groupName(grant.groupId);
  const place = placeName(grant.collectionId);
  if (!change.after) {
    return grant.collectionId === ROOT_COLLECTION_ID
      ? t("{group} {level} {place}.", { group, level: contentLevelWords("none"), place })
      : t("{group} follows the wider grant on {place}.", { group, place });
  }
  return t("{group} {level} {place}.", {
    group,
    level: contentLevelWords(change.after.level),
    place,
  });
}

/** A group's sentence on the top collection, and under it each collection where it differs. */
function GroupContent({
  group,
  grants,
  placeById,
  rootName,
  placeName,
  added,
  onAdd,
  onChange,
}: {
  group: GroupSummary;
  grants: GrantMap<ContentGrant>;
  placeById: ReadonlyMap<string, Place>;
  rootName: string;
  placeName: (id: string) => string;
  added: ReadonlySet<string>;
  onAdd: (key: string) => void;
  onChange: (next: Map<string, ContentGrant>, said: string) => void;
}) {
  const level =
    grants.get(contentKey({ groupId: group.id, collectionId: ROOT_COLLECTION_ID }))?.level ??
    "none";
  const inherited = (id: string) =>
    inheritedContentLevel(grants, group.id, placeById.get(id)?.ancestors ?? [ROOT_COLLECTION_ID]);
  const exceptions = [...grants.values()]
    .filter(
      (grant) =>
        grant.groupId === group.id &&
        grant.collectionId !== ROOT_COLLECTION_ID &&
        (added.has(contentKey(grant)) || grant.level !== inherited(grant.collectionId)),
    )
    .sort((a, b) => placeName(a.collectionId).localeCompare(placeName(b.collectionId)));
  const said = (next: ContentLevel, place: string) =>
    t("{group} {level} {place}. Not saved yet.", {
      group: group.name,
      level: contentLevelWords(next),
      place,
    });
  return (
    <li className="perm-group">
      <div className="perm-group__head">
        <p className="perm-sentence">
          {tRich("{group} {level} {place}", {
            group: <strong className="perm-group__name">{group.name}</strong>,
            level: (
              <Select
                size="compact"
                className="perm-level"
                aria-label={t("What {group} may do in {place}", {
                  group: group.name,
                  place: rootName,
                })}
                value={level}
                onValueChange={(value) =>
                  onChange(
                    withContentLevel(
                      grants,
                      group.id,
                      ROOT_COLLECTION_ID,
                      value === "none" ? null : (value as ContentLevel),
                    ),
                    said(value as ContentLevel, rootName),
                  )
                }
                options={contentChoices()}
              />
            ),
            place: rootName,
          })}
        </p>
        <span className="perm-group__actions">
          <AddCollectionException
            group={group}
            grants={grants}
            placeById={placeById}
            inherited={inherited}
            onAdd={(collectionId, next) => {
              onAdd(contentKey({ groupId: group.id, collectionId }));
              onChange(
                withContentLevel(grants, group.id, collectionId, next),
                said(next, placeName(collectionId)),
              );
            }}
          />
        </span>
      </div>
      {exceptions.length > 0 ? (
        <ul
          className="perm-exceptions"
          aria-label={t("Exceptions for {group}", { group: group.name })}
        >
          {exceptions.map((grant) => {
            const place = placeName(grant.collectionId);
            return (
              <li key={contentKey(grant)} className="perm-exception">
                <div className="perm-exception__head">
                  <p className="perm-sentence">
                    {tRich("{level} {place}", {
                      level: (
                        <Select
                          size="compact"
                          className="perm-level"
                          aria-label={t("What {group} may do in {place}", {
                            group: group.name,
                            place,
                          })}
                          value={grant.level}
                          onValueChange={(value) =>
                            onChange(
                              withContentLevel(
                                grants,
                                group.id,
                                grant.collectionId,
                                value as ContentLevel,
                              ),
                              said(value as ContentLevel, place),
                            )
                          }
                          options={contentChoices()}
                        />
                      ),
                      place: <span className="perm-place">{place}</span>,
                    })}
                  </p>
                  <IconButton
                    size="compact"
                    label={t("Remove the exception for {group} on {place}", {
                      group: group.name,
                      place,
                    })}
                    icon={<X />}
                    onClick={() =>
                      onChange(
                        withContentLevel(grants, group.id, grant.collectionId, null),
                        t("{group} follows the wider grant on {place}. Not saved yet.", {
                          group: group.name,
                          place,
                        }),
                      )
                    }
                  />
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}

function AddCollectionException({
  group,
  grants,
  placeById,
  inherited,
  onAdd,
}: {
  group: GroupSummary;
  grants: GrantMap<ContentGrant>;
  placeById: ReadonlyMap<string, Place>;
  inherited: (id: string) => ContentLevel;
  onAdd: (collectionId: string, level: ContentLevel) => void;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<string | null>(null);
  const [level, setLevel] = useState<ContentLevel>("view");
  const options = [...placeById.values()]
    .filter(
      (each) =>
        each.id !== ROOT_COLLECTION_ID &&
        !grants.has(contentKey({ groupId: group.id, collectionId: each.id })),
    )
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((each) => ({ value: each.id, label: each.label }));
  if (options.length === 0) return null;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setPlace(null);
      }}
    >
      <PopoverTrigger asChild>
        <IconButton
          size="compact"
          label={t("Add an exception for {group}", { group: group.name })}
          icon={<Plus />}
        />
      </PopoverTrigger>
      <PopoverContent
        className="perm-add__panel"
        aria-label={t("An exception for {group}", { group: group.name })}
      >
        <form
          className="perm-condition"
          onSubmit={(event) => {
            event.preventDefault();
            if (place === null) return;
            onAdd(place, level);
            setOpen(false);
            setPlace(null);
          }}
        >
          <Combobox
            aria-label={t("Collection")}
            value={place}
            onValueChange={(id) => {
              setPlace(id);
              setLevel(inherited(id) === "view" ? "edit" : "view");
            }}
            options={options}
            placeholder={t("Choose a collection")}
            searchLabel={t("Search collections")}
          />
          <Select
            aria-label={t("What {group} may do there", { group: group.name })}
            size="compact"
            value={level}
            onValueChange={(value) => setLevel(value as ContentLevel)}
            options={contentChoices()}
          />
          <div className="perm-condition__actions">
            <Button type="submit" variant="primary" size="compact" disabled={place === null}>
              {t("Add")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
