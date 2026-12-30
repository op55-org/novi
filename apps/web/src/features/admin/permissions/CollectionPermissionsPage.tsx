import {
  type ContentGrant,
  ContentGrantIndex,
  type ContentLevel,
  type ContentPermissions,
  type GroupSummary,
  permissionRoutes,
  ROOT_COLLECTION_ID,
  resolveContentLevel,
} from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useCallback, useContext, useMemo, useState } from "react";
import { apiQuery, call, isForbidden, keptRead, useMe } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import {
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
} from "../../../ui/index.ts";
import { CollectionPicker } from "../../collections/CollectionPicker.tsx";
import { ListSkeleton } from "../people/PeoplePage.tsx";
import { contentKey, type GrantChange, type GrantMap, withContentLevel } from "./draft.ts";
import { ExceptionList, useAfterRemoval } from "./ExceptionList.tsx";
import { GoToContext, type WantedGrant } from "./effects.tsx";
import { GrantsEditor, groupNames } from "./GrantsEditor.tsx";
import { PermissionsScreen } from "./PermissionsScreen.tsx";
import { useGrantDraft } from "./useGrantDraft.ts";
import { contentChoices, contentLevelWords, heldWords } from "./words.ts";

/** What each group may see and edit in the collections, from the top one down. */
export function CollectionPermissionsPage() {
  const permissions = useQuery(apiQuery(permissionRoutes.content));
  const kept = keptRead(permissions);
  return (
    <PermissionsScreen view="collections" unread={kept.unread}>
      {kept.state === "pending" ? (
        <ListSkeleton label={t("Loading permissions")} />
      ) : kept.state === "lost" ? (
        isForbidden(kept.error) ? (
          <EmptyState title={t("You don't have access to permissions")} />
        ) : (
          <ErrorState
            title={t("Novi could not load the permissions on collections")}
            error={kept.error}
            onRetry={kept.retry}
            retrying={kept.retrying}
          />
        )
      ) : (
        <ContentGrantsEditor initial={kept.data} />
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
  const draft = useGrantDraft<ContentGrant, ContentPermissions>({
    initial,
    queryKey: apiQuery(permissionRoutes.content).queryKey,
    keyOf: contentKey,
    read: (signal) => call(permissionRoutes.content, undefined, { signal }),
    replace: (body) => call(permissionRoutes.replaceContent, { body }),
  });
  const { shown, reads } = draft;
  const [announcement, setAnnouncement] = useState("");
  // The collections grants are on, as the server names them, and those picked since.
  const [picked, setPicked] = useState<ReadonlyMap<string, Place>>(new Map());
  const placeById = useMemo(() => {
    const known = new Map(picked);
    for (const read of reads)
      for (const collection of read.collections) known.set(collection.id, placeOf(collection));
    return known;
  }, [reads, picked]);
  const root = placeById.get(ROOT_COLLECTION_ID);
  const rootName = root?.name ?? t("The top collection");
  const groupName = groupNames(shown.groups);
  // The same until what names the collections changes: each group's list is kept with it.
  const placeName = useCallback(
    (id: string) =>
      id === ROOT_COLLECTION_ID
        ? rootName
        : (placeById.get(id)?.label ?? t("a removed collection")),
    [placeById, rootName],
  );

  const changes = draft.changes;
  const changed = useMemo(() => new Set(changes.map((change) => change.key)), [changes]);
  const changeWords = changes.map((change) => describeChange(change, groupName, placeName));
  const update = (next: Map<string, ContentGrant>, said: string) => {
    draft.change(next);
    setAnnouncement(said);
  };

  return (
    <GrantsEditor
      draft={draft}
      groups={shown.groups}
      label={t("Groups on collections")}
      subject={t("the permissions on collections")}
      changes={changeWords}
      said={announcement}
    >
      {(group, wanted) => (
        <GroupContent
          key={group.id}
          wanted={wanted}
          group={group}
          grants={draft.held}
          changed={changed}
          placeById={placeById}
          rootName={rootName}
          placeName={placeName}
          onChange={update}
          onSay={setAnnouncement}
          onPicked={(place) => setPicked((now) => new Map(now).set(place.id, place))}
        />
      )}
    </GrantsEditor>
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
  wanted,
  group,
  grants,
  changed,
  placeById,
  rootName,
  placeName,
  onChange,
  onSay,
  onPicked,
}: {
  /** A grant of the group's to draw, wherever it is in its list. */
  wanted: WantedGrant | null;
  group: GroupSummary;
  grants: GrantMap<ContentGrant>;
  /** The keys of the grants with a change not saved yet. */
  changed: ReadonlySet<string>;
  placeById: ReadonlyMap<string, Place>;
  rootName: string;
  placeName: (id: string) => string;
  onChange: (next: Map<string, ContentGrant>, said: string) => void;
  /** Says something that changed nothing, for whoever hears the page. */
  onSay: (said: string) => void;
  /** A collection was picked for a new grant: where it is, to name it. */
  onPicked: (place: Place) => void;
}) {
  const level =
    grants.get(contentKey({ groupId: group.id, collectionId: ROOT_COLLECTION_ID }))?.level ??
    "none";
  const own = useMemo(
    () => new ContentGrantIndex([...grants.values()].filter((grant) => grant.groupId === group.id)),
    [grants, group.id],
  );
  // What the group has from the collections above, as the server resolves it.
  const inherited = (id: string) =>
    resolveContentLevel(
      own,
      new Set([group.id]),
      placeById.get(id)?.ancestors ?? [ROOT_COLLECTION_ID],
    );
  const changesNothing = (grant: ContentGrant) => grant.level === inherited(grant.collectionId);
  const exceptions = useMemo(
    () =>
      own.grants
        .filter((grant) => grant.collectionId !== ROOT_COLLECTION_ID)
        .sort((a, b) => placeName(a.collectionId).localeCompare(placeName(b.collectionId))),
    [own, placeName],
  );
  const goTo = useContext(GoToContext);
  const target = (collectionId: string): WantedGrant => ({
    groupId: group.id,
    target: contentKey({ groupId: group.id, collectionId }),
  });
  const { item, removed } = useAfterRemoval(exceptions);
  const said = (next: ContentLevel, place: string) =>
    t("{group} {level} {place}. Not saved yet.", {
      group: group.name,
      level: contentLevelWords(next),
      place,
    });
  return (
    <li className="perm-group" ref={item}>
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
              // Shown where the list would not draw it; the keyboard stays with the picker's button.
              goTo(target(collectionId), { focus: false });
            }}
            onHeld={(collectionId) => {
              onSay(heldWords(group.name, placeName(collectionId)));
              goTo(target(collectionId));
            }}
          />
        </span>
      </div>
      {exceptions.length > 0 ? (
        <ExceptionList
          group={group}
          exceptions={exceptions}
          keyOf={contentKey}
          wordsOf={(grant) => {
            const place = placeName(grant.collectionId);
            const level = contentLevelWords(grant.level);
            const said = t("{level} {place}", { level, place });
            return {
              place,
              all: changesNothing(grant) ? `${said} ${t("Changes nothing")}` : said,
            };
          }}
          counted={(total, found) =>
            found === undefined
              ? t("{count} collections", { count: total })
              : t("{count} of {total} collections", { count: found, total })
          }
          unmatched={(search) => t("No collection matches “{search}”", { search })}
          changed={changed}
          wanted={wanted}
        >
          {(grant, index, onVisit) => {
            const place = placeName(grant.collectionId);
            return (
              <li
                key={contentKey(grant)}
                className="perm-exception"
                onFocus={onVisit}
                onPointerDown={onVisit}
              >
                <div className="perm-exception__head" data-grant={contentKey(grant)}>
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
                    {changesNothing(grant) ? (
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
                    onClick={() => {
                      removed(index);
                      onChange(
                        withContentLevel(grants, group.id, grant.collectionId, null),
                        t("{group} follows the wider grant on {place}. Not saved yet.", {
                          group: group.name,
                          place,
                        }),
                      );
                    }}
                  />
                </div>
              </li>
            );
          }}
        </ExceptionList>
      ) : null}
    </li>
  );
}

function AddCollectionException({
  group,
  grants,
  onPicked,
  onAdd,
  onHeld,
}: {
  group: GroupSummary;
  grants: GrantMap<ContentGrant>;
  onPicked: (place: Place) => void;
  onAdd: (collectionId: string, level: ContentLevel) => void;
  /** The collection chosen has a grant of the group's by now, someone else's: it is not replaced. */
  onHeld: (collectionId: string) => void;
}) {
  const me = useMe();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<string | null>(null);
  const [level, setLevel] = useState<ContentLevel>("view");
  const taken = (collectionId: string) =>
    grants.has(contentKey({ groupId: group.id, collectionId }));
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
            if (taken(place)) onHeld(place);
            else onAdd(place, level);
            setOpen(false);
            setPlace(null);
          }}
        >
          <CollectionPicker
            aria-label={t("Collection")}
            value={place}
            exclude={personal}
            choosable={(node) =>
              node.id !== ROOT_COLLECTION_ID && node.personalOwnerId === null && !taken(node.id)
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
