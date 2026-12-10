import type { Expr, StructuredQuery, TimeUnit, WeekStart } from "@novi/core";
import { bucketEdgeIsExact, call, lit, mapExpr, parseTime, resolveDateRange } from "@novi/core";
import { relativeOptionsSchema } from "./functions/time.ts";

/**
 * Relative dates turned into ranges of instants, before a query is compiled.
 *
 * "The previous 12 months" becomes `time-range(column, from, to)`: a
 * half-open range of instants computed on the report time zone's calendar
 * from "now" truncated to the unit, so a cached result stays valid until the
 * unit turns. `now()` becomes that instant, and the ends of a `time-range`
 * become instants. Filters then compare the column itself and can use an
 * index. Where a change of the clock sends readings back across an end of
 * the period (Chatham's going back from 03:45 to 02:45 crosses the 03:00
 * hour), the instants from that end on are not its buckets' alone, so that
 * end compares the bucket itself, which the compiler writes as exactly its
 * rows (R3). Comparisons of a truncated time or of a date and time with a day
 * need no rewriting: the compiler writes them as ranges of the time (see
 * "Time" in docs/architecture.md).
 *
 * Rewriting never makes an invalid expression valid: a constant that names
 * no instant (February 30th) is left as it is, for `resolve` to report.
 */

/** Every relative date and `now()` as instants, and the ends of time ranges as instants. */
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
    if (node.as !== "date" && node.as !== "datetime") return null;
    return parseTime(node.value, timeZone);
  };
  const range = (time: Expr, from: number | null, to: number | null) =>
    call("time-range", [time, instant(from), instant(to)]);
  /**
   * The rows of the buckets of `unit` from the one starting at `from` up to
   * the one starting at `to`: a range of instants at each end no change of
   * the clock crosses back, and the bucket compared with the end otherwise.
   */
  const period = (time: Expr, unit: TimeUnit, from: number | null, to: number | null) => {
    const exact = (at: number | null) => at === null || bucketEdgeIsExact(at, unit, timeZone);
    const [fromExact, toExact] = [exact(from), exact(to)];
    if (fromExact && toExact) return range(time, from, to);
    const bucket = call("time-bucket", [time], { unit });
    const parts: Expr[] = [];
    if ((fromExact && from !== null) || (toExact && to !== null)) {
      parts.push(range(time, fromExact ? from : null, toExact ? to : null));
    }
    if (!fromExact) parts.push(call(">=", [bucket, instant(from)]));
    if (!toExact) parts.push(call("<", [bucket, instant(to)]));
    return parts.length === 1 ? (parts[0] as Expr) : call("and", parts);
  };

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
        return period(time, options.data.unit, span.from, span.to);
      }
      case "time-range": {
        const [time, from, to] = node.args;
        if (!time || node.args.length !== 3) return node;
        const start = endOf(from, timeOf);
        const end = endOf(to, timeOf);
        if (start === undefined || end === undefined) return node;
        return range(time, start, end);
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
