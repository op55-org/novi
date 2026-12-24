import {
  ADMIN_GROUP_ID,
  type ContentGrant,
  type ContentLevel,
  type ContentPermissions,
  type GroupSummary,
  permissionRoutes,
  ROOT_COLLECTION_ID,
  resolveContentLevel,
} from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { apiQuery, call, useMe } from "../../../api/index.ts";
import { useLeaveSignal } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import {
  Button,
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
import { CollectionPicker } from "../../collections/CollectionPicker.tsx";
import { isForbidden } from "../people/data.ts";
import { ListSkeleton, SearchField } from "../people/PeoplePage.tsx";
import { DraftBar } from "./DraftBar.tsx";
import { contentKey, type GrantChange, type GrantMap, withContentLevel } from "./draft.ts";
import { PermissionsScreen } from "./PermissionsScreen.tsx";
import { useGrantDraft } from "./useGrantDraft.ts";
import { contentChoices, contentLevelWords } from "./words.ts";

/** What each group may see and edit in the collections, from the top one down. */
export function CollectionPermissionsPage() {
  const permissions = useQuery(apiQuery(permissionRoutes.content));
  const error = permissions.error;
  return (
    <PermissionsScreen view="collections">
      {permissions.isPending ? (
        <ListSkeleton label={t("Loading permissions")} />
      ) : permissions.data === undefined ? (
        isForbidden(error) ? (
          <EmptyState title={t("You don't have access to permissions")} />
        ) : (
          <ErrorState
            title={t("Novi could not load the permissions on collections")}
            error={error}
            onRetry={() => void permissions.refetch()}
            retrying={permissions.isRefetching}
          />
        )
      ) : (
        <ContentGrantsEditor initial={permissions.data} />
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

/** A collection's place from its name and the collections above it, from the root down. */
function placeOf(collection: {
  id: string;
  name: string;
  path: readonly { id: string; name: string }[];
}): Place {
  const above = collection.path.filter((step) => step.id !== ROOT_COLLECTION_ID);
  return {
    id: collection.id,
    name: collection.name,
    label: [...above.map((step) => step.name), collection.name].join(" / "),
    ancestors: collection.path.map((step) => step.id).reverse(),
  };
}

function ContentGrantsEditor({ initial }: { initial: ContentPermissions }) {
  const toast = useToast();
  const leaving = useLeaveSignal();
  const draft = useGrantDraft<ContentGrant, ContentPermissions>({
    initial,
    queryKey: apiQuery(permissionRoutes.content).queryKey,
    keyOf: contentKey,
    read: (signal) => call(permissionRoutes.content, undefined, { signal }),
    replace: (body, signal) => call(permissionRoutes.replaceContent, { body }, { signal }),
  });
  const [announcement, setAnnouncement] = useState("");
  const [search, setSearch] = useState("");
  // The collections grants are on, as the server names them, and those picked since.
  const [picked, setPicked] = useState<ReadonlyMap<string, Place>>(new Map());
  const placeById = useMemo(() => {
    const known = new Map(picked);
    for (const collection of initial.collections) known.set(collection.id, placeOf(collection));
    return known;
  }, [initial.collections, picked]);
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

  const changeWords = draft.changes.map((change) => describeChange(change, groupName, placeName));
  const update = (next: Map<string, ContentGrant>, said: string) => {
    draft.change(next);
    setAnnouncement(said);
  };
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
            grants={draft.held}
            placeById={placeById}
            rootName={rootName}
            placeName={placeName}
            onChange={update}
            onPicked={(place) => setPicked((now) => new Map(now).set(place.id, place))}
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
          await draft.save();
          toast({ tone: "success", title: t("Saved") });
        }}
        onDiscard={() => {
          const undo = draft.discard();
          toast({
            title: t("Discarded"),
            action: { label: t("Undo"), onAction: undo, until: leaving() },
          });
        }}
        onTakeTheirs={draft.takeTheirs}
        onKeepMine={draft.keepMine}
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

/**
 * A group's sentence on the top collection, and under it each of its
 * grants on a collection below. Every stored grant is listed: one that
 * gives what the collection would inherit is marked so, and is the
 * administrator's to remove.
 */
function GroupContent({
  group,
  grants,
  placeById,
  rootName,
  placeName,
  onChange,
  onPicked,
}: {
  group: GroupSummary;
  grants: GrantMap<ContentGrant>;
  placeById: ReadonlyMap<string, Place>;
  rootName: string;
  placeName: (id: string) => string;
  onChange: (next: Map<string, ContentGrant>, said: string) => void;
  /** A collection was picked for a new grant: where it is, to name it. */
  onPicked: (place: Place) => void;
}) {
  const level =
    grants.get(contentKey({ groupId: group.id, collectionId: ROOT_COLLECTION_ID }))?.level ??
    "none";
  // What the group has from the collections above, as the server resolves it.
  const inherited = (id: string) =>
    resolveContentLevel(
      [...grants.values()],
      new Set([group.id]),
      placeById.get(id)?.ancestors ?? [ROOT_COLLECTION_ID],
    );
  const exceptions = [...grants.values()]
    .filter((grant) => grant.groupId === group.id && grant.collectionId !== ROOT_COLLECTION_ID)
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
            onPicked={onPicked}
            onAdd={(collectionId, next) => {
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
          aria-label={t("Where {group}'s access differs", { group: group.name })}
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
                    {grant.level === inherited(grant.collectionId) ? (
                      <span className="perm-exception__same">{t("Changes nothing")}</span>
                    ) : null}
                  </p>
                  <IconButton
                    size="compact"
                    label={t("Remove {group}'s different access to {place}", {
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
  onPicked,
  onAdd,
}: {
  group: GroupSummary;
  grants: GrantMap<ContentGrant>;
  onPicked: (place: Place) => void;
  onAdd: (collectionId: string, level: ContentLevel) => void;
}) {
  const me = useMe();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<string | null>(null);
  const [level, setLevel] = useState<ContentLevel>("view");
  // Personal collections take no grants: they are not offered, nor opened.
  const personal = useMemo(() => new Set([me.user.personalCollectionId]), [me]);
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
          label={t("Different access to a collection for {group}", { group: group.name })}
          icon={<Plus />}
        />
      </PopoverTrigger>
      <PopoverContent
        className="perm-add__panel"
        aria-label={t("Different access for {group}", { group: group.name })}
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
          <CollectionPicker
            aria-label={t("Collection")}
            value={place}
            exclude={personal}
            choosable={(node) =>
              node.id !== ROOT_COLLECTION_ID &&
              node.personalOwnerId === null &&
              !grants.has(contentKey({ groupId: group.id, collectionId: node.id }))
            }
            onValueChange={(id, picked) => {
              const chosen = placeOf(picked);
              onPicked(chosen);
              setPlace(id);
              // What the group has from the collections above it, as the server resolves it.
              const above = resolveContentLevel(
                [...grants.values()],
                new Set([group.id]),
                chosen.ancestors,
              );
              setLevel(above === "view" ? "edit" : "view");
            }}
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
