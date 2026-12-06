import type { CollectionCrumb, Item, Me } from "@novi/core";
import { ROOT_COLLECTION_ID } from "@novi/core";
import { ChartColumnBig, Folder, LayoutDashboard, Lock } from "lucide-react";
import type { ReactNode } from "react";
import { useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Link } from "../../ui/index.ts";

/** The icon of a kind of item. */
export function itemIcon(type: Item["type"]): ReactNode {
  switch (type) {
    case "collection":
      return <Folder aria-hidden />;
    case "dashboard":
      return <LayoutDashboard aria-hidden />;
    default:
      return <ChartColumnBig aria-hidden />;
  }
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
export function collectionName(
  collection: {
    id: string;
    name: string;
    personalOwnerId: string | null;
    parentId?: string | null;
  },
  me: Me,
): string {
  if (collection.personalOwnerId === me.user.id && collection.id === me.user.personalCollectionId)
    return t("My items");
  return collection.name;
}

/**
 * A step of a collection's path in breadcrumbs: a link to it, or, for one
 * the person may not see, a restricted collection, without its name.
 */
export function CollectionCrumbLink({
  step,
  personalOwnerId,
}: {
  step: CollectionCrumb;
  personalOwnerId: string | null;
}) {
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
      {collectionName({ id: step.id, name: step.name, personalOwnerId }, me)}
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
export function ItemLink({ item, quiet = true }: { item: Item; quiet?: boolean }) {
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
          quiet={quiet}
          className="app-item-link"
        >
          {content}
        </Link>
      );
    case "dashboard":
      return (
        <Link to="/dashboard/$id" params={{ id: item.id }} quiet={quiet} className="app-item-link">
          {content}
        </Link>
      );
    default:
      return (
        <Link to="/question/$id" params={{ id: item.id }} quiet={quiet} className="app-item-link">
          {content}
        </Link>
      );
  }
}
