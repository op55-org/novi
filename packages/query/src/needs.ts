import {
  type NativeSyntax,
  type NeededVariable,
  neededTags,
  type Parameter,
  type ParameterTarget,
  type ParameterValue,
  type ParameterValues,
  type Query,
  tagLabel,
} from "@novi/core";
import { hasValue, parameterValue } from "./parameters.ts";
import { templateTags } from "./template.ts";

/**
 * What SQL cannot run without, known before it is asked: a page says which
 * value is missing and sends nothing that could only be refused.
 */

/**
 * The variables a query cannot run without: those marked required, and
 * those its text uses outside every optional part, as the lexical rules of
 * its language (`syntax`) read it. None for a built question.
 */
export function neededVariables(query: Query, syntax: NativeSyntax | undefined): NeededVariable[] {
  if (query.type !== "native" || query.tags.length === 0) return [];
  const needed = neededTags(query.tags, syntax ? templateTags(query.text, syntax).uses : []);
  return query.tags
    .filter((tag) => tag.required === true || needed.has(tag.name))
    .map((tag) => ({
      name: tag.name,
      label: tagLabel(tag),
      hasDefault: hasValue(tag.default),
    }));
}

type Giving = Pick<Parameter, "id" | "name" | "default">;

/** A value a card needs, and the filters that give it, in the order they are wired. */
export interface FilteredNeed {
  /** Whether it has a value of its own while no filter gives or clears one. */
  hasDefault: boolean;
  filters: readonly Giving[];
}

/** The needs of a card's SQL, each with the filters wired to its variable. */
export function filteredNeeds<P extends Giving>(
  needs: readonly NeededVariable[],
  wiring: readonly { parameterId: string; target: ParameterTarget }[],
  parameters: readonly P[],
): (NeededVariable & { filters: P[] })[] {
  return needs.map((need) => ({
    ...need,
    filters: wiring.flatMap(({ parameterId, target }) =>
      target.type === "tag" && target.name === need.name
        ? parameters.filter((parameter) => parameter.id === parameterId)
        : [],
    ),
  }));
}

/**
 * The first need left without a value, with the filter that would give it,
 * or null where none does; null when nothing is missing. A filter left
 * alone leaves the variable its default, and one cleared takes that too, as
 * `applyParameters` binds them.
 */
export function unmetNeed<N extends FilteredNeed>(
  needs: readonly N[],
  values: ParameterValues,
): { need: N; filter: N["filters"][number] | null } | null {
  for (const need of needs) {
    let given: ParameterValue | undefined;
    let filter: Giving | null = need.filters[0] ?? null;
    for (const each of need.filters) {
      if (!Object.hasOwn(values, each.id) && each.default === undefined) continue;
      given = parameterValue(each, values);
      filter = each;
    }
    if (given === undefined ? !need.hasDefault : !hasValue(given)) return { need, filter };
  }
  return null;
}
