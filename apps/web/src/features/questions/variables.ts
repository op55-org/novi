import { type Parameter, type Query, tagParameter } from "@novi/core";

/** What a saved question's page keeps in its address for itself: its unsaved changes. */
const PAGE_OWN = "q";

/**
 * A SQL question's variables as the filters its address names, in the form a
 * dashboard's has (`features/dashboards/filters.ts`): each under its name,
 * letter for letter, since two may differ by a capital alone. One called as
 * the page's own key is goes under `~q`, which no variable can be called.
 */
export function addressVariables(query: Query): Parameter[] {
  if (query.type !== "native") return [];
  return query.tags.map((tag) => ({
    ...tagParameter(tag),
    slug: tag.name === PAGE_OWN ? `~${PAGE_OWN}` : tag.name,
  }));
}
