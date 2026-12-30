import { type Parameter, type ParameterValues, type Query, tagParameter } from "@novi/core";
import { resetValues, writeValue } from "../dashboards/filters.ts";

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

/** Whether an address says what any of the variables is, instead of leaving all to their defaults. */
export function namesValues(
  parameters: readonly Parameter[],
  search: Readonly<Record<string, unknown>>,
): boolean {
  const names = (key: string) => Object.hasOwn(search, key) && search[key] !== undefined;
  return names("~values") || parameters.some(({ slug }) => names(slug));
}

/** The address's search with the variables' values as they are now, and none it had of them. */
export const withVariables = (
  search: Readonly<Record<string, unknown>>,
  parameters: readonly Parameter[],
  values: ParameterValues,
): Record<string, unknown> =>
  parameters.reduce(
    (next, parameter) => writeValue(next, parameter, values[parameter.id]),
    resetValues(search, parameters),
  );
