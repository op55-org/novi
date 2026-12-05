import { collectionRoutes, ROOT_COLLECTION_ID } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { Folder, UserRound } from "lucide-react";
import { useMemo } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Combobox, type ComboboxOption } from "../../ui/index.ts";
import { collectionName } from "./items.tsx";

export interface CollectionPickerProps {
  value: string | null;
  onValueChange: (id: string) => void;
  /** Collections that cannot be chosen: the one being moved and what is inside it. */
  exclude?: ReadonlySet<string>;
  invalid?: boolean;
  id?: string;
}

/**
 * Chooses a collection the person may add to: searchable, each listed with
 * the path above it so two "Reports" can be told apart.
 */
export function CollectionPicker({
  value,
  onValueChange,
  exclude,
  invalid,
  id,
}: CollectionPickerProps) {
  const me = useMe();
  const tree = useQuery(apiQuery(collectionRoutes.tree));
  const options = useMemo<ComboboxOption[]>(() => {
    const nodes = tree.data?.collections ?? [];
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const path = (nodeId: string | null): string => {
      const names: string[] = [];
      let current = nodeId ? byId.get(nodeId) : undefined;
      while (current && names.length < 50) {
        names.unshift(collectionName(current, me));
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      return names.join(" / ");
    };
    return nodes
      .filter((node) => node.canEdit && !exclude?.has(node.id))
      .map((node) => ({
        value: node.id,
        label: collectionName(node, me),
        description: node.parentId ? path(node.parentId) : undefined,
        icon: node.personalOwnerId ? <UserRound aria-hidden /> : <Folder aria-hidden />,
        // The root first, then "My items", then the rest by path.
        sort:
          node.id === ROOT_COLLECTION_ID
            ? "0"
            : node.personalOwnerId && !node.parentId
              ? "1"
              : `2${path(node.id)}`,
      }))
      .sort((a, b) => a.sort.localeCompare(b.sort))
      .map(({ sort: _sort, ...option }) => option);
  }, [tree.data, me, exclude]);

  return (
    <Combobox
      id={id}
      value={value}
      onValueChange={onValueChange}
      options={options}
      invalid={invalid}
      placeholder={tree.isPending ? t("Loading collections…") : t("Choose a collection")}
      searchLabel={t("Search collections")}
      emptyText={t("No collection you can add to matches.")}
      disabled={tree.isPending}
    />
  );
}
