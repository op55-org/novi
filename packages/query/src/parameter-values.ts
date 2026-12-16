import {
  type DateRange,
  decimalDigits,
  type Parameter,
  type ParameterValue,
  parameterItem,
  parameterOperator,
} from "@novi/core";
import { valueWords } from "./parameter-words.ts";
import { hasValue } from "./parameters.ts";
import { numberLiteral } from "./types.ts";

/** A value a person can type or choose as a single item. */
type Choice = string | number | boolean;

/** A whole range occupies one place in the address and in a fixed list. */
function encodeRange(range: DateRange): string {
  if (range.type === "relative") {
    return `${range.direction}-${range.amount}-${range.unit}${range.includeCurrent ? "-incl" : ""}`;
  }
  return `${range.from ?? ""}~${range.to ?? ""}`;
}

/**
 * The shape and meaning of a filter's input, whether typed, chosen from
 * a list or read from a link. Between takes two independent choices except
 * for a date range, which names a whole period. A multiple choice always
 * keeps its list, including when just one value is chosen.
 */
export function parameterValuesFor(parameter: Parameter) {
  const { type } = parameter;
  const operator = parameterOperator(parameter);
  const pair = operator === "between" && type !== "date-range";
  const many =
    parameter.multiple === true &&
    (type === "text" || type === "number" || type === "date") &&
    (operator === "equals" ||
      operator === "not-equals" ||
      operator === "contains" ||
      operator === "starts-with");
  const control =
    parameter.values?.source === "list" ||
    many ||
    type === "text" ||
    (type === "number" && (operator === "equals" || operator === "not-equals"))
      ? "values"
      : type;

  function read(raw: unknown): ParameterValue | undefined {
    if (raw === "" || raw === null) return null;
    if (!Array.isArray(raw)) return parameterItem(type, raw);
    const values: (string | number)[] = [];
    for (const item of raw) {
      const value = parameterItem(type, item);
      if (typeof value !== "string" && typeof value !== "number") return undefined;
      values.push(value);
    }
    return values;
  }

  function choices(value: ParameterValue | undefined): Choice[] {
    if (value === null || value === undefined) return [];
    if (Array.isArray(value)) return value;
    return [typeof value === "object" ? encodeRange(value) : value];
  }

  const key = (item: Choice) => {
    if (type === "number") return decimalDigits(String(item)) ?? String(item);
    const value = parameterItem(type, item);
    if (typeof value === "object") return encodeRange(value);
    return String(value ?? item);
  };

  function same(left: ParameterValue | undefined, right: ParameterValue | undefined) {
    const a = choices(left);
    const b = choices(right);
    const keys = b.map(key);
    return a.length === b.length && a.every((item, i) => key(item) === keys[i]);
  }

  function outside(items: readonly Choice[]) {
    if (parameter.values?.source !== "list" || !items.length) return false;
    const allowed = new Set(parameter.values.options.map(({ value }) => key(value)));
    return items.some((item) => !allowed.has(key(item)));
  }

  function selected(items: readonly Choice[]) {
    if (items.length === 0) return null;
    if (!many && items.length > (pair ? 2 : 1)) return undefined;
    return read(many || items.length > 1 ? items : items[0]);
  }

  function write(value: ParameterValue): unknown {
    if (!hasValue(value)) return "";
    const typed = read(value);
    if (typed == null) return "";
    if (Array.isArray(typed)) return typed.map(plain);
    if (typeof typed === "object") return encodeRange(typed);
    return plain(typed);
  }

  // A number that gives back the same digits can travel as a JSON number.
  function plain(item: Choice) {
    const literal = type === "number" && typeof item === "string" ? numberLiteral(item) : undefined;
    return literal !== undefined && literal.as === undefined ? literal.value : item;
  }

  return {
    pair,
    many,
    control,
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
    ) => valueWords(parameter, read(value) ?? value, zone, locale, t),
  };
}

/** A default from a different list stays visible until cleared or replaced. */
export function outsideList(parameter: Parameter, value: ParameterValue | undefined): boolean {
  if (parameter.values?.source !== "list" || !hasValue(value)) return false;
  const input = parameterValuesFor(parameter);
  return input.outside(input.choices(value));
}
