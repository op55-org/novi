export { humanName, neededTags, tagLabel, tagParameter } from "@novi/core";

import {
  type NativeQuery,
  type NativeSyntax,
  neededTags,
  type Parameter,
  type ParameterType,
  type ParameterValues,
  type TemplateTag,
  tagParameter,
} from "@novi/core";
import { hasValue, parameterValuesFor } from "@novi/query";
import { t } from "../../../i18n/index.ts";
import { needsValue } from "../../dashboards/filters.ts";

/**
 * A SQL question's tags as the page holds them: found in the text as it is
 * typed, each with the settings its name was last given while the question
 * is being changed. A tag removed from the text goes, and one renamed is a
 * new tag, with the settings a new tag starts with; its name typed again
 * brings back what was set for it.
 */

/** The settings a tag starts with: a value of text. */
function newTag(name: string): TemplateTag {
  return { name, kind: "value", type: "text" };
}

/**
 * The tags for text whose tags are `names` (in the order they appear):
 * those of `previous` still named keep their settings; one that comes back
 * has those of `before`, the tags the text had earlier, by name; new ones
 * start as text values. The same tags, unchanged, give `previous` itself,
 * so the page can tell nothing changed.
 */
export function followText(
  previous: TemplateTag[],
  names: readonly string[],
  before: ReadonlyMap<string, TemplateTag> = new Map(),
): TemplateTag[] {
  const byName = new Map(previous.map((tag) => [tag.name, tag]));
  const next = names.map((name) => byName.get(name) ?? before.get(name) ?? newTag(name));
  const same =
    next.length === previous.length && next.every((tag, index) => tag === previous[index]);
  return same ? previous : next;
}

/**
 * Tags as a language takes them (`NativeSyntax.tagKinds`): field filters
 * become values in a language whose questions take no field filters.
 */
export function tagsFor(tags: TemplateTag[], syntax: NativeSyntax): TemplateTag[] {
  return syntax.tagKinds.includes("field-filter") ? tags : tags.map(asValueTag);
}

/**
 * A tag as a value, for a language whose questions take no field filters:
 * a field filter loses its field, its condition, and its default, which
 * were made for it, and keeps its name, label, and whether it is required.
 */
function asValueTag(tag: TemplateTag): TemplateTag {
  if (tag.kind !== "field-filter") return tag;
  const {
    field: _field,
    operator: _operator,
    default: _default,
    multiple: _multiple,
    ...rest
  } = tag;
  return { ...rest, kind: "value", type: VALUE_TYPES.includes(tag.type) ? tag.type : "text" };
}

/** The types a value tag may have: a range of dates is a field filter's alone. */
export const VALUE_TYPES: readonly ParameterType[] = ["text", "number", "date", "boolean"];

/** A type in words, as the settings offer it. */
export function typeLabel(type: ParameterType): string {
  switch (type) {
    case "text":
      return t("Text");
    case "number":
      return t("Number");
    case "date":
      return t("Date");
    case "date-range":
      return t("Date range");
    case "boolean":
      return t("Yes or no");
  }
}

/**
 * The values a run of `query` sends: those set for the tags it has, as
 * set. A tag absent from them takes its default on the server, and so does
 * one set to what its default is; one set to `null` is cleared. Values of
 * tags the query does not have are left out.
 */
export function valuesFor(query: NativeQuery, values: ParameterValues): ParameterValues {
  const sent: ParameterValues = {};
  for (const tag of query.tags) {
    if (!Object.hasOwn(values, tag.name)) continue;
    const value = values[tag.name] ?? null;
    const usual = tag.default ?? null;
    if (hasValue(usual) && parameterValuesFor(tagParameter(tag)).same(value, usual)) continue;
    sent[tag.name] = value;
  }
  return sent;
}

/**
 * The variables a run cannot do without that have neither a value nor a
 * default, in their order: those marked required, and those `uses` of the
 * text put outside every optional clause.
 */
export function waitingTags(
  tags: readonly TemplateTag[],
  uses: Parameters<typeof neededTags>[1],
  values: ParameterValues,
): Parameter[] {
  const needed = neededTags(tags, uses);
  return tags
    .map((tag) => tagParameter(tag, needed.has(tag.name)))
    .filter((parameter) => needsValue(parameter, values));
}
