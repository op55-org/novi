import {
  type DateRange,
  dateRangeSchema,
  type PARAMETER_OPERATORS,
  type Parameter,
  type ParameterType,
  type ParameterValue,
  parameterOperator,
  type TemplateTag,
  tagLabel,
} from "./query.ts";
import { isDateOnly, parseTime } from "./time.ts";

/**
 * Digits without the zeroes at their end, in one scan from there. A pattern
 * (`/0+$/`) starts again at every zero before the last other digit: work
 * that grows with the square of a length the sender of the text chooses.
 */
export function withoutEndZeroes(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  return digits.slice(0, end);
}

/** A decimal's digits without redundant zeroes, and how many of them are before its point. */
function readDecimal(value: string | number) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value).trim());
  if (!match) return undefined;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  const digits = whole + fraction;
  if (!digits) return undefined;
  const first = digits.search(/[1-9]/);
  if (first === -1) return { sign: "", significant: "", point: 0 };
  return {
    sign: sign === "-" ? "-" : "",
    significant: withoutEndZeroes(digits.slice(first)),
    point: whole.length + Number(exponent) - first,
  };
}

/**
 * Digits of a decimal, without redundant zeroes; undefined past the 38
 * databases hold. Move the point in the text itself so two distinct ids or
 * long fractions never meet in a double. Bound the expanded size before
 * padding, even for an exponent in a link.
 */
export function decimalDigits(value: string | number): string | undefined {
  const read = readDecimal(value);
  if (!read) return undefined;
  const { sign, significant, point } = read;
  if (significant === "") return "0";
  if (Math.max(1, point) + Math.max(0, significant.length - point) > 38) return undefined;
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${significant}`;
  if (point >= significant.length) return sign + significant.padEnd(point, "0");
  return `${sign}${significant.slice(0, point)}.${significant.slice(point)}`;
}

/** A finite double written out whole. Doubling it is exact, so the digits are, at most 767 of them. */
function exactDecimal(value: number): string {
  let whole = value;
  let places = 0;
  for (; !Number.isInteger(whole); places++) whole *= 2;
  return `${BigInt(whole) * 5n ** BigInt(places)}e-${places}`;
}

/**
 * Whether a double is the number `text` writes: the text is how the double
 * is written back (1.5e-7), or every digit of what it holds (2⁻³⁸ written
 * out). Any other text, however close, is another number.
 */
function isDouble(value: number, text: string): boolean {
  if (!Number.isFinite(value)) return false;
  const given = readDecimal(text);
  return [String(value), exactDecimal(value)].some((written) => {
    const read = readDecimal(written);
    return (
      read !== undefined &&
      read.sign === given?.sign &&
      read.significant === given.significant &&
      read.point === given.point
    );
  });
}

/**
 * The number an input gives, for everything that reads one. A number given
 * as one is a double already. Text keeps its digits, at most 38 of them. An
 * exponent is read as the digits of the whole number it writes, or as the
 * double that is the number, however many zeroes its digits would need
 * (`1e300`, 2⁻³⁸); else as its digits. Undefined for what is no number, and
 * for one that neither 38 digits nor a double is: nothing is rounded.
 */
export function numberValue(item: unknown): string | number | undefined {
  if (typeof item === "number") return Number.isFinite(item) ? item : undefined;
  if (typeof item !== "string") return undefined;
  const text = item.trim();
  const digits = decimalDigits(text);
  if (!/e/i.test(text)) return digits === undefined ? undefined : text;
  if (digits !== undefined && !digits.includes(".")) return digits;
  const value = Number(text);
  return isDouble(value, text) ? value : digits;
}

type ParameterOperator = (typeof PARAMETER_OPERATORS)[number];

/**
 * How many values a comparison takes: `one`; `several`, where the filter
 * allows it (`multiple`), and one otherwise; or `ends`, the two ends of a
 * range, of which the last may be left out.
 */
export type ParameterCount = "one" | "several" | "ends";

/** What one comparison of a kind of filter can be given. */
export interface ParameterComparison {
  takes: ParameterCount;
  /**
   * Whether the values of the fields it filters can be listed to choose
   * from: only where a value is compared whole, and typed or picked by
   * itself. A fixed list fits every comparison.
   */
  lists: boolean;
}

const one: ParameterComparison = { takes: "one", lists: false };
const several: ParameterComparison = { takes: "several", lists: false };
const ends: ParameterComparison = { takes: "ends", lists: false };
const whole: ParameterComparison = { takes: "several", lists: true };

/**
 * The comparisons each kind of filter makes, how many values each takes,
 * and which list the values of their fields. What is not here no filter
 * can ask: a save refuses it, a run refuses it, and no screen offers it. A
 * period (`date-range`) is one value, and its two comparisons are one, "is
 * within", under two names.
 *
 * It is here, below the query library that builds the conditions, because
 * the contract of a save reads it too; everything above asks the library
 * (`parameterValuesFor`).
 */
export const PARAMETER_COMPARISONS: Readonly<
  Record<ParameterType, Readonly<Partial<Record<ParameterOperator, ParameterComparison>>>>
> = {
  text: { equals: whole, "not-equals": whole, contains: several, "starts-with": several },
  number: {
    equals: whole,
    "not-equals": whole,
    between: ends,
    "greater-than": one,
    "less-than": one,
  },
  boolean: { equals: one, "not-equals": one },
  date: {
    equals: several,
    "not-equals": several,
    between: ends,
    "greater-than": one,
    "less-than": one,
  },
  "date-range": { between: one, equals: one },
};

/** What decides how a filter's value is read: its kind, its comparison, and whether it takes several. */
export type ParameterKind = Pick<Parameter, "type" | "operator" | "multiple">;

/** What a filter's comparison can be given; undefined for one its kind does not make. */
export function parameterComparison(parameter: ParameterKind): ParameterComparison | undefined {
  return PARAMETER_COMPARISONS[parameter.type][parameterOperator(parameter)];
}

/** How many values a filter's comparison takes; undefined for one its kind does not make. */
export function parameterCount(parameter: ParameterKind): ParameterCount | undefined {
  return parameterComparison(parameter)?.takes;
}

/** The most values a filter takes at once. */
export function parameterLimit(parameter: ParameterKind): number {
  const count = parameterCount(parameter);
  if (count === "ends") return 2;
  return count === "several" && parameter.multiple === true ? Number.POSITIVE_INFINITY : 1;
}

/** A period as the address and a fixed list spell it, which `readRange` reads back. */
export function rangeText(range: DateRange): string {
  if (range.type === "relative") {
    return `${range.direction}-${range.amount}-${range.unit}${range.includeCurrent ? "-incl" : ""}`;
  }
  return `${range.from ?? ""}~${range.to ?? ""}`;
}

/** A range as the address or a fixed choice spells it, or as a calendar gives it. */
function readRange(raw: unknown): DateRange | undefined {
  if (typeof raw === "string") {
    const relative = /^(last|next|current)-(\d{1,5})-([a-z]+?)(-incl)?$/.exec(raw);
    if (relative) {
      raw = {
        type: "relative",
        direction: relative[1],
        amount: Number(relative[2]),
        unit: relative[3],
        includeCurrent: relative[4] !== undefined,
      };
    } else {
      const at = raw.indexOf("~");
      if (at === -1) return undefined;
      raw = { type: "absolute", from: raw.slice(0, at) || null, to: raw.slice(at + 1) || null };
    }
  }
  const parsed = dateRangeSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const range = parsed.data;
  if (range.type === "relative") return range;
  const [from, to] = [range.from, range.to].map((end) => (end?.trim() ? end : null));
  const ends = [from, to].filter((end) => typeof end === "string");
  if (ends.length === 0 || ends.some((end) => parseTime(end, "UTC") === null)) return undefined;
  return { type: "absolute", from: from ?? null, to: to ?? null };
}

/** One item of a filter input, including one end of a pair or a whole date range. */
export function parameterItem(
  type: ParameterType,
  raw: unknown,
): string | number | boolean | DateRange | undefined {
  if (typeof raw === "string" && raw.length > 10_000) return undefined;
  switch (type) {
    case "text":
      return typeof raw === "string" || typeof raw === "number" ? String(raw) : undefined;
    case "number":
      return numberValue(raw);
    case "boolean":
      if (raw === true || raw === "true") return true;
      if (raw === false || raw === "false") return false;
      return undefined;
    case "date": {
      const day = typeof raw === "string" ? raw.trim() : "";
      return isDateOnly(day) && parseTime(day, "UTC") !== null ? day : undefined;
    }
    case "date-range":
      return readRange(raw);
  }
}

/** Whether an item of a list stands for no value: blank text, as in `hasValue`. */
const isBlank = (item: unknown) => item === null || (typeof item === "string" && !item.trim());

/**
 * A filter's value as its kind and comparison read it, whatever gave it: a
 * control, the address, a default as it was saved, a run's request. Null
 * is no value, and undefined one the filter cannot take: text where a
 * number goes, or more values than its comparison takes. Everything that
 * shows, compares, or asks for a filter's value reads it here, so what the
 * screen says is what the database is asked.
 */
export function readParameterValue(
  parameter: ParameterKind,
  raw: unknown,
): ParameterValue | undefined {
  const { type } = parameter;
  if (raw === "" || raw === null) return null;
  if (!Array.isArray(raw)) return parameterItem(type, raw);
  const given = raw.filter((item) => !isBlank(item));
  if (given.length > parameterLimit(parameter)) return undefined;
  const values: (string | number)[] = [];
  for (const each of given) {
    const item = parameterItem(type, each);
    // Yes or no, and a period, are one value: a list of one is that one.
    if (typeof item !== "string" && typeof item !== "number") return item;
    values.push(item);
  }
  return values;
}

/** What makes two choices of one kind the same choice, however each is spelled. */
export function parameterItemKey(type: ParameterType, item: string | number | boolean): string {
  if (type === "number") {
    const read = numberValue(item) ?? String(item);
    return decimalDigits(read) ?? String(read);
  }
  const value = parameterItem(type, item);
  return typeof value === "object" ? rangeText(value) : String(value ?? item);
}

/**
 * The first thing a filter's settings ask that no filter of its kind can
 * do, at its place in the document: a comparison its kind does not make,
 * several values where it takes one, a fixed choice that cannot be
 * applied or is another one spelled differently, no fixed choice at all
 * where it must have a value, a default it cannot use.
 * `multiple` on a comparison that takes one value says nothing where
 * another comparison of the kind takes several.
 */
export function parameterIssue(
  parameter: Parameter,
): { path: (string | number)[]; message: string } | undefined {
  const { type, name } = parameter;
  if (parameterCount(parameter) === undefined) {
    return {
      path: ["operator"],
      message: `${name} cannot compare values this way. Choose another condition or remove this filter.`,
    };
  }
  const comparisons = Object.values(PARAMETER_COMPARISONS[type]);
  if (parameter.multiple && !comparisons.some(({ takes }) => takes === "several")) {
    return {
      path: ["multiple"],
      message: `${name} takes one value. Turn off several values or remove this filter.`,
    };
  }
  if (parameter.values?.source === "list") {
    const seen = new Map<string, string | number>();
    for (const [index, { value }] of parameter.values.options.entries()) {
      const path = ["values", "options", index, "value"];
      if (isBlank(value)) {
        return {
          path,
          message: `A choice of ${name} has no value. Give it one, or take it off the list.`,
        };
      }
      if (parameterItem(type, value) === undefined) {
        return {
          path,
          message: `“${value}” is not a valid choice for ${name}. Change the list or remove this filter.`,
        };
      }
      const key = parameterItemKey(type, value);
      const same = seen.get(key);
      if (same !== undefined) {
        return {
          path,
          message: `“${value}” and “${same}” are the same choice for ${name}. Keep one of them in the list, or remove this filter.`,
        };
      }
      seen.set(key, value);
    }
    if (parameter.required && seen.size === 0) {
      return {
        path: ["values", "options"],
        message: `${name} must have a value, and its list has none to choose. Add one to the list, or choose another source for its choices.`,
      };
    }
  }
  if (parameter.default !== undefined && !readable(parameter, parameter.default)) {
    return {
      path: ["default"],
      message: `${name} cannot use its default. Choose another value or clear it.`,
    };
  }
  return undefined;
}

const readable = (parameter: ParameterKind, value: ParameterValue) =>
  isBlank(value) || readParameterValue(parameter, value) !== undefined;

/**
 * One value of a SQL variable as its type reads it, which its statement is
 * given: read as a filter's is, but for a date and time where a filter
 * takes a day. Undefined for one it does not take. A period is two values,
 * so it is none.
 */
export function tagItem(type: ParameterType, raw: unknown): string | number | boolean | undefined {
  if (type === "date")
    return typeof raw === "string" && parseTime(raw, "UTC") !== null ? raw.trim() : undefined;
  const item = parameterItem(type, raw);
  return typeof item === "object" ? undefined : item;
}

/**
 * What keeps every value from a SQL question's variable, at the place in it
 * to mend: a comparison its type does not make, or a period where one value
 * goes. A save, a filter wired to it, and a run that has a value for it all
 * ask this.
 */
export function tagMisfit(tag: TemplateTag): { path: string[]; message: string } | undefined {
  if (tag.kind === "field-filter") {
    return parameterCount(tag) !== undefined
      ? undefined
      : {
          path: ["operator"],
          message: `${tagLabel(tag)} cannot compare values this way. Choose another condition.`,
        };
  }
  return tag.type !== "date-range"
    ? undefined
    : {
        path: ["type"],
        message: `${tagLabel(tag)} cannot take a range of dates as a value. Make it a field filter, or choose another type.`,
      };
}

/**
 * What is wrong with a SQL question's variable, at its place in it: one no
 * value fits (`tagMisfit`), or a default no run could use, so saving it
 * would leave the question unable to run as it opens.
 */
export function tagIssue(tag: TemplateTag): { path: string[]; message: string } | undefined {
  const misfit = tagMisfit(tag);
  if (misfit) return misfit;
  const value = tag.default;
  if (value === undefined || isBlank(value)) return undefined;
  const values = Array.isArray(value) ? value : [value];
  const taken =
    tag.kind === "field-filter"
      ? readable(tag, value)
      : (tag.multiple === true || values.length <= 1) &&
        values.every((item) => tagItem(tag.type, item) !== undefined);
  return taken
    ? undefined
    : {
        path: ["default"],
        message: `${tagLabel(tag)} cannot use its default. Choose another value or clear it.`,
      };
}
