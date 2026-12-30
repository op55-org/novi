import type {
  NativeQuery,
  Parameter,
  ParameterValue,
  ParameterValues,
  Query,
  TemplateTag,
} from "@novi/core";
import { hasValue, sameExpr } from "@novi/query";
import { t } from "../../../i18n/index.ts";
import { Checkbox } from "../../../ui/index.ts";
import { valueWords } from "../../dashboards/filterbar/words.ts";
import { tagParameter } from "./tags.ts";

/**
 * What a SQL question starts with once it is saved: a variable without a
 * default keeps the value it was saved with as its default, so whoever
 * opens the question meets its answer and not a missing value.
 */

/** A variable that will start with a value, and the words that say so: "Status starts as Completed". */
export interface Start {
  parameter: Parameter;
  value: ParameterValue;
  words: string;
}

/**
 * The variables of a question that have a value and no default. Those
 * `before` had, the question as last saved, are left out: their having none
 * was saved so.
 */
export function startsOf(
  query: Query,
  values: ParameterValues,
  timeZone: string,
  before?: Query,
): Start[] {
  if (query.type !== "native") return [];
  const had = new Set(before?.type === "native" ? before.tags.map((tag) => tag.name) : []);
  return query.tags.flatMap((tag) => {
    const value = values[tag.name];
    if (hasValue(tag.default) || value === undefined || !hasValue(value) || had.has(tag.name))
      return [];
    const parameter = tagParameter(tag);
    const words = t("{variable} starts as {value}", {
      variable: parameter.name,
      value: valueWords(parameter, value, timeZone),
    });
    return [{ parameter, value, words }];
  });
}

/** What a variable's default is made for: a change of any of these drops it (`TagSettings`). */
const madeFor = ({ kind, type, operator, multiple, field }: TemplateTag) => ({
  kind,
  type,
  operator,
  multiple,
  field: field && { ...field, alias: undefined },
});

/** Whether a default given to `sent` is one for `tag`, whose own nobody changed since. */
export const takesDefault = (tag: TemplateTag, sent: TemplateTag | undefined): boolean =>
  sent !== undefined &&
  sameExpr(tag.default ?? null, sent.default ?? null) &&
  sameExpr(madeFor(tag), madeFor(sent));

/**
 * The question with each of `starts` as its variable's default: what a save
 * sends. `sent` is the question the starts were worked out for, where
 * `query` may have changed since, by way of the questions in `since`: a
 * variable takes its default unless it was given another at any of them,
 * though that was cleared again, or made one the value does not fit, and
 * keeps whatever else was changed of it (its label, whether it is required).
 */
export function withStarts(
  query: Query,
  starts: readonly Start[],
  sent: Query = query,
  since: readonly Query[] = [],
): Query {
  if (query.type !== "native" || starts.length === 0) return query;
  const named = (of: Query, name: string) =>
    of.type === "native" ? of.tags.find((tag) => tag.name === name) : undefined;
  const usual = new Map(starts.map(({ parameter, value }) => [parameter.id, value]));
  const tags = query.tags.map((tag): NativeQuery["tags"][number] => {
    const value = usual.get(tag.name);
    const asSent = named(sent, tag.name);
    const takes = [query, ...since].every((each) => {
      const then = named(each, tag.name);
      return then === undefined || takesDefault(then, asSent);
    });
    return value === undefined || !takes ? tag : { ...tag, default: value };
  });
  return { ...query, tags };
}

/** In a dialog that saves: a line for each variable that will start with a value, to leave it out by. */
export function StartsWith({
  starts,
  left,
  onLeave,
}: {
  starts: readonly Start[];
  /** The variables left as they are, by name. */
  left: ReadonlySet<string>;
  onLeave: (left: ReadonlySet<string>) => void;
}) {
  return starts.map(({ parameter: { id }, words }) => (
    <Checkbox
      key={id}
      checked={!left.has(id)}
      onCheckedChange={(kept) => {
        const next = new Set(left);
        if (kept) next.delete(id);
        else next.add(id);
        onLeave(next);
      }}
    >
      {words}
    </Checkbox>
  ));
}

/** The starts of `starts` a person did not leave out. */
export const keptStarts = (starts: readonly Start[], left: ReadonlySet<string>): Start[] =>
  starts.filter(({ parameter }) => !left.has(parameter.id));
