import type { NativeQuery, Parameter, ParameterValue, ParameterValues, Query } from "@novi/core";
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

/**
 * The question with each of `starts` as its variable's default: what a save
 * sends. `sent` is the question the starts were worked out for, where
 * `query` may have changed since: only a variable that is still as it was
 * then takes its default.
 */
export function withStarts(query: Query, starts: readonly Start[], sent: Query = query): Query {
  if (query.type !== "native" || starts.length === 0) return query;
  const asSent = new Map(sent.type === "native" ? sent.tags.map((tag) => [tag.name, tag]) : []);
  const usual = new Map(starts.map(({ parameter, value }) => [parameter.id, value]));
  const tags = query.tags.map((tag): NativeQuery["tags"][number] => {
    const value = usual.get(tag.name);
    return value === undefined || !sameExpr(tag, asSent.get(tag.name))
      ? tag
      : { ...tag, default: value };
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
