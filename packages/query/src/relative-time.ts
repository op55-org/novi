import type { CallExpr, Expr, StructuredQuery, TimeUnit, WeekStart } from "@novi/core";
import {
  addUnits,
  call,
  lit,
  mapExpr,
  parseTime,
  resolveDateRange,
  startOf,
  timeUnitSchema,
} from "@novi/core";
import { relativeOptionsSchema } from "./functions/time.ts";

/**
 * Relative dates turned into ranges of instants, before a query is compiled.
 *
 * "The last 12 months", a day picked on a dashboard, and a filter on a
 * truncated time ("Created at: Month is March 2026") all become
 * `time-range(column, from, to)`: a half-open range of instants on the raw
 * column, computed on the report time zone's calendar with "now" truncated to
 * the unit. Filters then compare the column itself (and can use an index),
 * and a cached result stays valid until the unit turns.
 */

/** Every relative date, `now()`, and comparison of a truncated time, as ranges of instants. */
export function resolveRelativeTimes(
  query: StructuredQuery,
  now: number,
  timeZone: string,
  weekStart: WeekStart,
): StructuredQuery {
  const rewrite = (expr: Expr) => resolveRelativeTimesIn(expr, now, timeZone, weekStart);
  return {
    ...query,
    stages: query.stages.map((stage) => {
      const next = { ...stage };
      if (stage.joins) next.joins = stage.joins.map((join) => ({ ...join, on: rewrite(join.on) }));
      if (stage.custom)
        next.custom = stage.custom.map((part) => ({ ...part, expr: rewrite(part.expr) }));
      if (stage.filters) next.filters = stage.filters.map(rewrite);
      if (stage.breakouts)
        next.breakouts = stage.breakouts.map((part) => ({ ...part, expr: rewrite(part.expr) }));
      if (stage.aggregations) {
        next.aggregations = stage.aggregations.map((part) => ({
          ...part,
          expr: rewrite(part.expr),
        }));
      }
      if (stage.orderBy) {
        next.orderBy = stage.orderBy.map((order) =>
          order.by.type === "output" ? order : { ...order, by: rewrite(order.by) },
        );
      }
      return next;
    }),
  };
}

/** An instant as ISO 8601; one past the calendar a Date holds as text `resolve` reports as no time. */
const iso = (epoch: number): string =>
  Number.isNaN(new Date(epoch).getTime()) ? "beyond the calendar" : new Date(epoch).toISOString();
const instant = (epoch: number | null): Expr =>
  epoch === null ? lit(null) : lit(iso(epoch), "datetime");

/** `resolveRelativeTimes` for one expression. */
export function resolveRelativeTimesIn(
  expr: Expr,
  now: number,
  timeZone: string,
  weekStart: WeekStart,
): Expr {
  /** The instant a date or time constant stands for in the report zone; null if `expr` is not one. */
  const timeOf = (node: Expr | undefined): number | null => {
    if (node?.type !== "literal" || node.as === undefined || typeof node.value !== "string")
      return null;
    return parseTime(node.value, timeZone);
  };
  /** The unit and argument of a `time-bucket` call, if `node` is one. */
  const bucketOf = (node: Expr | undefined): { unit: TimeUnit; time: Expr } | undefined => {
    if (node?.type !== "call" || node.fn !== "time-bucket") return undefined;
    const unit = timeUnitSchema.safeParse(node.options?.unit);
    const time = node.args[0];
    return unit.success && time && node.args.length === 1 ? { unit: unit.data, time } : undefined;
  };
  const bucketStart = (epoch: number, unit: TimeUnit) => startOf(epoch, unit, timeZone, weekStart);
  const nextBucket = (start: number, unit: TimeUnit) =>
    bucketStart(addUnits(start, 1, unit, timeZone), unit);
  const range = (time: Expr, from: number | null, to: number | null) =>
    call("time-range", [time, instant(from), instant(to)]);
  const helpers: BucketHelpers = { bucketOf, timeOf, bucketStart, nextBucket, range };

  return mapExpr(expr, (node) => {
    if (node.type !== "call") return node;
    switch (node.fn) {
      case "now":
        return node.args.length === 0 ? instant(now) : node;
      case "time-relative": {
        const options = relativeOptionsSchema.safeParse(node.options);
        const time = node.args[0];
        if (!options.success || !time || node.args.length !== 1) return node;
        const span = resolveDateRange(
          { type: "relative", ...options.data },
          now,
          timeZone,
          weekStart,
        );
        return range(time, span.from, span.to);
      }
      case "time-range": {
        const [time, from, to] = node.args;
        if (!time || node.args.length !== 3) return node;
        const start = endOf(from, timeOf);
        const end = endOf(to, timeOf);
        if (start === undefined || end === undefined) return node;
        return range(time, start, end);
      }
      case "=":
      case "!=":
      case "<":
      case "<=":
      case ">":
      case ">=":
        return compareBucket(node, helpers);
      case "in":
      case "not-in": {
        const bucket = bucketOf(node.args[0]);
        const values = node.args.slice(1).map(timeOf);
        if (!bucket || values.length === 0 || values.some((value) => value === null)) return node;
        const ranges = (values as number[]).map((value) => {
          const start = bucketStart(value, bucket.unit);
          return range(bucket.time, start, nextBucket(start, bucket.unit));
        });
        const any = ranges.length === 1 ? (ranges[0] as CallExpr) : call("or", ranges);
        return node.fn === "in" ? any : call("not", [any]);
      }
      case "between": {
        const bucket = bucketOf(node.args[0]);
        const low = timeOf(node.args[1]);
        const high = timeOf(node.args[2]);
        if (!bucket || low === null || high === null) return node;
        const lowStart = bucketStart(low, bucket.unit);
        const start = lowStart === low ? lowStart : nextBucket(lowStart, bucket.unit);
        const end = nextBucket(bucketStart(high, bucket.unit), bucket.unit);
        return range(bucket.time, start, end);
      }
      default:
        return node;
    }
  });
}

/** An end of a time range as an instant: null when open, undefined when it is not a constant time. */
function endOf(
  node: Expr | undefined,
  timeOf: (node: Expr | undefined) => number | null,
): number | null | undefined {
  if (node?.type === "literal" && node.value === null) return null;
  const epoch = timeOf(node);
  return epoch === null ? undefined : epoch;
}

interface BucketHelpers {
  bucketOf: (node: Expr | undefined) => { unit: TimeUnit; time: Expr } | undefined;
  timeOf: (node: Expr | undefined) => number | null;
  bucketStart: (epoch: number, unit: TimeUnit) => number;
  nextBucket: (start: number, unit: TimeUnit) => number;
  range: (time: Expr, from: number | null, to: number | null) => Expr;
}

const FLIPPED: Record<string, string> = {
  "=": "=",
  "!=": "!=",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

/**
 * A comparison of a truncated time with a constant time, as a range on the
 * time itself. Equality matches the whole bucket the constant falls in;
 * order comparisons keep their exact meaning (`bucket < March 15` includes
 * March).
 */
function compareBucket(node: CallExpr, helpers: BucketHelpers): Expr {
  const { bucketOf, timeOf, bucketStart, nextBucket, range } = helpers;
  if (node.args.length !== 2) return node;
  let [left, right] = node.args;
  let operator = node.fn;
  if (!bucketOf(left) && bucketOf(right)) {
    [left, right] = [right, left];
    operator = FLIPPED[operator] ?? operator;
  }
  const bucket = bucketOf(left);
  const value = timeOf(right);
  if (!bucket || value === null) return node;
  const start = bucketStart(value, bucket.unit);
  const next = nextBucket(start, bucket.unit);
  const ceil = start === value ? start : next;
  switch (operator) {
    case "=":
      return range(bucket.time, start, next);
    case "!=":
      return call("not", [range(bucket.time, start, next)]);
    case "<":
      return range(bucket.time, null, ceil);
    case "<=":
      return range(bucket.time, null, next);
    case ">":
      return range(bucket.time, next, null);
    case ">=":
      return range(bucket.time, ceil, null);
    default:
      return node;
  }
}
