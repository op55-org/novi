import type {
  BaseType,
  CallExpr,
  ColumnExpr,
  CustomExpr,
  Expr,
  Json,
  MetadataProvider,
  OutputRef,
  StructuredQuery,
  TypeFamily,
} from "@novi/core";
import { isDateOnly } from "@novi/core";
import type { PartRef } from "./edits.ts";
import { sameExpr } from "./equal.ts";
import { builtinFunctions } from "./functions/index.ts";
import type { FunctionDef } from "./functions/registry.ts";
import { type RelativeOptions, relativeOptionsSchema } from "./functions/time.ts";
import type { ListingOptions } from "./listing.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import { familyOf, literalProblem, numberLiteral } from "./types.ts";

/**
 * Filters as the builder makes them: "this column, this operator, these
 * values". `buildFilter` writes the expression for every operator
 * `operatorsFor` offers, and `readFilter` reads one back, so the filter
 * popover never decides what an operator means for a type. Dashboard and
 * question parameters (`parameterFilter`) are built on `buildFilter` too, so
 * a filter made in the builder and one made by a dashboard filter agree.
 *
 * Comparing a date and time with a date compares its day in the report's
 * time zone: "Created at is January 15, 2026" is `=` with a date and means
 * that whole day. "Is not", "is none of", and the negated text matches are
 * true for a missing value. Both are the compiler's to apply.
 */

/**
 * The editor an operator needs for its values:
 *
 * | Editor | Asks for |
 * | --- | --- |
 * | `none` | Nothing ("is missing", "is empty"). |
 * | `one` | One value ("is", "contains", "is more than"). |
 * | `two` | Two values, the ends of a range ("is between"). |
 * | `list` | Any number of values ("is one of"). |
 * | `date` | One date, or a date and time where the column has times. |
 * | `date-range` | Two dates or times; either may be open where the operator allows. |
 * | `relative` | A period relative to now ("the last 7 days", "this month"). |
 */
export type FilterEditor = "none" | "one" | "two" | "list" | "date" | "date-range" | "relative";

/** A value typed or chosen in a filter's editor. */
export type FilterValue = string | number | boolean;

/**
 * What a person entered in an operator's editor. `editor` is the one
 * `operatorsFor` gives for the operator and the column's type.
 *
 * - Dates are `YYYY-MM-DD`; a date and time is ISO 8601, with an offset for
 *   an instant or without one for a time in the report's zone.
 * - In a `date-range`, `to` is the last day included, or the instant the
 *   range ends before; `null` leaves an end open (only "is within" allows it).
 * - `caseSensitive` applies to the text matches ("contains", "starts with").
 */
export type FilterInput =
  | { editor: "none" }
  | { editor: "one"; value: FilterValue; caseSensitive?: boolean | undefined }
  | { editor: "two"; from: FilterValue; to: FilterValue }
  | { editor: "list"; values: FilterValue[] }
  | { editor: "date"; value: string }
  | { editor: "date-range"; from: string | null; to: string | null }
  | { editor: "relative"; period: RelativeOptions };

/** The column a filter is on, as `scope` gives it: how to refer to it, and its type. */
export interface FilterColumn {
  ref: Expr | OutputRef;
  baseType: BaseType;
}

/**
 * The editor `operator` (a function's definition) needs for a column of
 * `type`; undefined when it is not a filter operator for that type.
 */
export function editorFor(operator: FunctionDef, type: BaseType): FilterEditor | undefined {
  const info = operator.operator;
  if (!info) return undefined;
  const family = familyOf(type);
  if (family !== "any" && !info.families.includes(family as TypeFamily)) return undefined;
  // The two operators whose values are periods of time rather than values of the column.
  if (operator.name === "time-relative") return "relative";
  if (operator.name === "time-range") return "date-range";
  if (family !== "temporal") return info.values;
  if (info.values === "one") return "date";
  if (info.values === "two") return "date-range";
  return info.values;
}

/** Words for a family, in messages: "Contains does not apply to numbers". */
const FAMILY_WORDS: Record<TypeFamily, string> = {
  number: "numbers",
  string: "text",
  temporal: "dates and times",
  boolean: "true-or-false values",
  other: "values of this type",
};

/**
 * The filter "this column, this operator, these values": the expression the
 * builder adds, or `{ error }` in words for the person when the values do not
 * fit (text where a number goes, a date and time for a date column, a range
 * without ends). `operator` is a function name, as `operatorsFor` gives it.
 */
export function buildFilter(
  column: FilterColumn,
  operator: string,
  input: FilterInput,
  options: ListingOptions = {},
): Expr | { error: string } {
  const functions = options.functions ?? builtinFunctions();
  const def = functions.get(operator);
  if (!def?.operator) return { error: "Choose how to compare the column." };
  if (options.supports && !options.supports.has(def.name, column.baseType)) {
    return { error: `This data source cannot filter with ${def.displayName}.` };
  }
  const ref = column.ref;
  if (ref.type === "output") return { error: "Choose a column to filter." };
  const editor = editorFor(def, column.baseType);
  if (editor === undefined) {
    const family = familyOf(column.baseType);
    const words = family === "any" ? "this column" : FAMILY_WORDS[family];
    return { error: `${def.displayName} does not apply to ${words}: choose another operator.` };
  }
  if (input.editor !== editor)
    return { error: `${def.displayName} needs ${EDITOR_WORDS[editor]}.` };
  const family = familyOf(column.baseType);
  const value = (given: FilterValue) =>
    family === "temporal" ? timeValue(given, column.baseType) : plainValue(given, family);

  switch (input.editor) {
    case "none":
      return { type: "call", fn: def.name, args: [ref] };
    case "one": {
      const literal = value(input.value);
      if ("error" in literal) return literal;
      const call: CallExpr = { type: "call", fn: def.name, args: [ref, literal] };
      if (input.caseSensitive !== undefined) {
        const caseOption = { caseSensitive: input.caseSensitive };
        if (def.options?.safeParse(caseOption).success) call.options = caseOption;
      }
      return call;
    }
    case "two": {
      const from = value(input.from);
      if ("error" in from) return from;
      const to = value(input.to);
      if ("error" in to) return to;
      return { type: "call", fn: def.name, args: [ref, from, to] };
    }
    case "list": {
      if (input.values.length === 0) return { error: "Choose at least one value." };
      const literals: Expr[] = [];
      for (const item of input.values) {
        const literal = value(item);
        if ("error" in literal) return literal;
        literals.push(literal);
      }
      return { type: "call", fn: def.name, args: [ref, ...literals] };
    }
    case "date": {
      const literal = timeValue(input.value, column.baseType);
      if ("error" in literal) return literal;
      return { type: "call", fn: def.name, args: [ref, literal] };
    }
    case "date-range":
      return rangeFilter(def, ref, input.from, input.to, column.baseType);
    case "relative": {
      const period = relativeOptionsSchema.safeParse(input.period);
      if (!period.success) return { error: "Choose a period, such as the last 7 days." };
      const { direction, amount, unit, includeCurrent } = period.data;
      return {
        type: "call",
        fn: def.name,
        args: [ref],
        options: { direction, amount, unit, includeCurrent },
      };
    }
  }
}

const EDITOR_WORDS: Record<FilterEditor, string> = {
  none: "no value",
  one: "one value",
  two: "two values",
  list: "a list of values",
  date: "a date",
  "date-range": "a range of dates",
  relative: "a period such as the last 7 days",
};

/** A value as a constant of a column's family; values of other families are refused. */
function plainValue(value: FilterValue, family: TypeFamily | "any"): Expr | { error: string } {
  switch (family) {
    case "number": {
      if (typeof value === "number") {
        return Number.isFinite(value) ? lit(value) : { error: "Expected a number." };
      }
      // Digits a double would change (an id past 2^53) stay exact digits.
      const number = typeof value === "string" ? numberLiteral(value) : undefined;
      return number ? lit(number.value, number.as) : { error: "Expected a number." };
    }
    case "string":
      if (typeof value === "boolean") return { error: "Expected text." };
      return lit(String(value));
    case "boolean":
      if (typeof value === "boolean") return lit(value);
      if (value === "true" || value === "false") return lit(value === "true");
      return { error: "Expected true or false." };
    default:
      if (typeof value === "number" && !Number.isFinite(value))
        return { error: "Expected a number." };
      return lit(value);
  }
}

const lit = (value: string | number | boolean | null, as?: "date" | "datetime" | "number"): Expr =>
  as === undefined ? { type: "literal", value } : { type: "literal", value, as };

const DATE_EXPECTED = "Expected a date, such as 2026-01-15.";

/**
 * A date or time constant: a day as a date; a date and time as a datetime,
 * unless the column holds dates only. Anything else is refused.
 */
function timeValue(value: FilterValue, type: BaseType): Expr | { error: string } {
  if (typeof value !== "string") return { error: DATE_EXPECTED };
  const text = value.trim();
  if (isDateOnly(text)) {
    const literal = lit(text, "date");
    const problem = literalProblem({ type: "literal", value: text, as: "date" });
    return problem ? { error: problem } : literal;
  }
  if (type === "date") return { error: DATE_EXPECTED };
  const problem = literalProblem({ type: "literal", value: text, as: "datetime" });
  return problem ? { error: DATE_EXPECTED } : lit(text, "datetime");
}

/**
 * A range of dates or times. "Is within" (`time-range`) is half open: from
 * its first day or instant up to the instant after its last day, or up to an
 * instant `to` names; either end may be open. Other operators of two values
 * ("is between") include both ends, and need both.
 */
function rangeFilter(
  def: FunctionDef,
  ref: Expr,
  from: string | null,
  to: string | null,
  type: BaseType,
): Expr | { error: string } {
  const start = from === null || from.trim() === "" ? null : timeValue(from, type);
  const end = to === null || to.trim() === "" ? null : timeValue(to, type);
  if (start && "error" in start) return start;
  if (end && "error" in end) return end;
  if (def.name !== "time-range") {
    if (!start || !end) return { error: "Choose both ends of the range." };
    return { type: "call", fn: def.name, args: [ref, start, end] };
  }
  if (!start && !end) return { error: "Choose at least one end of the range." };
  let after: Expr = lit(null);
  if (end?.type === "literal" && end.as === "date") {
    const next = shiftDay(String(end.value), 1);
    if (next === undefined) return { error: DATE_EXPECTED };
    after = lit(next, "date");
  } else if (end) after = end;
  return { type: "call", fn: def.name, args: [ref, start ?? lit(null), after] };
}

/**
 * A filter changed in its editor: `buildFilter`'s, starting from the
 * filter it replaces, so what the editor does not show stays as it was.
 * Each option of `original` that the new operator takes, and that the
 * input does not set, is kept (a "contains" that matches case still does
 * once its value changes); one the new operator does not take is left.
 */
export function editFilter(
  original: Expr,
  column: FilterColumn,
  operator: string,
  input: FilterInput,
  options: ListingOptions = {},
): Expr | { error: string } {
  const built = buildFilter(column, operator, input, options);
  if ("error" in built || built.type !== "call" || original.type !== "call") return built;
  const schema = (options.functions ?? builtinFunctions()).get(built.fn)?.options;
  if (!original.options || !schema) return built;
  let kept: Record<string, Json> = { ...built.options };
  for (const [key, value] of Object.entries(original.options)) {
    if (Object.hasOwn(kept, key)) continue;
    const candidate = { ...kept, [key]: value };
    // A key the operator's options do not name is stripped when parsed: it is not one it takes.
    const parsed = schema.safeParse(candidate);
    if (
      parsed.success &&
      typeof parsed.data === "object" &&
      parsed.data !== null &&
      key in parsed.data
    ) {
      kept = candidate;
    }
  }
  return Object.keys(kept).length > 0 ? { ...built, options: kept } : built;
}

const DAY = /^(-?\d{4,6})-(\d{2})-(\d{2})$/;

/** A day (`YYYY-MM-DD`) moved by whole days; undefined when it is not a day or leaves the calendar. */
export function shiftDay(day: string, days: number): string | undefined {
  const match = DAY.exec(day);
  if (!match) return undefined;
  const date = new Date(0);
  // `setUTCFullYear` rather than `Date.UTC`, which reads years 0 to 99 as 1900 to 1999.
  date.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days);
  if (Number.isNaN(date.getTime())) return undefined;
  const year = date.getUTCFullYear();
  const yearText = year < 0 ? `-${String(-year).padStart(4, "0")}` : String(year).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dayText = String(date.getUTCDate()).padStart(2, "0");
  return `${yearText}-${month}-${dayText}`;
}

// ---------------------------------------------------------------------------
// Reading a filter back
// ---------------------------------------------------------------------------

/** A filter as its popover shows it. */
export type FilterReading =
  | {
      kind: "operator";
      /** The column, its type, the operator, and the values, as `buildFilter` takes them. */
      column: { ref: ColumnExpr | CustomExpr; baseType: BaseType };
      operator: string;
      input: FilterInput;
    }
  /** A filter `buildFilter` does not make (a combination, a comparison of two columns): edit it as an expression. */
  | { kind: "custom"; filter: Expr };

/**
 * What the filter at `ref` was built from: its column, operator, and values,
 * so `buildFilter(column, operator, input)` gives back an expression equal to
 * it; or `custom` when it has no such shape. A filter on a column that is
 * gone still reads, with the type `unknown`.
 */
export function readFilter(
  query: StructuredQuery,
  ref: PartRef,
  metadata: MetadataProvider,
  options: ResolveOptions = {},
): FilterReading | undefined {
  if (ref.clause !== "filters") return undefined;
  const stage = Number.isInteger(ref.stage) && ref.stage >= 0 ? query.stages[ref.stage] : undefined;
  const filter =
    Number.isInteger(ref.index) && ref.index >= 0 ? stage?.filters?.[ref.index] : undefined;
  if (!filter) return undefined;
  const resolved = resolve(query, metadata, options).stages[ref.stage]?.filters[ref.index];
  const subject = resolved?.kind === "call" ? resolved.args[0] : undefined;
  return readFilterExpr(filter, subject?.type ?? "unknown", options);
}

/** `readFilter` for a filter expression whose column has type `type`. */
export function readFilterExpr(
  filter: Expr,
  type: BaseType,
  options: ListingOptions = {},
): FilterReading {
  const custom: FilterReading = { kind: "custom", filter };
  if (filter.type !== "call") return custom;
  const functions = options.functions ?? builtinFunctions();
  const def = functions.get(filter.fn);
  if (!def) return custom;
  const editor = editorFor(def, type);
  const [subject, ...rest] = filter.args;
  if (!editor || (subject?.type !== "column" && subject?.type !== "custom")) return custom;
  const input = inputOf(editor, def.name, rest, filter.options);
  if (!input) return custom;
  const column = { ref: subject, baseType: type };
  const built = buildFilter(column, def.name, input, options);
  return sameExpr(built, filter) ? { kind: "operator", column, operator: def.name, input } : custom;
}

/** The input a filter's values would have come from; undefined when they could not have. */
function inputOf(
  editor: FilterEditor,
  fn: string,
  values: readonly Expr[],
  options: Record<string, Json> | undefined,
): FilterInput | undefined {
  const constant = (expr: Expr | undefined): FilterValue | undefined =>
    expr?.type === "literal" && expr.value !== null ? expr.value : undefined;
  const text = (expr: Expr | undefined): string | undefined => {
    const value = constant(expr);
    return typeof value === "string" ? value : undefined;
  };
  switch (editor) {
    case "none":
      return values.length === 0 ? { editor } : undefined;
    case "one": {
      const value = constant(values[0]);
      if (values.length !== 1 || value === undefined) return undefined;
      const caseSensitive = options?.caseSensitive;
      return typeof caseSensitive === "boolean"
        ? { editor, value, caseSensitive }
        : { editor, value };
    }
    case "two": {
      const [from, to] = [constant(values[0]), constant(values[1])];
      return values.length === 2 && from !== undefined && to !== undefined
        ? { editor, from, to }
        : undefined;
    }
    case "list": {
      const items = values.map(constant);
      return items.every((item) => item !== undefined)
        ? { editor, values: items as FilterValue[] }
        : undefined;
    }
    case "date": {
      const value = text(values[0]);
      return values.length === 1 && value !== undefined ? { editor, value } : undefined;
    }
    case "date-range": {
      if (values.length !== 2) return undefined;
      const [first, last] = values;
      const end = (expr: Expr | undefined, isEnd: boolean): string | null | undefined => {
        if (expr?.type === "literal" && expr.value === null) return null;
        const value = text(expr);
        if (value === undefined) return undefined;
        // "Is within" ends before the day after the last day included.
        if (isEnd && fn === "time-range" && expr?.type === "literal" && expr.as === "date") {
          return shiftDay(value, -1);
        }
        return value;
      };
      const from = end(first, false);
      const to = end(last, true);
      return from === undefined || to === undefined ? undefined : { editor, from, to };
    }
    case "relative": {
      const period = relativeOptionsSchema.safeParse(options);
      return values.length === 0 && period.success ? { editor, period: period.data } : undefined;
    }
  }
}
