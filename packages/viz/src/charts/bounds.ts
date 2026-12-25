import type { AxesSettings, SettingsReader } from "../settings.ts";

/**
 * The ends a person sets for a value axis, wherever a visualization takes
 * them: an end left open comes from what is drawn (on a logarithmic axis,
 * the values above zero); an end the axis' scale cannot have is not used,
 * and the drawing says so beside it; and rows a set end cuts off are
 * counted, in the same words everywhere ("cut-off").
 */

/**
 * Leaves out, with an issue, the ends set for the value axis that its
 * scale cannot have: an end at zero or below on a logarithmic axis, and
 * ends that do not rise from the start to the end. Read after the scale is
 * settled.
 */
export function usableBounds(reader: SettingsReader, axes: AxesSettings): void {
  if (axes.yScale === "log") {
    if (axes.yMin !== null && axes.yMin <= 0) {
      reader.issues.push({
        key: "yMin",
        message: "A logarithmic axis starts above zero; the axis starts where the values do.",
      });
      axes.yMin = null;
    }
    if (axes.yMax !== null && axes.yMax <= 0) {
      reader.issues.push({
        key: "yMax",
        message: "A logarithmic axis ends above zero; the axis ends where the values do.",
      });
      axes.yMax = null;
    }
  }
  if (axes.yMin !== null && axes.yMax !== null && axes.yMin >= axes.yMax) {
    reader.issues.push({
      key: "yMax",
      message: "The axis must end above where it starts; its ends are chosen from the values.",
    });
    axes.yMin = null;
    axes.yMax = null;
  }
}

/**
 * The value axis' ends where a person set one or both (`usableBounds`
 * first): the ends set, and an end left open at what is drawn there, `span`
 * (the lowest and highest point drawn), never inside zero where marks stand
 * on it (`zero`: bars and areas). On a logarithmic axis an open end is the
 * drawn values', which are above zero. Where an open end would not lie past
 * the set one (every value is beyond it), it is put a step past, and every
 * row is cut off.
 */
export function boundedDomain(
  set: { min: number | null; max: number | null },
  span: readonly [number, number] | undefined,
  scale: "linear" | "log",
  zero: boolean,
): [number, number] {
  const log = scale === "log";
  const [low, high] = span ?? (log ? [1, 10] : [0, 1]);
  const from = set.min ?? (zero && !log ? Math.min(0, low) : low);
  const to = set.max ?? (zero && !log ? Math.max(0, high) : high);
  if (from < to) return [from, to];
  if (set.min !== null && set.max === null)
    return [from, log ? from * 10 : from + (Math.abs(from) || 1)];
  if (set.max !== null && set.min === null) return [log ? to / 10 : to - (Math.abs(to) || 1), to];
  // Nothing set reaches here but one value drawn: a step around it.
  return log
    ? [from / 10, from * 10]
    : [from - (Math.abs(from) || 1), from + (Math.abs(from) || 1)];
}

/** Whether a stretch along the value axis, from `low` to `high`, passes the ends. */
export function passes(low: number, high: number, [from, to]: readonly [number, number]): boolean {
  const slack = (to - from) * 1e-9;
  return low < from - slack || high > to + slack;
}

/** Where each row is drawn along an axis: its lowest and highest point, NaN for none. */
export interface Extents {
  low: ArrayLike<number>;
  high: ArrayLike<number>;
}

/** The lowest and highest point drawn, or none. */
export function extentOf({ low, high }: Extents): readonly [number, number] | undefined {
  let lowest = Number.POSITIVE_INFINITY;
  let highest = Number.NEGATIVE_INFINITY;
  for (let row = 0; row < low.length; row++) {
    const from = low[row] ?? Number.NaN;
    const to = high[row] ?? Number.NaN;
    if (Number.isNaN(from) || Number.isNaN(to)) continue;
    lowest = Math.min(lowest, from);
    highest = Math.max(highest, to);
  }
  return Number.isFinite(lowest) ? [lowest, highest] : undefined;
}

/** The rows drawn past an axis' ends; rows a chart `filled` in are not the result's. */
export function rowsCut(
  { low, high }: Extents,
  ends: readonly [number, number],
  filled?: Uint8Array,
): number {
  let count = 0;
  for (let row = 0; row < low.length; row++) {
    if (!filled?.[row] && passes(low[row] ?? Number.NaN, high[row] ?? Number.NaN, ends)) count++;
  }
  return count;
}
