import type {
  NativeQuery,
  NativeSyntax,
  Parameter,
  ParameterType,
  ParameterValues,
  TemplateTag,
} from "@novi/core";
import { t } from "../../../i18n/index.ts";

/**
 * A SQL question's tags as the page holds them: found in the text as it is
 * typed, each keeping its settings while its name stays in the text. A tag
 * removed from the text goes; one renamed is a new tag, with the settings a
 * new tag starts with.
 */

/** The settings a tag starts with: a value of text. */
export function newTag(name: string): TemplateTag {
  return { name, kind: "value", type: "text" };
}

/**
 * The tags for text whose tags are `names` (in the order they appear):
 * those of `previous` still named keep their settings; new ones start as
 * text values. The same tags, unchanged, give `previous` itself, so the
 * page can tell nothing changed.
 */
export function followText(previous: TemplateTag[], names: readonly string[]): TemplateTag[] {
  const byName = new Map(previous.map((tag) => [tag.name, tag]));
  const next = names.map((name) => byName.get(name) ?? newTag(name));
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
export function asValueTag(tag: TemplateTag): TemplateTag {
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

/** "order_status" as a person reads it: "Order status". */
export function humanName(name: string): string {
  const words = name.replace(/_+/g, " ").trim();
  return words === "" ? name : words.charAt(0).toUpperCase() + words.slice(1);
}

/** What a tag is called on screen: its label, or its name in words. */
export function tagLabel(tag: TemplateTag): string {
  return tag.displayName?.trim() || humanName(tag.name);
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
 * A tag as the filter bar shows it: a parameter whose id is the tag's
 * name, so the bar's values are the run's values by tag name. A value tag
 * written outside an optional clause cannot run without a value, so the
 * bar asks for one as it does for a required filter (`needed`).
 */
export function tagParameter(tag: TemplateTag, needed = false): Parameter {
  const required = tag.required === true || needed;
  return {
    id: tag.name,
    name: tagLabel(tag),
    slug: tag.name.toLowerCase(),
    type: tag.type,
    ...(tag.operator === undefined ? {} : { operator: tag.operator }),
    ...(tag.multiple === undefined ? {} : { multiple: tag.multiple }),
    ...(required ? { required } : {}),
    ...(tag.default === undefined ? {} : { default: tag.default }),
  };
}

/** The value tags written outside every optional clause: they cannot run without a value. */
export function neededTags(
  tags: readonly TemplateTag[],
  uses: readonly { name: string; optional: boolean }[],
): Set<string> {
  const values = new Set(tags.filter((tag) => tag.kind === "value").map((tag) => tag.name));
  return new Set(
    uses.filter((use) => !use.optional && values.has(use.name)).map((use) => use.name),
  );
}

/**
 * The values a run of `query` sends: those set for the tags it has, as
 * set. A tag absent from them takes its default on the server; one set to
 * `null` is cleared. Values of tags the query does not have are left out.
 */
export function valuesFor(query: NativeQuery, values: ParameterValues): ParameterValues {
  const sent: ParameterValues = {};
  for (const tag of query.tags) {
    if (Object.hasOwn(values, tag.name)) sent[tag.name] = values[tag.name] ?? null;
  }
  return sent;
}
