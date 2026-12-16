import { type DateRange, dateRangeSchema, type Parameter, type ParameterType } from "./query.ts";
import { isDateOnly, parseTime } from "./time.ts";

/**
 * Digits of a decimal, without redundant zeroes. Move the point in the
 * text itself so two distinct ids or long fractions never meet in a double.
 * Bound the expanded size before padding, even for an exponent in a link.
 */
export function decimalDigits(value: string | number): string | undefined {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value).trim());
  if (!match) return undefined;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  const digits = whole + fraction;
  if (!digits) return undefined;
  const first = digits.search(/[1-9]/);
  if (first === -1) return "0";
  const significant = digits.slice(first).replace(/0+$/, "");
  const point = whole.length + Number(exponent) - first;
  if (Math.max(1, point) + Math.max(0, significant.length - point) > 38) return undefined;
  const prefix = sign === "-" ? "-" : "";
  if (point <= 0) return `${prefix}0.${"0".repeat(-point)}${significant}`;
  if (point >= significant.length) return prefix + significant.padEnd(point, "0");
  return `${prefix}${significant.slice(0, point)}.${significant.slice(point)}`;
}

/** The number as given, expanding an exponent before a query can round its digits. */
export function numberValue(item: unknown): string | number | undefined {
  if (typeof item === "number") return Number.isFinite(item) ? item : undefined;
  if (typeof item !== "string") return undefined;
  const text = item.trim();
  const digits = decimalDigits(text);
  if (digits === undefined) return undefined;
  return /e/i.test(text) ? digits : text;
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
  if (range.type === "absolute") {
    const ends = [range.from, range.to];
    if (
      ends.every((end) => end === null) ||
      ends.some((end) => end !== null && parseTime(end, "UTC") === null)
    )
      return undefined;
  }
  return range;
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
    case "date":
      return typeof raw === "string" && isDateOnly(raw) && parseTime(raw, "UTC") !== null
        ? raw
        : undefined;
    case "date-range":
      return readRange(raw);
  }
}

/** The first fixed choice a person cannot apply, at its place in the document. */
export function parameterListIssue(parameter: Parameter) {
  if (parameter.values?.source !== "list") return undefined;
  for (const [index, option] of parameter.values.options.entries()) {
    const value = parameterItem(parameter.type, option.value);
    if (value === undefined || (typeof value === "string" && !value.trim())) {
      return {
        path: ["values", "options", index, "value"],
        message: `“${option.value}” is not a valid choice for ${parameter.name}. Change the list or remove this filter.`,
      };
    }
  }
  return undefined;
}
