import type { CollectionCrumb, Item, Me, Place } from "@novi/core";
import { ROOT_COLLECTION_ID } from "@novi/core";
import { ChartColumnBig, Folder, LayoutDashboard, Lock } from "lucide-react";
import type { ReactNode } from "react";
import { useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Link } from "../../ui/index.ts";

const ICONS = { collection: Folder, dashboard: LayoutDashboard, question: ChartColumnBig } as const;

/** The icon of a kind of item, beside words that say the kind. */
export function itemIcon(type: Item["type"]): ReactNode {
  const Icon = ICONS[type];
  return <Icon aria-hidden />;
}

/** The icon of a kind of item where nothing else says the kind, so a screen reader says it. */
export function itemKindIcon(type: Item["type"]): ReactNode {
  const Icon = ICONS[type];
  return <Icon role="img" aria-label={itemKind(type)} />;
}

/** A kind of item, as people say it. */
export function itemKind(type: Item["type"]): string {
  switch (type) {
    case "collection":
      return t("Collection");
    case "dashboard":
      return t("Dashboard");
    default:
      return t("Question");
  }
}

/**
 * A collection's name as this person sees it: their own personal collection
 * is "My items", the root is "Our analytics" as the server names it.
 */
export function collectionName(collection: { id: string; name: string }, me: Me): string {
  return collection.id === me.user.personalCollectionId ? t("My items") : collection.name;
}

/** Where a thing is, in the words of its place; undefined at the top of a tree. */
export function placeName(place: Place | null, me: Me): string | undefined {
  if (place === null) return undefined;
  return place.name === null
    ? t("Restricted collection")
    : collectionName({ id: place.id, name: place.name }, me);
}

/**
 * The line under a thing's name in a list of things from many places, which
 * tells equal names apart: where it is, and, where its description alone
 * holds the words looked for, that too.
 */
export function lineUnder(
  thing: Pick<Item, "name" | "description"> & { place: Place | null },
  me: Me,
  words = "",
): string | undefined {
  const byName = thing.name.toLowerCase().includes(words.trim().toLowerCase());
  const line = [placeName(thing.place, me), byName ? null : thing.description];
  return line.filter(Boolean).join(" · ") || undefined;
}

/**
 * A step of a collection's path in breadcrumbs: a link to it, or, for one
 * the person may not see, a restricted collection, without its name.
 */
export function CollectionCrumbLink({ step }: { step: CollectionCrumb }) {
  const me = useMe();
  if (step.name === null) {
    return (
      <span className="app-crumb-restricted">
        <Lock aria-hidden />
        {t("Restricted collection")}
      </span>
    );
  }
  return (
    <Link to="/collection/$id" params={{ id: collectionParam(step.id) }} data-quiet="">
      {collectionName({ id: step.id, name: step.name }, me)}
    </Link>
  );
}

/** The URL id of a collection: `root` for the root, so links to it read well. */
export function collectionParam(id: string): string {
  return id === ROOT_COLLECTION_ID ? "root" : id;
}

/** The collection id a URL names. */
export function collectionIdFromParam(param: string): string {
  return param === "root" ? ROOT_COLLECTION_ID : param;
}

/** A link to an item's page, with its icon. */
export function ItemLink({ item }: { item: Item }) {
  const content = (
    <>
      {itemIcon(item.type)}
      <span>{item.name}</span>
    </>
  );
  switch (item.type) {
    case "collection":
      return (
        <Link
          to="/collection/$id"
          params={{ id: collectionParam(item.id) }}
          quiet
          className="app-item-link"
        >
          {content}
        </Link>
      );
    case "dashboard":
      return (
        <Link to="/dashboard/$id" params={{ id: item.id }} quiet className="app-item-link">
          {content}
        </Link>
      );
    default:
      return (
        <Link to="/question/$id" params={{ id: item.id }} quiet className="app-item-link">
          {content}
        </Link>
      );
  }
}
