import type { LiteralExpr, TimeUnit, WeekStart } from "@novi/core";
import { parseTime, shiftBucket, startOf } from "@novi/core";

/**
 * What a comparison with a constant asks of a value, as a range: the rules
 * of "Time" in docs/architecture.md (R3, R4) in one place, for the compiler,
 * which writes the range, and for what reads a question's filters without
 * running them (`held.ts`), so both take the same filter to mean the same.
 */

/** Comparison operators. "Is not" is the negation of `=`. */
export type Comparison = "=" | "<" | "<=" | ">" | ">=";

/** The comparison that says the same with its sides exchanged. */
export const FLIPPED: Readonly<Record<Comparison, Comparison>> = {
  "=": "=",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

/** Where the calendar's days and weeks start. */
export interface Calendar {
  /** The report's time zone. */
  timeZone: string;
  weekStart: WeekStart;
}

/** A bound of a range of instants (or numbers). */
export interface Bound {
  at: number;
  inclusive: boolean;
}

/**
 * What a comparison with a constant asks of a value: nothing matches, the
 * value equals a point, or it lies in a range whose ends may be open.
 */
export type Condition =
  | { kind: "none" }
  | { kind: "point"; at: number }
  | { kind: "range"; from?: Bound | undefined; to?: Bound | undefined };

/** The condition `value op constant` puts on the value. */
export function conditionOf(operator: Comparison, at: number): Condition {
  switch (operator) {
    case "=":
      return { kind: "point", at };
    case "<":
      return { kind: "range", to: { at, inclusive: false } };
    case "<=":
      return { kind: "range", to: { at, inclusive: true } };
    case ">":
      return { kind: "range", from: { at, inclusive: false } };
    case ">=":
      return { kind: "range", from: { at, inclusive: true } };
  }
}

/** Buckets of numbers or times: where the one holding a value starts, and where the next does. */
export interface Buckets {
  start(at: number): number;
  next(start: number): number;
}

/** Buckets of times (R3). */
export const timeBuckets = (unit: TimeUnit, { timeZone, weekStart }: Calendar): Buckets => ({
  start: (at) => startOf(at, unit, timeZone, weekStart),
  next: (start) => shiftBucket(start, 1, unit, timeZone, weekStart),
});

/**
 * A condition on bucket values as one on the values put in buckets. A bucket
 * value is the start of its bucket, so `bucket >= a` holds from the first
 * bucket starting at or after `a`, and `bucket = c` only when `c` starts one.
 */
export function throughBuckets(condition: Condition, buckets: Buckets): Condition {
  const ceil = (at: number) => {
    const start = buckets.start(at);
    return start === at ? at : buckets.next(start);
  };
  const after = (at: number) => buckets.next(buckets.start(at));
  switch (condition.kind) {
    case "none":
      return condition;
    case "point": {
      const start = buckets.start(condition.at);
      if (start !== condition.at) return { kind: "none" };
      return {
        kind: "range",
        from: { at: start, inclusive: true },
        to: { at: buckets.next(start), inclusive: false },
      };
    }
    case "range": {
      const from = condition.from;
      const to = condition.to;
      const result: Condition = { kind: "range" };
      if (from)
        result.from = { at: from.inclusive ? ceil(from.at) : after(from.at), inclusive: true };
      if (to) result.to = { at: to.inclusive ? after(to.at) : ceil(to.at), inclusive: false };
      if (result.from && result.to && result.from.at >= result.to.at) return { kind: "none" };
      return result;
    }
  }
}

/**
 * The condition `time op constant` puts on a time, or undefined where the
 * constant names none. A day compared with an instant is compared with the
 * instant's day, and a date and time with a day by its own (R4); `of` is
 * which of them the time is, undefined where that is not known, and its
 * constant is then the instant it names. A condition on days is on their
 * first instants.
 */
export function timeCondition(
  operator: Comparison,
  constant: Pick<LiteralExpr, "value" | "as">,
  of: "date" | "datetime" | undefined,
  calendar: Calendar,
): Condition | undefined {
  const { value, as } = constant;
  if (typeof value !== "string" || (as !== "date" && as !== "datetime")) return undefined;
  const at = parseTime(value, calendar.timeZone);
  if (at === null) return undefined;
  const days = timeBuckets("day", calendar);
  if (of === "date" && as === "datetime") return conditionOf(operator, days.start(at));
  if (of !== "datetime" || as !== "date") return conditionOf(operator, at);
  // By the day: from its first moment to the next day's.
  const from = { at, inclusive: true };
  const next = days.next(at);
  switch (operator) {
    case "=":
      return { kind: "range", from, to: { at: next, inclusive: false } };
    case "<":
      return { kind: "range", to: { at, inclusive: false } };
    case "<=":
      return { kind: "range", to: { at: next, inclusive: false } };
    case ">":
      return { kind: "range", from: { at: next, inclusive: true } };
    case ">=":
      return { kind: "range", from };
  }
}
