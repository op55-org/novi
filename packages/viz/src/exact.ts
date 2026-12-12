import type { ColumnData, ResultColumn, ResultSet } from "@novi/core";
import { typeFamily } from "@novi/core";
import type { FieldRule, ValueMapping } from "herceg/fields";

/**
 * Numbers a result carries as their digits (`encoding: "string"`): whole
 * numbers past 2^53, which a double cannot hold. A drawing places them at
 * doubles; everything that writes or orders them reads the digits.
 *
 * Each row's double is the nearest to its value, moved by the least that
 * keeps distinct values apart in their exact order (2^53 + 1 and 2^53 + 3
 * are both nearest 2^53 + 2's neighbors, and stay two values, in order).
 * A sort over the doubles, Herceg's in a grid or a pivot's headers, is
 * then a sort by the exact values, and a drawing places each within a few
 * parts in 10^16 of where it stands. A double that is not its value is
 * written as its digits, through a value mapping of its column's display
 * (`exactRules`).
 */
export interface ExactColumn {
  /** Each row's double; NaN where the row has no number. */
  values: Float64Array;
  /** The digits each double stands for, canonical ("-12.5"), where the double is not them. */
  digits: ReadonlyMap<number, string>;
}

/** Whether a column holds numbers carried as digits. */
export function carriedAsDigits(
  column: Pick<ResultColumn, "baseType"> & { encoding?: ResultColumn["encoding"] | undefined },
): boolean {
  return (
    typeFamily(column.baseType) === "number" &&
    (column.encoding === "string" || column.encoding === "dict")
  );
}

const NUMBER_TEXT = /^([+-])?(\d+)(?:\.(\d*))?$/;

/**
 * A number's digits written one way for every way of writing it: no sign
 * but a minus, no leading zeros, no trailing zeros after the point, and
 * zero unsigned ("-0012.50" is "-12.5"); undefined where the text is no
 * number written in digits.
 */
export function canonicalDigits(text: string): string | undefined {
  const match = NUMBER_TEXT.exec(text.trim());
  if (match === null) return undefined;
  const whole = (match[2] ?? "").replace(/^0+(?=\d)/, "");
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  const magnitude = fraction === "" ? whole : `${whole}.${fraction}`;
  return match[1] === "-" && magnitude !== "0" ? `-${magnitude}` : magnitude;
}

/** Compares two canonical numbers' values exactly: negative, zero, or positive as `a` is below, at, or above `b`. */
export function compareDigits(a: string, b: string): number {
  const negative = a.startsWith("-");
  if (negative !== b.startsWith("-")) return negative ? -1 : 1;
  const sign = negative ? -1 : 1;
  const [aWhole = "", aFraction = ""] = (negative ? a.slice(1) : a).split(".");
  const [bWhole = "", bFraction = ""] = (negative ? b.slice(1) : b).split(".");
  if (aWhole.length !== bWhole.length) return (aWhole.length - bWhole.length) * sign;
  if (aWhole !== bWhole) return (aWhole < bWhole ? -1 : 1) * sign;
  // Fractions without trailing zeros order as their digits do.
  if (aFraction === bFraction) return 0;
  return (aFraction < bFraction ? -1 : 1) * sign;
}

/** The least double above `value`. */
function above(value: number): number {
  if (value === 0) return Number.MIN_VALUE;
  const bits = new Float64Array([value]);
  const word = new BigInt64Array(bits.buffer);
  word[0] = (word[0] ?? 0n) + (value > 0 ? 1n : -1n);
  return bits[0] ?? value;
}

/** A double's digits, canonical: its shortest decimal, written out without an exponent. */
function digitsOfDouble(value: number): string | undefined {
  if (Number.isInteger(value)) return canonicalDigits(BigInt(value).toString());
  const text = String(value);
  if (!text.includes("e")) return canonicalDigits(text);
  const [mantissa = "", exponent = "0"] = text.split("e");
  const negative = mantissa.startsWith("-");
  const [whole = "", fraction = ""] = (negative ? mantissa.slice(1) : mantissa).split(".");
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  const written =
    point <= 0
      ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length
        ? digits + "0".repeat(point - digits.length)
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return canonicalDigits(negative ? `-${written}` : written);
}

/**
 * A value's digits as a column carried as digits holds it (`carriedAsDigits`):
 * canonical, from its text or, for a double among them, its shortest
 * decimal (whose nearest double is it); undefined where the value is missing
 * or no number.
 */
export function digitsOf(value: unknown): string | undefined {
  if (typeof value === "string") return canonicalDigits(value);
  if (typeof value === "number" && Number.isFinite(value)) return digitsOfDouble(value);
  return undefined;
}

const made = new WeakMap<object, ExactColumn>();

/** The doubles and digits of a column carried as digits (`carriedAsDigits`), made once per column's data. */
export function exactColumn(data: ColumnData | undefined, rowCount: number): ExactColumn {
  const key = data ?? EMPTY_DATA;
  const held = made.get(key);
  if (held !== undefined && held.values.length === rowCount) return held;
  const texts: (string | undefined)[] = [];
  for (let row = 0; row < rowCount; row++) {
    const value = Array.isArray(data)
      ? data[row]
      : data === undefined
        ? undefined
        : data.dictionary[data.codes[row] ?? -1];
    texts.push(digitsOf(value));
  }
  // Distinct values in their exact order, each at the nearest double above
  // the one before it.
  const distinct = [...new Set(texts.filter((text) => text !== undefined))].sort(compareDigits);
  const at = new Map<string, number>();
  const digits = new Map<number, string>();
  let last = Number.NEGATIVE_INFINITY;
  for (const text of distinct) {
    let value = Number(text);
    // Past a double's range a value has no place to be drawn: it is missing.
    if (!Number.isFinite(value)) continue;
    if (value <= last) value = above(last);
    last = value;
    at.set(text, value);
    if (digitsOfDouble(value) !== text) digits.set(value, text);
  }
  const values = Float64Array.from(texts, (text) =>
    text === undefined ? Number.NaN : (at.get(text) ?? Number.NaN),
  );
  const exact = { values, digits };
  made.set(key, exact);
  return exact;
}

const EMPTY_DATA: string[] = [];

/** A field display's format that is a set of `Intl.NumberFormat` options: none of Herceg's other forms. */
function intlOptions(format: unknown): Intl.NumberFormatOptions | undefined {
  if (format === null || typeof format !== "object") return undefined;
  for (const key of ["number", "time", "duration", "prefix", "si", "binary"]) {
    if (key in format) return undefined;
  }
  return format as Intl.NumberFormatOptions;
}

/**
 * Digits as a format writes them, exactly: `Intl.NumberFormat` writes a
 * number given as its digits without rounding it to a double first. A
 * format of Herceg's other forms (patterns, durations, prefixes) is
 * written as Herceg's default writes numbers: to two decimals, or to three
 * significant digits below one.
 */
export function writeDigits(digits: string, format: unknown, locale: string | undefined): string {
  const own = intlOptions(format);
  const small = compareDigits(digits.replace(/^-/, ""), "1") < 0 && digits !== "0";
  const options = own ?? (small ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 2 });
  // Intl writes a number given as a string exactly (ECMA-402's
  // `Intl.NumberFormat` v3); TypeScript's lib types the argument as a number.
  return new Intl.NumberFormat(locale, options).format(digits as unknown as number);
}

/**
 * The rules that write each value of a column carried as digits as its
 * digits, where the double it is drawn at is not them: a value mapping
 * per such double, after the column's own mappings (a later rule's
 * mappings replace earlier ones whole, so the column's are kept first, and
 * win). Written in the column's format, as `writeDigits` writes it.
 */
export function exactRules(
  result: ResultSet,
  rules: readonly FieldRule[],
  locale: string | undefined,
): FieldRule[] {
  const out: FieldRule[] = [];
  result.columns.forEach((column, index) => {
    if (!carriedAsDigits(column)) return;
    const { digits } = exactColumn(result.data[index], result.rowCount);
    if (digits.size === 0) return;
    let own: readonly ValueMapping[] = [];
    let format: unknown;
    for (const rule of rules) {
      if (rule.match !== column.name) continue;
      if (rule.mappings !== undefined) own = rule.mappings === false ? [] : rule.mappings;
      if (rule.format !== undefined) format = rule.format;
    }
    const exact: ValueMapping[] = [...digits].map(([value, text]) => ({
      value,
      text: writeDigits(text, format, locale),
    }));
    out.push({ match: column.name, mappings: [...own, ...exact] });
  });
  return out;
}
