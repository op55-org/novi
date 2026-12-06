/**
 * Bins of numbers (`bin`), defined by their edges, so that the bin a
 * grouping puts a number in, the rows a filter on that bin selects, and the
 * range a click on it stands for are the same everywhere.
 *
 * Edge `k` is `(k × a + b) / p` computed in doubles, where `p` is a power of
 * ten and `a` and `b` are the width and the origin times `p`: whole numbers,
 * from their shortest decimals. While `k × a + b` is below 2^53 each step is
 * exact but the division, so an edge is the double nearest to
 * `origin + k × width` (0.1 × 6 is 0.6, not 0.6000000000000001). A width or
 * an origin with more than 15 decimal places, or too large for that, has
 * `p = 1`: edge `k` is `k × width + origin`.
 *
 * A number is in the bin whose lower edge is the largest edge not above it,
 * and the bin is named by that edge. SQL computes the same edges with the
 * same operations, and compares the number with them as it is stored.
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
  return binEdge(binIndex(value, binning), binEdges(binning));
}

/** The upper edge of the bin `value` is in (not in it): the next bin's lower edge. */
export function binEnd(value: number, binning: Binning): number {
  return binEdge(binIndex(value, binning) + 1, binEdges(binning));
}
