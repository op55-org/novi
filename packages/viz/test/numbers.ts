import { type ResultSet, typeFamily, valueAt } from "@novi/core";

/**
 * The suite's own reading of numbers a result carries as their digits: a
 * column whose type is a number (core's type families are the definition
 * of which types are numbers), its values text. The architecture states
 * the rule a drawing keeps: each is drawn at the nearest double, moved by
 * the least that keeps distinct values apart in their exact order, and is
 * written as its digits. The suite works that out here apart from
 * `src/exact.ts`: exact values as a whole number of units of the finest
 * decimal place a column's values use (`BigInt`), compared as such, and
 * doubles stepped through their bits.
 */

/** A column's digits: where each row stands, and what each such double stands for. */
interface Placed {
  /** Each row's double, as the rule places it; NaN for none. */
  values: Float64Array;
  /** Each row's digits as the result holds them; undefined for none. */
  digits: (string | undefined)[];
  /** The digits each double stands for. */
  byValue: Map<number, string>;
}

const placedColumns = new WeakMap<ResultSet, Map<string, Placed | null>>();

/** A number written as digits as an exact count of units of 10^-`scale`; undefined for no number. */
function units(text: string, scale: number): bigint | undefined {
  const match = /^\s*([+-]?)(\d+)(?:\.(\d*))?\s*$/.exec(text);
  if (match === null) return undefined;
  const fraction = (match[3] ?? "").padEnd(scale, "0");
  if (fraction.length > scale) return undefined;
  const magnitude = BigInt((match[2] ?? "0") + fraction);
  return match[1] === "-" ? -magnitude : magnitude;
}

/** The double next above `value`, by its bits. */
function nextUp(value: number): number {
  if (value === 0) return Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  view.setBigUint64(0, value > 0 ? bits + 1n : bits - 1n);
  return view.getFloat64(0);
}

function placedColumn(result: ResultSet, name: string): Placed | undefined {
  let columns = placedColumns.get(result);
  if (columns === undefined) {
    columns = new Map();
    placedColumns.set(result, columns);
  }
  const held = columns.get(name);
  if (held !== undefined) return held ?? undefined;
  const index = result.columns.findIndex((column) => column.name === name);
  const column = result.columns[index];
  const data = result.data[index];
  const digits: (string | undefined)[] = [];
  for (let row = 0; data !== undefined && row < result.rowCount; row++) {
    const value = valueAt(data, row);
    digits.push(typeof value === "string" ? value : undefined);
  }
  const placed =
    column !== undefined &&
    typeFamily(column.baseType) === "number" &&
    digits.some((text) => text !== undefined)
      ? place(digits)
      : null;
  columns.set(name, placed);
  return placed ?? undefined;
}

/** Numbers written as digits, each at its double by the rule. */
function place(digits: readonly (string | undefined)[]): Placed {
  // The finest place any value uses, so every value is a whole number of its units.
  const scale = Math.max(
    0,
    ...digits.map((text) => (text?.split(".")[1] ?? "").replace(/\s+$/, "").length),
  );
  const exact = digits.map((text) => (text === undefined ? undefined : units(text, scale)));
  const distinct = [...new Set(exact.filter((one) => one !== undefined))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const at = new Map<bigint, number>();
  const byValue = new Map<number, string>();
  let last = Number.NEGATIVE_INFINITY;
  for (const one of distinct) {
    // The nearest double: the digits read as a decimal number.
    let value = Number(written(one, scale));
    if (!Number.isFinite(value)) continue;
    if (value <= last) value = nextUp(last);
    last = value;
    at.set(one, value);
    byValue.set(value, written(one, scale));
  }
  return {
    values: Float64Array.from(exact, (one) =>
      one === undefined ? Number.NaN : (at.get(one) ?? Number.NaN),
    ),
    digits: exact.map((one) => (one === undefined ? undefined : written(one, scale))),
    byValue,
  };
}

/**
 * The columns a mark draws along one axis (a segment's two ends), placed as
 * one: a number of either stands at one double, in the order of them all.
 * Undefined where no column of them is carried as digits.
 */
function placedTogether(
  result: ResultSet,
  names: readonly string[],
): Map<string, Placed> | undefined {
  if (!names.some((name) => placedColumn(result, name) !== undefined)) return undefined;
  const texts = names.flatMap((name) =>
    Array.from({ length: result.rowCount }, (_, row) => textAt(result, name, row)),
  );
  const { values, digits, byValue } = place(texts);
  return new Map(
    names.map((name, index) => {
      const [from, to] = [index * result.rowCount, (index + 1) * result.rowCount];
      return [name, { values: values.slice(from, to), digits: digits.slice(from, to), byValue }];
    }),
  );
}

/** A number of the result as decimal text, however it is carried; undefined for none. */
function textAt(result: ResultSet, name: string, row: number): string | undefined {
  const data = result.data[result.columns.findIndex((column) => column.name === name)];
  const value = data === undefined ? null : valueAt(data, row);
  if (typeof value === "string") return value;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Number.isInteger(value) ? BigInt(value).toString() : String(value);
}

/** A count of units of 10^-`scale` written as a decimal number, without needless zeros. */
function written(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/**
 * The result as a drawing places it: each column of numbers carried as
 * digits a column of the doubles the rule places them at. What the suite
 * models of a drawing's geometry, its rows, and its clicks is read from it;
 * what it reads of a drawing's words, from the result as it is (`digitsOf`).
 * `together` names the columns a mark draws along one axis.
 */
export function placedResult(
  result: ResultSet,
  together: readonly (readonly string[])[] = [],
): ResultSet {
  const joined = new Map(together.flatMap((names) => [...(placedTogether(result, names) ?? [])]));
  const changed = result.columns.map(({ name }) => joined.get(name) ?? placedColumn(result, name));
  if (changed.every((one) => one === undefined)) return result;
  const placed: ResultSet = {
    ...result,
    columns: result.columns.map((column, index) =>
      changed[index] === undefined ? column : { ...column, encoding: "f64" as const },
    ),
    data: result.data.map((data, index) => {
      const own = changed[index];
      return own === undefined
        ? data
        : Array.from(own.values, (value) => (Number.isNaN(value) ? null : value));
    }),
  };
  origins.set(placed, result);
  joinedColumns.set(placed, joined);
  return placed;
}

/** The result each placed result was made of. */
const origins = new WeakMap<ResultSet, ResultSet>();

/** The columns of a placed result that were placed with another. */
const joinedColumns = new WeakMap<ResultSet, ReadonlyMap<string, Placed>>();

const placementOf = (result: ResultSet, name: string): Placed | undefined =>
  joinedColumns.get(result)?.get(name) ?? placedColumn(origins.get(result) ?? result, name);

/**
 * The digits a value of a column stands for, where the result carries the
 * column as digits: a row's digits, or those of the double the rule places
 * a value at; undefined for any other column or value.
 */
export function digitsOf(result: ResultSet, name: string, value: number): string | undefined {
  return placementOf(result, name)?.byValue.get(value);
}

/** The digits a row of a column carried as digits holds, as the suite writes them; undefined for none. */
export function rowDigits(result: ResultSet, name: string, row: number): string | undefined {
  return placementOf(result, name)?.digits[row];
}

/**
 * How far one number of a result is from another, worked out by their
 * digits and given as digits; undefined where either is none.
 */
export function apart(
  result: ResultSet,
  from: readonly [name: string, row: number],
  to: readonly [name: string, row: number],
): string | undefined {
  const own = sourceResult(result);
  const [start, end] = [from, to].map(([name, row]) => textAt(own, name, row));
  if (start === undefined || end === undefined) return undefined;
  const scale = Math.max(start.split(".")[1]?.length ?? 0, end.split(".")[1]?.length ?? 0);
  const [a, b] = [units(start, scale), units(end, scale)];
  // A number written with an exponent is as near as doubles take it.
  if (a === undefined || b === undefined) return String(Number(end) - Number(start));
  return written(b - a, scale);
}

/**
 * Compares two numbers, given as digits or as doubles, by their values:
 * below, at, or above zero as `a` is below, at, or above `b`. A double is
 * the shortest decimal that names it, as it travels.
 */
export function compareNumbers(a: string | number, b: string | number): number {
  // The shortest decimals that name two doubles stand in the order of the doubles.
  if (Number.isFinite(a) && Number.isFinite(b)) return Math.sign(Number(a) - Number(b));
  const [x, y] = [a, b].map((value) => {
    const text = String(value);
    if (!/e/i.test(text)) return text;
    // An exponent moves the point: written out by its digits.
    const [mantissa = "", power = "0"] = text.split(/e/i);
    const [whole = "", fraction = ""] = mantissa.replace("-", "").split(".");
    const digits = whole + fraction;
    const point = whole.length + Number(power);
    const out =
      point <= 0
        ? `0.${"0".repeat(-point)}${digits}`
        : `${digits.padEnd(point, "0").slice(0, point)}.${digits.slice(point)}`;
    return mantissa.startsWith("-") ? `-${out}` : out;
  });
  const scale = Math.max(x?.split(".")[1]?.length ?? 0, y?.split(".")[1]?.length ?? 0);
  const [own, other] = [units(x ?? "", scale), units(y ?? "", scale)];
  if (own === undefined || other === undefined) return Number.NaN;
  return own < other ? -1 : own > other ? 1 : 0;
}

/** The unplaced result, for the actual grid model and for exact expectations. */
export function sourceResult(result: ResultSet): ResultSet {
  return origins.get(result) ?? result;
}

/**
 * Whether values from `low` to `high` are drawn as one, level and in one
 * color: they are less than a ten-billionth of them apart, as averages of
 * equal numbers are, and not whole numbers a double holds.
 */
export function drawnAsOne(low: number, high: number): boolean {
  if (Number.isSafeInteger(low) && Number.isSafeInteger(high)) return low === high;
  return high - low <= 1e-10 * Math.max(Math.abs(low), Math.abs(high));
}

/** Put both periods on an integer scale before subtracting, even when they are a double apart. */
export function changeOf(now: string, before: string): number | undefined {
  const scale = Math.max(now.split(".")[1]?.length ?? 0, before.split(".")[1]?.length ?? 0);
  const a = units(now, scale);
  const b = units(before, scale);
  if (a === undefined || !b) return undefined;
  return Number(a - b) / Math.abs(Number(b));
}

/** Share against an integer goal, including an amount just shy of the goal. */
export function shareOfGoal(text: string, goal: number): number {
  const share = Number(text) / goal;
  if (share !== 1 || !Number.isInteger(goal)) return share;
  const scale = text.split(".")[1]?.length ?? 0;
  const held = units(text, scale);
  return held !== undefined && held < BigInt(goal) * 10n ** BigInt(scale)
    ? 0.9999999999999999
    : share;
}

/** Add the rows as whole units at the column's finest place, independent of chart arithmetic. */
export function rowSum(
  result: ResultSet,
  field: string,
  rows: readonly number[],
): string | undefined {
  const values = rows.flatMap((row) => rowDigits(result, field, row) ?? []);
  return sumTexts(values);
}

/**
 * What a measure adds up to over some rows, whichever way the result
 * carries it: digits, or doubles by the shortest decimals that name them
 * (0.1 and 0.2 are 0.3). Rows with no number add nothing; numbers written
 * with an exponent are added as doubles.
 */
export function amountIn(
  result: ResultSet,
  field: string,
  rows: readonly number[],
): string | number {
  const data = result.data[result.columns.findIndex((column) => column.name === field)];
  const texts = rows.flatMap((row) => {
    const value = data === undefined ? null : valueAt(data, row);
    const digits = rowDigits(result, field, row);
    if (digits !== undefined) return [digits];
    return typeof value === "number" && Number.isFinite(value) ? [String(value)] : [];
  });
  return texts.some((text) => text.includes("e"))
    ? texts.reduce((sum, text) => sum + Number(text), 0)
    : (sumTexts(texts) ?? 0);
}

/** Add decimal text at a common precision using the suite's integer parser. */
export function sumTexts(values: readonly string[]): string | undefined {
  if (!values.length) return undefined;
  const scale = values.reduce((max, digits) => Math.max(max, digits.split(".")[1]?.length ?? 0), 0);
  return written(
    values.reduce((sum, value) => sum + (units(value, scale) ?? 0n), 0n),
    scale,
  );
}

/**
 * Digits as a number format writes them, by the suite's own reading of the
 * format: `Intl.NumberFormat`, which writes a number given as a string
 * exactly, with the format's options where they are Intl's, else two
 * decimals (three significant digits below one), as Herceg's default does.
 */
export function writeDigits(digits: string, format: unknown, locale = "en-US"): string {
  if (format && typeof format === "object") {
    if ("si" in format || "duration" in format || "binary" in format) return digits;
    if ("number" in format && typeof format.number === "string") {
      const pattern = format.number;
      const type = pattern.match(/[defgs%]$/)?.[0];
      const precision = Number(pattern.match(/\.(\d+)/)?.[1] ?? (type ? 6 : 12));
      const places = type === "d" ? 0 : precision;
      const trim = pattern.includes("~") || !type;
      const significant = type === "g" || type === "s" || !type;
      const options: Intl.NumberFormatOptions = significant
        ? { maximumSignificantDigits: precision, minimumSignificantDigits: trim ? 1 : precision }
        : { minimumFractionDigits: trim ? 0 : places, maximumFractionDigits: places };
      let raw = digits.replace("-", "");
      let unit = "";
      if (significant) {
        // Count places in a rounded, ordinary decimal. In particular, a
        // carry can take 999.9 into the next unit or across the e boundary.
        const rounded = new Intl.NumberFormat("en-US", { ...options, useGrouping: false }).format(
          raw as unknown as number,
        );
        const [whole = "", fraction = ""] = rounded.split(".");
        const first = fraction.search(/[1-9]/);
        const power = whole !== "0" ? whole.length - 1 : first === -1 ? 0 : -1 - first;
        if (type === "s") {
          const group = Math.max(-8, Math.min(8, Math.floor(power / 3)));
          raw = `${rounded}e${-group * 3}`;
          unit = "yzafpnµm kMGTPEZY".charAt(group + 8).trim();
        } else if (power >= precision || power < -6) options.notation = "scientific";
      }
      if (type === "e") options.notation = "scientific";
      if (type === "%") options.style = "percent";
      options.useGrouping = pattern.includes(",");
      const writer = new Intl.NumberFormat(locale, options);
      const magnitude =
        writer
          .format(raw as unknown as number)
          .replace(/E(-?)(\d+)/, (_, sign, power) => `e${sign || "+"}${power}`) + unit;
      const text =
        ("prefix" in format ? String(format.prefix) : "") +
        magnitude +
        ("suffix" in format ? String(format.suffix) : "");
      if (digits.startsWith("-") && magnitude !== writer.format(0)) {
        const minus = new Intl.NumberFormat(locale).format(-1).replace(/1$/, "");
        return pattern.startsWith("(") ? `(${text})` : `${minus}${text}`;
      }
      return (/^[ +]/.test(pattern) ? pattern[0] : "") + text;
    }
  }
  const intl =
    format !== null &&
    typeof format === "object" &&
    !["number", "time", "duration", "prefix", "si", "binary"].some((key) => key in format)
      ? (format as Intl.NumberFormatOptions)
      : undefined;
  const magnitude = Math.abs(Number(digits));
  const options =
    intl ??
    (magnitude < 1 && magnitude !== 0
      ? { maximumSignificantDigits: 3 }
      : { maximumFractionDigits: 2 });
  return new Intl.NumberFormat(locale, options).format(digits as unknown as number);
}
