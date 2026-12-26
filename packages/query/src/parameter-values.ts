import {
  col,
  PARAMETER_COMPARISONS,
  type PARAMETER_OPERATORS,
  type Parameter,
  type ParameterType,
  type ParameterValue,
  parameterCount,
  parameterItem,
  parameterItemKey,
  parameterLimit,
  parameterOperator,
  rangeText,
  readParameterValue,
} from "@novi/core";
import { listsTargets } from "./inputs.ts";
import { valueWords } from "./parameter-words.ts";
import { filterOptions, hasValue, parameterFilter } from "./parameters.ts";
import { numberLiteral } from "./types.ts";

/** A value a person can type or choose as a single item. */
type Choice = string | number | boolean;

type Comparison = (typeof PARAMETER_OPERATORS)[number];

/**
 * Where a filter's choices come from: the values of the columns it filters
 * (`targets`), a list of its own (`list`), or nowhere: a person types any
 * value, or picks one in the kind's own control (`typed`).
 */
export type ParameterSource = "targets" | "list" | "typed";

/**
 * The comparisons a kind of filter offers, in the order of a menu. A kind
 * with one has nothing to choose: a period's two names are one comparison.
 */
export function parameterComparisons(type: ParameterType): Comparison[] {
  if (type === "date-range") return ["between"];
  return Object.keys(PARAMETER_COMPARISONS[type]) as Comparison[];
}

/**
 * The shape and meaning of a filter's input, whether typed, chosen from
 * a list or read from a link. Between takes two independent choices except
 * for a date range, which names a whole period. A multiple choice always
 * keeps its list, including when just one value is chosen.
 */
export function parameterValuesFor(parameter: Parameter) {
  const { type } = parameter;
  const { list: listed, several } = filterOptions(parameter);
  const limit = parameterLimit(parameter);
  const pair = parameterCount(parameter) === "ends";
  const many = limit > 2;
  const control =
    listed || many || type === "text" || (type === "number" && several) ? "values" : type;

  const sources: ParameterSource[] = ["list", "typed"];
  if (listsTargets({ ...parameter, values: { source: "targets" } })) sources.unshift("targets");
  const named = parameter.values?.source ?? "typed";

  const read = (raw: unknown) => readParameterValue(parameter, raw);

  function choices(value: ParameterValue | undefined): Choice[] {
    if (value === null || value === undefined) return [];
    if (Array.isArray(value)) return value;
    return [typeof value === "object" ? rangeText(value) : value];
  }

  const key = (item: Choice) => parameterItemKey(type, item);

  function same(left: ParameterValue | undefined, right: ParameterValue | undefined) {
    const a = choices(left);
    const b = choices(right);
    const keys = b.map(key);
    return a.length === b.length && a.every((item, i) => key(item) === keys[i]);
  }

  function outside(items: readonly Choice[]) {
    if (!listed || !items.length) return false;
    const allowed = new Set(listed.map(({ value }) => key(value)));
    return items.some((item) => !allowed.has(key(item)));
  }

  function selected(items: readonly Choice[]) {
    if (items.length === 0) return null;
    if (items.length > limit) return undefined;
    return read(many || items.length > 1 ? items : items[0]);
  }

  function write(value: ParameterValue): unknown {
    if (!hasValue(value)) return "";
    const typed = read(value);
    if (typed == null) return "";
    if (Array.isArray(typed)) return typed.map(plain);
    if (typeof typed === "object") return rangeText(typed);
    return plain(typed);
  }

  function asTyped(text: string): string | number {
    if (type !== "number") return text;
    const literal = numberLiteral(text);
    return literal !== undefined && literal.as === undefined && String(literal.value) === text
      ? literal.value
      : text;
  }

  // A number that gives back the same digits can travel as a JSON number.
  function plain(item: Choice) {
    const literal = type === "number" && typeof item === "string" ? numberLiteral(item) : undefined;
    return literal !== undefined && literal.as === undefined ? literal.value : item;
  }

  return {
    pair,
    many,
    /** Whether its comparison takes several values, where the filter allows them. */
    several,
    /**
     * The fixed choices it can apply, for a control to offer. One stored
     * that it cannot (blank text, a word where a number goes) is left out:
     * chosen, it would clear the filter or do nothing.
     */
    options: listed?.filter(
      ({ value }) => hasValue(value) && parameterItem(type, value) !== undefined,
    ),
    control,
    /**
     * Where its choices may come from. The columns it filters are offered
     * where its control has a list to show their values in; a list of its
     * own, whatever its kind and comparison.
     */
    sources,
    /**
     * Where its choices come from as it is. A filter stored to list its
     * columns' values, under a comparison that lists none, is typed.
     */
    from: sources.includes(named) ? named : "typed",
    /**
     * A choice of a list as a person types it, exact: a number where the
     * number gives back every character typed, and the text itself
     * otherwise, its blanks and its digits kept.
     */
    asTyped,
    read,
    write,
    choices,
    key,
    same,
    selected,
    outside,
    words: (
      value: ParameterValue,
      zone: string,
      locale?: string,
      t?: Parameters<typeof valueWords>[4],
    ) => valueWords(parameter, value, zone, locale, t),
  };
}

/**
 * Whether a value names one that the columns a filter lists do not hold,
 * given everything they hold. Asked only of a filter that compares whole
 * values: part of a text is not among them, and is not meant to be.
 */
export function outsideColumns(
  parameter: Parameter,
  value: ParameterValue | undefined,
  held: readonly { value: Choice }[],
): boolean {
  const operator = parameterOperator(parameter);
  if (parameter.values?.source !== "targets" || !hasValue(value)) return false;
  if (operator !== "equals" && operator !== "not-equals") return false;
  const input = parameterValuesFor(parameter);
  const keys = new Set(held.map((each) => input.key(each.value)));
  return input.choices(value).some((item) => !keys.has(input.key(item)));
}

/** A default from a different list stays visible until cleared or replaced. */
export function outsideList(parameter: Parameter, value: ParameterValue | undefined): boolean {
  if (!hasValue(value)) return false;
  const input = parameterValuesFor(parameter);
  return input.outside(input.choices(value));
}

/**
 * Whether whoever opened a public link may ask a published filter for a
 * value: one its comparison can use and, where the publisher fixed a list,
 * one the list holds, whatever the comparison. The filter's own default may
 * be asked whole though its list lacks it: the review showed it, and the
 * page opens with it. The server refuses any other; the page asks this too,
 * so a value kept from an earlier publication is let go before it is sent.
 *
 * It is a rule for a stranger alone. Someone signed in reads by their own
 * access, whatever a list offers (`outsideList`).
 */
export function visitorMayAsk(parameter: Parameter, value: ParameterValue): boolean {
  const filter = parameterFilter(parameter, col("value"), value);
  if (filter && "error" in filter) return false;
  return (
    !outsideList(parameter, value) || parameterValuesFor(parameter).same(value, parameter.default)
  );
}
