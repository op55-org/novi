import type { Item } from "@novi/core";
import type { ReactElement, ReactNode } from "react";
import { useMe } from "../../api/index.ts";
import { Link, LinkListItem } from "../../ui/index.ts";
import { collectionParam, itemKindIcon, lineUnder } from "./items.tsx";

/**
 * A question, dashboard, or collection as a row of a `LinkList` whose
 * things are in many places: its kind, its name, and where it is under it.
 */
export function ItemRow({
  item,
  words,
  when,
}: {
  item: Item;
  /** What was looked for, so that a description it was found by is shown. */
  words?: string;
  /** When, where the list is about that. */
  when?: string | undefined;
}) {
  const me = useMe();
  const under = [lineUnder(item, me, words), when].filter(Boolean).join(" · ");
  return (
    <LinkListItem
      link={itemLink(item)}
      icon={itemKindIcon(item.type)}
      name={item.name}
      description={under}
    />
  );
}

/** The link to an item's page, empty: the list draws the row inside it. */
function itemLink(item: Item): ReactElement<{ className?: string; children?: ReactNode }> {
  if (item.type === "collection") {
    return <Link to="/collection/$id" params={{ id: collectionParam(item.id) }} quiet />;
  }
  if (item.type === "dashboard") return <Link to="/dashboard/$id" params={{ id: item.id }} quiet />;
  return <Link to="/question/$id" params={{ id: item.id }} quiet />;
}
