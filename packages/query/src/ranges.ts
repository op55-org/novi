import type { Expr, TimeUnit } from "@novi/core";
import {
  bucketEdgeIsExact,
  clockStart,
  isDateOnly,
  parseTime,
  ZONED_EVERYWHERE,
} from "@novi/core";
import { sameExpr } from "./equal.ts";

/**
 * A time range a filter holds on a column: `time-range` with ends that are
 * fixed times, read as instants. A day stands for its first moment in the
 * report's time zone, as `time-range` reads it. An open end is null.
 */
interface HeldRange {
  subject: Expr;
  /** Included; null when the range is open before. */
  from: number | null;
  /** Not included; null when the range is open after. */
  to: number | null;
}

/** The instant a fixed end of a range stands for; undefined when it is not fixed (`now()`, a column). */
function endInstant(end: Expr | undefined, timeZone: string): number | null | undefined {
  if (end?.type !== "literal") return undefined;
  if (end.value === null) return null;
  if (typeof end.value !== "string") return undefined;
  if (isDateOnly(end.value)) {
    const [year, month, day] = end.value.split("-").map(Number);
    if (year === undefined || month === undefined || day === undefined) return undefined;
    const at = clockStart({ year, month, day }, timeZone);
    return Number.isFinite(at) ? at : undefined;
  }
  return parseTime(end.value, timeZone) ?? undefined;
}

/** The fixed range `filter` holds; undefined when it is not one. */
function heldRange(filter: Expr, timeZone: string): HeldRange | undefined {
  if (filter.type !== "call" || filter.fn !== "time-range" || filter.args.length !== 3) {
    return undefined;
  }
  const [subject, start, end] = filter.args;
  const from = endInstant(start, timeZone);
  const to = endInstant(end, timeZone);
  if (subject === undefined || from === undefined || to === undefined) return undefined;
  return { subject, from, to };
}

/** Whether every instant `inner` holds, `outer` holds too. */
function holds(outer: HeldRange, inner: HeldRange): boolean {
  const startsAfter = outer.from === null || (inner.from !== null && inner.from >= outer.from);
  const endsBefore = outer.to === null || (inner.to !== null && inner.to <= outer.to);
  return startsAfter && endsBefore;
}

/**
 * A stage's filters with `added` put among them, where a range added on a
 * column lies inside a range the stage already holds on the same column,
 * or the other way round, the narrower one alone: the rows both select are
 * the narrower one's. The narrower takes the wider one's place; when they
 * hold the same instants, the stage's own stays. Ranges neither of which
 * holds the other both stay, as does every other filter. Relative periods
 * ("the previous 12 months") are not fixed and are never dropped.
 *
 * `timeZone` is the report's: the zone a day in a range is read in.
 */
export function narrowedFilters(
  filters: readonly Expr[],
  added: readonly Expr[],
  timeZone: string,
): Expr[] {
  const result = [...filters];
  for (const filter of added) {
    const range = heldRange(filter, timeZone);
    const index = range
      ? result.findIndex((existing) => {
          const held = heldRange(existing, timeZone);
          return (
            held !== undefined &&
            sameExpr(held.subject, range.subject) &&
            (holds(held, range) || holds(range, held))
          );
        })
      : -1;
    const held = index === -1 ? undefined : heldRange(result[index] as Expr, timeZone);
    if (!range || !held) result.push(filter);
    else if (!holds(range, held)) result[index] = filter;
  }
  return result;
}

/**
 * Whether the instants from `from` up to `to` are exactly those of the
 * buckets of `unit` a click or a brush took, from the one starting at
 * `from` to the one ending at `to`: whether a range of times can say them.
 * It cannot where `timeZone`'s clock goes back across either end, since a
 * part of the buckets then lies outside the range, or of others inside it;
 * nor where the range reaches past the instants every engine reads in a
 * zone, since some have no bucket for those (`ZONED_EVERYWHERE`).
 */
export function rangeIsBuckets(
  from: number,
  to: number,
  unit: TimeUnit,
  timeZone: string,
): boolean {
  if (unit === "minute" || timeZone === "UTC") return true;
  const [first, last] = ZONED_EVERYWHERE;
  return (
    from >= first &&
    to <= last + 1 &&
    bucketEdgeIsExact(from, unit, timeZone) &&
    bucketEdgeIsExact(to, unit, timeZone)
  );
}
