import type { ColumnData, ResultColumn, ResultSet } from "@novi/core";
import { type Binning, binEnd, binStart, exactBin, typeFamily, withoutEndZeroes } from "@novi/core";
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
 * then a sort by the exact values, and many close values may need many
 * successive doubles. A double that is not its value is
 * written as its digits, through a value mapping of its column's display
 * (`exactRules`).
 */
export interface ExactColumn {
  /** Each row's double; NaN where the row has no number. */
  values: Float64Array;
  /**
   * The digits each double stands for, canonical ("-12.5"), where the double
   * is not them, or is written otherwise (2^60 reads "1152921504606847000").
   */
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
  const fraction = withoutEndZeroes(match[3] ?? "");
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
export function above(value: number): number {
  if (value === 0) return Number.MIN_VALUE;
  const bits = new Float64Array([value]);
  const word = new BigInt64Array(bits.buffer);
  word[0] = (word[0] ?? 0n) + (value > 0 ? 1n : -1n);
  return bits[0] ?? value;
}

/** A double's digits, canonical: a whole number's own, else its shortest decimal. */
function digitsOfDouble(value: number): string | undefined {
  return Number.isInteger(value)
    ? canonicalDigits(BigInt(value).toString())
    : shortestDigits(value);
}

/**
 * The digits a finite double is written by, canonical: its shortest decimal,
 * without an exponent. A whole number past 2^53 may be written as another
 * that shares its double (2^60 as "1152921504606847000").
 */
function shortestDigits(value: number): string | undefined {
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

/**
 * A number as a click stands for it: the double where it is the number
 * itself, else the digits the window gave (a decimal no double holds, or a
 * whole number past 2^53).
 */
export function clickedNumber(value: number, digits: string | null | undefined): number | string {
  if (typeof digits !== "string") return value;
  return Math.abs(value) > Number.MAX_SAFE_INTEGER || digitsOf(value) !== digits ? digits : value;
}

/**
 * Digits as a click or a filter takes them: a number where a double holds
 * them, else the digits.
 */
export function numberOf(digits: string): number | string {
  const value = Number(digits);
  return digitsOf(value) === digits ? value : digits;
}

/**
 * The bin a number is in, by its edges' digits: a number given as digits is
 * cut exactly (`exactBin`), a double among the doubles, as the query's own
 * bins of doubles are (`binStart`).
 */
export function binOf(value: number | string, binning: Binning): { from: string; to: string } {
  const bin =
    typeof value === "string"
      ? exactBin(value, binning)
      : { start: binStart(value, binning), end: binEnd(value, binning) };
  const [from, to] = [digitsOf(bin?.start), digitsOf(bin?.end)];
  if (from === undefined || to === undefined) {
    throw new RangeError("A bin needs a number, and edges a double can hold.");
  }
  return { from, to };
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
    if (digitsOfDouble(value) !== text || shortestDigits(value) !== text) digits.set(value, text);
  }
  const values = Float64Array.from(texts, (text) =>
    text === undefined ? Number.NaN : (at.get(text) ?? Number.NaN),
  );
  const exact = { values, digits };
  made.set(key, exact);
  return exact;
}

const EMPTY_DATA: string[] = [];

/** Recover an amount from a coordinate of this column, even after filtering or sorting rows. */
export function amountsOf(result: ResultSet, name: string): (coordinate: number) => string {
  const index = result.columns.findIndex((column) => column.name === name);
  const column = result.columns[index];
  const exact =
    column && carriedAsDigits(column)
      ? exactColumn(result.data[index], result.rowCount).digits
      : undefined;
  return (coordinate) => {
    const amount = exact?.get(coordinate) ?? digitsOf(coordinate);
    if (amount === undefined) throw new RangeError("An amount needs a finite value.");
    return amount;
  };
}

function units(text: string, scale: number): bigint {
  const [whole = "0", fraction = ""] = text.split(".");
  return BigInt(whole + fraction.padEnd(scale, "0"));
}

function places(text: string): number {
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

/** Sum canonical decimals in integer units of the finest place present. */
export function sumDigits(texts: Iterable<string>): string {
  let scale = 0;
  let total = 0n;
  for (const text of texts) {
    const precision = places(text);
    if (precision > scale) {
      total *= 10n ** BigInt(precision - scale);
      scale = precision;
    }
    total += units(text, scale);
  }
  return pointed(total, scale);
}

/** Integer units as the canonical decimal they are at `scale` places. */
function pointed(total: bigint, scale: number): string {
  if (!scale) return String(total);
  const digits = (total < 0n ? -total : total).toString().padStart(scale + 1, "0");
  const fraction = withoutEndZeroes(digits.slice(-scale));
  return (total < 0n ? "-" : "") + digits.slice(0, -scale) + (fraction ? "." + fraction : "");
}

/** Exact difference of canonical decimals. */
export function difference(a: string, b: string): string {
  return sumDigits([a, b.startsWith("-") ? b.slice(1) : "-" + b]);
}

/**
 * How far apart, as a share of them, two numbers reckoned in doubles still
 * count as one that was rounded, as in Herceg's drawings: averages of a
 * million equal numbers differ by up to 3e-11.
 */
const ROUNDING = 1e-10;

/**
 * Whether two doubles are near enough to be one number that was rounded, so
 * that an axis Herceg fits to them shows one place. Whole numbers a double
 * holds are exact.
 */
export function aRoundingApart(a: number, b: number): boolean {
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) return false;
  return Math.abs(b - a) <= ROUNDING * Math.max(Math.abs(a), Math.abs(b));
}

/**
 * How far a number went, by its digits before and after: none where only
 * rounding tells the two apart, as it does averages of equal numbers over
 * groups of different sizes. `columns` are those the two are of: numbers of
 * a type that is exact, and whole numbers a double holds, are never rounded.
 */
export function changeBetween(
  before: string,
  after: string,
  columns: readonly Pick<ResultColumn, "baseType">[],
): string {
  const reckoned = columns.some(({ baseType }) => baseType === "float");
  return reckoned && aRoundingApart(Number(before), Number(after))
    ? "0"
    : difference(after, before);
}

/**
 * The first quartile, the median, and the third of `count` numbers, `of`
 * giving the canonical digits of each by its rank from the least, 0: where
 * a quarter of the way falls between two of them, as far between their
 * values (the usual rule, and Herceg's). At least one number.
 */
export function quartilesOf(count: number, of: (rank: number) => string): [string, string, string] {
  const at = (quarter: number): string => {
    const steps = (count - 1) * quarter;
    const rank = Math.floor(steps / 4);
    const below = of(rank);
    const over = rank + 1 < count ? of(rank + 1) : below;
    const past = steps % 4;
    // A quarter of a number is it times 25 with the point moved two places.
    const four = sumDigits([
      ...Array.from({ length: 4 - past }, () => below),
      ...Array.from({ length: past }, () => over),
    ]);
    const scale = places(four);
    return pointed(units(four, scale) * 25n, scale + 2);
  };
  return [at(1), at(2), at(3)];
}

/**
 * Whether these numbers' sums, however they are grouped, are all doubles:
 * whole numbers whose sizes add up to no more than 2^53. Their sums can be
 * left to doubles.
 */
export function sumAsDoubles(values: ArrayLike<number>): boolean {
  let size = 0;
  for (let row = 0; row < values.length; row++) {
    const value = values[row] ?? Number.NaN;
    if (Number.isNaN(value)) continue;
    if (!Number.isInteger(value)) return false;
    size += Math.abs(value);
    if (size > Number.MAX_SAFE_INTEGER) return false;
  }
  return true;
}

/**
 * Whether adding doubles of one sign up, whichever of them and in whatever
 * order, gives the sum: up to 2^53 what is lost is too small to read, and
 * past it each must be a whole number of the steps doubles go in there.
 */
export function addExactly(values: Iterable<number>): boolean {
  const all = [...values].filter(Number.isFinite);
  const total = all.reduce((sum, value) => sum + Math.abs(value), 0);
  if (total <= Number.MAX_SAFE_INTEGER) return true;
  const step = above(total) - total;
  return all.every((value) => value % step === 0);
}

/**
 * Whether an amount (a sum, a difference) placed at a double would be read
 * there as another number, so it is written from its own digits: 2^53 + 1
 * is, and 0.3 at 0.1 + 0.2 is not in a format of a few decimals. A format
 * in units (a duration, bytes) rounds to figures any double holds.
 */
export function readsOtherwise(
  value: number,
  amount: string,
  format: unknown,
  locale: string | undefined,
): boolean {
  const written = Number.isFinite(value) ? shortestDigits(value) : undefined;
  if (written === undefined || written === amount || inUnits(format)) return false;
  return writeDigits(written, format, locale) !== writeDigits(amount, format, locale);
}

/** Whether the share of a positive whole is below a setting, before any rounding. */
export function belowShare(part: string, whole: string, threshold: number): boolean {
  const cutoff = digitsOf(threshold);
  if (!cutoff || whole === "0") return false;
  const scale = Math.max(places(part), places(whole));
  return (
    units(part, scale) * 10n ** BigInt(places(cutoff)) <
    units(whole, scale) * units(cutoff, places(cutoff))
  );
}

/** A share of a positive whole. Preserve which side of zero and one it lies on when rounded. */
export function shareOf(part: string, whole: string): number {
  const portion = ratio(part, whole);
  if (portion === 0 && part !== "0")
    return part.startsWith("-") ? -Number.MIN_VALUE : Number.MIN_VALUE;
  return compareDigits(part, whole) < 0 && portion === 1 ? 1 - Number.EPSILON / 2 : portion;
}

/** A ratio rounded to 17 significant decimal digits before conversion for plotting or formatting. */
export function ratio(a: string, b: string): number {
  const scale = Math.max(places(a), places(b));
  let numerator = units(a, scale);
  let denominator = units(b, scale);
  if (!denominator) throw new RangeError("A ratio needs a nonzero denominator.");
  if (!numerator) return 0;
  const negative = numerator < 0n !== denominator < 0n;
  if (numerator < 0n) numerator = -numerator;
  if (denominator < 0n) denominator = -denominator;
  let exponent = String(numerator).length - String(denominator).length;
  if (exponent < 0) numerator *= 10n ** BigInt(-exponent);
  else denominator *= 10n ** BigInt(exponent);
  if (numerator < denominator) {
    numerator *= 10n;
    exponent--;
  }
  const rounded = (numerator * 10n ** 16n + denominator / 2n) / denominator;
  return Number(`${negative ? "-" : ""}${rounded}e${exponent - 16}`);
}

const writers = new Map<string, Intl.NumberFormat>();

/** Exact decimal input to Intl.NumberFormat, whose TypeScript signature only names numbers. */
function decimal(digits: string, options: Intl.NumberFormatOptions, locale?: string): string {
  // Making one takes far longer than writing with it, and a drawing writes many amounts alike.
  const key = JSON.stringify([locale, options]);
  let writer = writers.get(key);
  if (writer === undefined) {
    writer = new Intl.NumberFormat(locale, options);
    writers.set(key, writer);
  }
  return writer.format(digits as unknown as number);
}

const PATTERN = /^([+( -])?(,)?(?:\.(\d+))?(~)?([dfegs%])?$/;
const PREFIXES = "yzafpnµm kMGTPEZY";

/** Writes a checked number pattern. Round before choosing the exponent or SI prefix. */
function patternText(
  digits: string,
  format: { number: string; prefix?: string; suffix?: string },
  locale?: string,
): string {
  const [, sign, comma, count, trim, kind] = PATTERN.exec(format.number) ?? [];
  const precision = kind === "d" ? 0 : Number(count ?? (kind ? 6 : 12));
  // A percent is past every double sooner than its digits are (`writeDigits`).
  if (kind === "%" && isPast(digits, 2)) return digits;
  const compact = !!trim || !kind;
  const abs = digits.replace(/^-/, "");
  const useGrouping = !!comma;
  const fixed = (value: string, places: number) =>
    decimal(
      value,
      {
        useGrouping,
        maximumFractionDigits: places,
        minimumFractionDigits: compact ? 0 : places,
      },
      locale,
    );
  let text: string;
  let zero = abs === "0";
  if (kind === "d" || kind === "f" || kind === "%") {
    const value = kind === "%" ? `${abs}e2` : abs;
    text = fixed(value, precision);
    zero = text === fixed("0", precision);
    if (kind === "%") text += "%";
  } else {
    const significant = kind === "e" ? precision + 1 : precision;
    // Scientific notation in an invariant locale gives the rounded
    // exponent even when the last digit carries into the next decade.
    const [mantissa = "0", power = "0"] = decimal(
      abs,
      { notation: "scientific", maximumSignificantDigits: significant },
      "en-US",
    ).split("E");
    const exponent = Number(power);
    if (kind === "e" || (kind !== "s" && (exponent < -6 || exponent >= significant))) {
      text = `${fixed(mantissa, significant - 1)}e${exponent >= 0 ? "+" : ""}${exponent}`;
    } else {
      const scale = kind === "s" ? Math.max(-8, Math.min(8, Math.floor(exponent / 3))) : 0;
      text = decimal(
        `${abs}e${-3 * scale}`,
        {
          useGrouping,
          minimumSignificantDigits: compact ? 1 : significant,
          maximumSignificantDigits: significant,
        },
        locale,
      );
      if (scale !== 0) text += PREFIXES[scale + 8];
    }
  }
  const body = (format.prefix ?? "") + text + (format.suffix ?? "");
  if (digits.startsWith("-") && !zero) {
    if (sign === "(") return `(${body})`;
    const minus = new Intl.NumberFormat(locale)
      .formatToParts(-1)
      .find((part) => part.type === "minusSign");
    return (minus?.value ?? "-") + body;
  }
  return (sign === "+" || sign === " " ? sign : "") + body;
}

/** Whether a format converts to units of its own: a duration, a unit's prefixes, bytes. */
function inUnits(format: unknown): boolean {
  return (
    typeof format === "object" &&
    format !== null &&
    ("duration" in format || "si" in format || "binary" in format)
  );
}

/** Whether digits, times a power of ten, are past every double. */
const isPast = (digits: string, power = 0): boolean =>
  !Number.isFinite(Number(`${digits}e${power}`));

/**
 * A number written from its decimal digits. Patterns and Intl options
 * round the digits directly. Unit conversions would round through a
 * double, so unit formats keep the input digits as remote grids do; so does
 * a number past every double, which Intl writes as infinite.
 */
export function writeDigits(digits: string, format: unknown, locale: string | undefined): string {
  if (isPast(digits)) return digits;
  if (format && typeof format === "object") {
    if ("number" in format && typeof format.number === "string")
      return patternText(digits, format as { number: string }, locale);
    if (inUnits(format)) return digits;
    return decimal(digits, format as Intl.NumberFormatOptions, locale);
  }
  const small = compareDigits(digits.replace(/^-/, ""), "1") < 0 && digits !== "0";
  return decimal(
    digits,
    small ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 2 },
    locale,
  );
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
