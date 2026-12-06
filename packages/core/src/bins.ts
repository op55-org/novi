/**
 * Bins of numbers (`bin`), defined by their edges, so that the bin a
 * grouping puts a number in, the rows a filter on that bin selects, and the
 * range a click on it stands for are the same everywhere.
 *
 * Whole numbers, and decimals where the dialect bins them exactly, are put
 * in bins in exact arithmetic: a number less how far past the start of its
 * bin it lies. `exactBin` gives a bin's edges as decimal text.
 *
 * Doubles are put in bins in doubles. Edge `k` is `(k × a + b) / p`, where
 * `p` is a power of ten and `a` and `b` are the width and the origin times
 * `p`: whole numbers, from their shortest decimals. While `k × a + b` is
 * below 2^53 each step is exact but the division, so an edge is the double
 * nearest to `origin + k × width` (0.1 × 6 is 0.6, not 0.6000000000000001).
 * A width or an origin with more than 15 decimal places, or too large for
 * that, has `p = 1`: edge `k` is `k × width + origin`. A number is in the
 * bin whose lower edge is the largest edge not above it, named by that edge.
 *
 * That holds within `EXACT_BINS` bins of the origin. A double so large that
 * the doubles near it are more than four widths apart (`HUGE_BINS`) is its own
 * bin's start: the nearest double to the edge below it is itself. Between
 * the two, edges computed in doubles round together, and a bin is what the
 * computation gives (`binStart`), the same everywhere, but not a range.
 */
/** A bin's width and where bins start; as `ResultColumn.binning` and a `bin` call's options. */
export interface Binning {
  width: number;
  origin: number;
}

/** How edges are computed: edge `k` is `(k × a + b) / p`. */
export interface BinEdges {
  a: number;
  b: number;
  p: number;
}

/** The decimal places of a number's shortest decimal (`0.25` has 2, `1e-7` has 7). */
function places(value: number): number {
  const [mantissa = "", exponent = "0"] = String(Math.abs(value)).split("e");
  const fraction = mantissa.split(".")[1] ?? "";
  return Math.max(0, fraction.length - Number(exponent));
}

/** The edges of bins of `binning`. */
export function binEdges(binning: Binning): BinEdges {
  const { width, origin } = binning;
  const digits = Math.max(places(width), places(origin));
  if (digits <= 15) {
    const p = 10 ** digits;
    const a = Math.round(width * p);
    const b = Math.round(origin * p);
    if (Math.abs(a) <= Number.MAX_SAFE_INTEGER && Math.abs(b) <= Number.MAX_SAFE_INTEGER) {
      if (a / p === width && b / p === origin) return { a, b, p };
    }
  }
  return { a: width, b: origin, p: 1 };
}

/** Edge `index` of bins with `edges`: the lower edge of bin `index`. */
export function binEdge(index: number, edges: BinEdges): number {
  return (index * edges.a + edges.b) / edges.p;
}

/** Bins from the origin within which a double's bin is found exactly by its edges. */
export const EXACT_BINS = 2 ** 50;

/**
 * How many widths from zero a double is its own bin's start: the doubles
 * there are more than four widths apart, and its bin's start lies less than
 * a width below it, so the double nearest that start is the number itself.
 */
export const HUGE_BINS = 2 ** 55;

/** Whether `value` is its own bin's start (`HUGE_BINS`). */
function huge(value: number, binning: Binning): boolean {
  return Math.abs(value) >= HUGE_BINS * Math.abs(binning.width);
}

/**
 * The bin `value` is in: the largest `k` whose edge is not above it. The
 * quotient `(value - origin) / width` finds it within one, and the two
 * edges around the quotient's floor decide.
 */
export function binIndex(value: number, binning: Binning): number {
  const edges = binEdges(binning);
  const guess = Math.floor((value - binning.origin) / binning.width);
  return (
    guess -
    1 +
    (binEdge(guess, edges) <= value ? 1 : 0) +
    (binEdge(guess + 1, edges) <= value ? 1 : 0)
  );
}

/** The lower edge of the bin `value` is in: the bin's name. */
export function binStart(value: number, binning: Binning): number {
  if (huge(value, binning)) return value;
  return binEdge(binIndex(value, binning), binEdges(binning));
}

/** The upper edge of the bin `value` is in (not in it): the next bin's lower edge. */
export function binEnd(value: number, binning: Binning): number {
  if (huge(value, binning)) return nextDouble(value);
  return binEdge(binIndex(value, binning) + 1, binEdges(binning));
}

/**
 * Whether the doubles from `start` up to `binEnd(start)` are exactly the
 * doubles in the bin named `start`, so a filter on that bin can be that
 * range: `start` names a bin, its index is within `EXACT_BINS` of the
 * origin and its edges are exact there, or it is its own bin (`HUGE_BINS`).
 * Elsewhere a filter compares the computed bin.
 */
export function binIsRange(start: number, binning: Binning): boolean {
  if (!Number.isFinite(start) || binStart(start, binning) !== start) return false;
  // The largest double's bin has no end a number can write.
  if (huge(start, binning)) return Number.isFinite(nextDouble(start));
  const edges = binEdges(binning);
  const index = binIndex(start, binning);
  const exact = (k: number) =>
    Math.abs(k) <= EXACT_BINS &&
    Math.abs(k * edges.a) + Math.abs(edges.b) <= Number.MAX_SAFE_INTEGER;
  return exact(index) && exact(index + 1) && binEnd(start, binning) > start;
}

/** The next double above `value`. */
function nextDouble(value: number): number {
  if (value === 0) return Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigInt64(0, view.getBigInt64(0) + (value > 0 ? 1n : -1n));
  return view.getFloat64(0);
}

/** An exact decimal: `units` × 10^-`scale`. */
interface Decimal {
  units: bigint;
  scale: number;
}

/** A number's exact decimal from its text (`12.50`, `-3`, `1e-7`); null when the text is not one. */
function decimalOf(value: string | number): Decimal | null {
  const text = typeof value === "number" ? String(value) : value.trim();
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (match === null || (match[2] === "" && (match[3] ?? "") === "")) return null;
  const [, sign = "", whole = "", fraction = "", power = "0"] = match;
  let units = BigInt(`${whole}${fraction}` || "0");
  let scale = fraction.length - Number(power);
  if (scale < 0) {
    units *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { units: sign === "-" ? -units : units, scale };
}

const atScale = (value: Decimal, scale: number): bigint =>
  value.units * 10n ** BigInt(scale - value.scale);

/** A decimal's text, with as many places as its scale (`-12.50`). */
function decimalText(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const point = digits.length - scale;
  const text = scale === 0 ? digits : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return negative ? `-${text}` : text;
}

/**
 * The edges of the bin an exact number is in, as decimal text: the number
 * less how far past the start of its bin it lies (`(value - origin) mod
 * width`, made positive), and that start plus the width, each with as many
 * places as the number, the width, and the origin have. What a whole or
 * decimal column's bins are where the dialect bins them exactly; null for
 * text that is not a number.
 */
export function exactBin(
  value: string | number,
  binning: Binning,
): { start: string; end: string } | null {
  const number = decimalOf(value);
  const width = decimalOf(binning.width);
  const origin = decimalOf(binning.origin);
  if (number === null || width === null || origin === null || width.units <= 0n) return null;
  const scale = Math.max(number.scale, width.scale, origin.scale);
  const x = atScale(number, scale);
  const w = atScale(width, scale);
  const o = atScale(origin, scale);
  const past = (((x - o) % w) + w) % w;
  const start = x - past;
  return { start: decimalText(start, scale), end: decimalText(start + w, scale) };
}

const INT64_LOW = -(2n ** 63n);
const INT64_HIGH = 2n ** 63n - 1n;

/** Whether decimal text is a number a column of `baseType` holds exactly: a 64-bit whole number, or 38 digits. */
function holds(text: string, baseType: string): boolean {
  const number = decimalOf(text);
  if (number === null) return false;
  if (baseType === "integer") {
    const ten = 10n ** BigInt(number.scale);
    if (number.units % ten !== 0n) return false;
    const whole = number.units / ten;
    return whole >= INT64_LOW && whole <= INT64_HIGH;
  }
  return (number.units < 0n ? -number.units : number.units).toString().length <= 38;
}

/** Decimal text as a number where a double holds it exactly, else as the text. */
function exactly(text: string): string | number {
  const number = Number(text);
  const same = decimalOf(String(number));
  const given = decimalOf(text);
  if (same === null || given === null) return text;
  const scale = Math.max(same.scale, given.scale);
  return atScale(same, scale) === atScale(given, scale) ? number : text;
}

/**
 * The numbers the bin named `start` holds, as a range from its start up to
 * the next bin's, where that range is exactly the bin's numbers in a
 * column of `baseType`; null where no range is, and a filter or a click on
 * the bin stands for the bin itself. Doubles as `binIsRange` says. Whole
 * numbers and decimals in bins of a whole width from a whole origin have
 * exact edges (`exactBin`), as numbers where a double holds them and as
 * decimal text otherwise, when the column's type holds both; in other
 * bins they are binned in doubles, whose edges their type does not hold.
 */
export function binRange(
  start: string | number,
  binning: Binning,
  baseType: string,
): { from: string | number; to: string | number } | null {
  if (baseType === "float") {
    const at = typeof start === "number" ? start : Number(start);
    return binIsRange(at, binning) ? { from: at, to: binEnd(at, binning) } : null;
  }
  if (baseType !== "integer" && baseType !== "decimal") return null;
  if (!Number.isSafeInteger(binning.width) || !Number.isSafeInteger(binning.origin)) return null;
  const bin = exactBin(start, binning);
  const given = decimalOf(start);
  const named = bin === null ? null : decimalOf(bin.start);
  if (bin === null || given === null || named === null) return null;
  const scale = Math.max(given.scale, named.scale);
  if (atScale(given, scale) !== atScale(named, scale)) return null;
  if (!holds(bin.start, baseType) || !holds(bin.end, baseType)) return null;
  return { from: exactly(bin.start), to: exactly(bin.end) };
}
