import type {
  CallExpr,
  Expr,
  LiteralExpr,
  MetadataProvider,
  Stage,
  StructuredQuery,
  TimeUnit,
  WeekStart,
} from "@novi/core";
import {
  AUTOMATIC_UNIT,
  isDateOnly,
  parseTime,
  shiftBucket,
  TIME_UNITS,
  timeUnitSchema,
  walkExpr,
} from "@novi/core";
import { sameExpr } from "./equal.ts";
import { relativeOptionsSchema } from "./functions/time.ts";

/**
 * What a question's filters hold a column to: the period a time lies in,
 * the range a number lies in. Read from the question as it is written, with
 * a dashboard's filters among its own (`applyParameters`), so what is
 * chosen from it (a unit of time, a width of bins) is the same wherever it
 * is asked and needs no clock.
 *
 * | Read | From |
 * | --- | --- |
 * | The step's own filters on the column, all of them together | Comparisons with constants, "is between", "is one of", "is within", "is in the previous…", and those joined by "and" or "or" |
 * | A filter on the column put in buckets ("Created at: Month is March 2026") | The times of those buckets |
 * | The steps before, and a saved question the step reads | Where the column is one of theirs unchanged, or a bucket of one |
 * | The steps after, for a grouping | Filters on what it returns, until a step picks rows by a limit, joins rows of its own, or groups. One that picks a single bucket by its start holds nothing |
 *
 * Anything else (a comparison of two columns, "is not", a computed end) holds
 * nothing here: a column is never said to lie in less than it may.
 */

/** Where the calendar's days and weeks start. */
export interface Calendar {
  /** The report's time zone. */
  timeZone: string;
  weekStart: WeekStart;
}

/** How long a period relative to now is, in whole units of the calendar. */
export interface PeriodLength {
  amount: number;
  unit: TimeUnit;
}

/** What a column is held to. An end is null where nothing holds it. */
export interface Held {
  /** The least value it may have: an instant, or a number. */
  from: number | null;
  /** Where it ends: for a time, the instant it stays before; for a number, the greatest it may be. */
  to: number | null;
  /**
   * The relative periods it lies in too, by their lengths: when they are
   * depends on when the question runs, and how long they are does not.
   */
  lengths: readonly PeriodLength[];
  /**
   * Whether the column comes from a saved question whose filters were not
   * at hand (`QuestionInfo.query`), which may hold it closer.
   */
  unread?: true | undefined;
}

/** A column nothing holds. */
export const NOT_HELD: Held = { from: null, to: null, lengths: [] };

const largest = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.max(a, b);
const smallest = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

/** Held to both. */
const both = (a: Held, b: Held): Held => ({
  from: largest(a.from, b.from),
  to: smallest(a.to, b.to),
  lengths: [...a.lengths, ...b.lengths],
  ...(a.unread || b.unread ? { unread: true } : {}),
});

/** Held to one or the other: from where the first begins to where the last ends. */
const either = (a: Held, b: Held): Held => ({
  from: a.from === null || b.from === null ? null : Math.min(a.from, b.from),
  to: a.to === null || b.to === null ? null : Math.max(a.to, b.to),
  // Two relative periods may lie anywhere from each other.
  lengths: [],
});

/** The stretch of a column's values one constant stands for: a whole day for a day, itself for a number. */
type Reach = (value: LiteralExpr) => { from: number; to: number } | undefined;

const timeReach =
  ({ timeZone, weekStart }: Calendar): Reach =>
  ({ value, as }) => {
    if (typeof value !== "string" || (as !== "date" && as !== "datetime")) return undefined;
    const from = parseTime(value, timeZone);
    if (from === null) return undefined;
    const to = isDateOnly(value.trim())
      ? shiftBucket(from, 1, "day", timeZone, weekStart)
      : from + 1;
    return Number.isFinite(from) && Number.isFinite(to) ? { from, to } : undefined;
  };

const numberReach: Reach = ({ value, as }) => {
  const number =
    typeof value === "number"
      ? value
      : as === "number" && typeof value === "string"
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(number) ? { from: number, to: number } : undefined;
};

/** A comparison written with its constant first, turned round. */
const TURNED: Readonly<Record<string, string>> = {
  "=": "=",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

/**
 * What one filter holds a column to. `on` says how a condition on an
 * expression bears on the column: undefined where it is not on it.
 */
function heldByFilter(
  filter: Expr,
  on: (subject: Expr) => ((held: Held) => Held) | undefined,
  reach: Reach,
): Held {
  if (filter.type !== "call") return NOT_HELD;
  const { fn, args } = filter;
  if (fn === "and" || fn === "or") {
    const [first, ...rest] = args.map((arg) => heldByFilter(arg, on, reach));
    return first === undefined ? NOT_HELD : rest.reduce(fn === "and" ? both : either, first);
  }
  const [subject, ...values] = args;
  const [other] = values;
  const turned = TURNED[fn];
  if (turned !== undefined && subject?.type === "literal" && other && other.type !== "literal") {
    return heldByFilter({ ...filter, fn: turned, args: [other, subject] }, on, reach);
  }
  const bears = subject && on(subject);
  return bears ? bears(heldBySubject(filter, values, reach)) : NOT_HELD;
}

/** What a comparison holds its own subject to. */
function heldBySubject(filter: CallExpr, values: readonly Expr[], reach: Reach): Held {
  const reaches = values.map((value) => (value.type === "literal" ? reach(value) : undefined));
  const [first, second] = reaches;
  const held = (from: number | undefined, to: number | undefined): Held => ({
    ...NOT_HELD,
    from: from ?? null,
    to: to ?? null,
  });
  switch (filter.fn) {
    case "=":
      return held(first?.from, first?.to);
    case ">":
      return held(first?.to, undefined);
    case ">=":
      return held(first?.from, undefined);
    case "<":
      return held(undefined, first?.from);
    case "<=":
      return held(undefined, first?.to);
    case "between":
      return held(first?.from, second?.to);
    // Half open, its ends the first moments of the days they name.
    case "time-range":
      return held(first?.from, second?.from);
    case "in": {
      const known = reaches.flatMap((each) => (each === undefined ? [] : [each]));
      if (known.length === 0 || known.length < reaches.length) return NOT_HELD;
      return held(
        Math.min(...known.map((each) => each.from)),
        Math.max(...known.map((each) => each.to)),
      );
    }
    case "time-relative": {
      const options = relativeOptionsSchema.safeParse(filter.options);
      if (!options.success) return NOT_HELD;
      const { direction, amount, unit, includeCurrent } = options.data;
      const units = direction === "current" ? 1 : amount + (includeCurrent ? 1 : 0);
      return { ...NOT_HELD, lengths: [{ amount: units, unit }] };
    }
    default:
      return NOT_HELD;
  }
}

/** A column as an expression reads it: unchanged, or put in buckets of a unit. */
interface Read {
  column: Expr;
  bucket: TimeUnit | null;
}

const size = (unit: TimeUnit): number => TIME_UNITS.indexOf(unit);
const longer = (a: TimeUnit | null, b: TimeUnit | null) =>
  a === null || (b !== null && size(b) > size(a)) ? b : a;

/**
 * The column `expr` reads in `stage`: through custom columns that are a
 * column unchanged or in buckets, which stand for it. An expression that
 * computes something is a column of its own.
 */
function read(stage: Stage, expr: Expr, within: readonly string[] = []): Read {
  if (expr.type === "custom" && !within.includes(expr.name)) {
    const definition = stage.custom?.find((named) => named.name === expr.name)?.expr;
    const inner = definition && read(stage, definition, [...within, expr.name]);
    if (inner?.column.type === "column" || inner?.column.type === "custom") return inner;
  }
  const [arg] = expr.type === "call" && expr.fn === "time-bucket" ? expr.args : [];
  if (expr.type === "call" && arg !== undefined) {
    const inner = read(stage, arg, within);
    const unit = timeUnitSchema.safeParse(expr.options?.unit);
    return { column: inner.column, bucket: longer(inner.bucket, unit.success ? unit.data : null) };
  }
  return { column: expr, bucket: null };
}

/**
 * The expression a step's output of this name is; undefined for a summary
 * of its rows, and for a name it does not return. A step that groups
 * returns its groupings by their names; one that does not, its own columns
 * by theirs, a joined column as `alias__name`, and one reached through keys
 * as its path and name (`Stage`, "Output").
 */
function outputExpr(stage: Stage, name: string): Expr | undefined {
  if ((stage.breakouts?.length ?? 0) > 0 || (stage.aggregations?.length ?? 0) > 0) {
    return stage.breakouts?.find((named) => named.name === name)?.expr;
  }
  if (stage.custom?.some((named) => named.name === name)) return { type: "custom", name };
  if (stage.fields !== undefined) {
    return stage.fields.find((field) => {
      if (field.type === "custom") return false;
      const path = field.join === undefined ? (field.via ?? []) : [field.join];
      return [...path, field.name].join("__") === name;
    });
  }
  const join = stage.joins?.find(({ alias }) => name.startsWith(`${alias}__`));
  return join
    ? { type: "column", name: name.slice(join.alias.length + 2), join: join.alias }
    : { type: "column", name };
}

/** Whether a grouping of a query leaves its unit to Novi. */
export const isAutomatic = (expr: Expr): boolean =>
  expr.type === "call" && expr.fn === "time-bucket" && expr.options?.unit === AUTOMATIC_UNIT;

/** A column's place in a question: the step that reads it, and how. */
export interface ColumnPlace {
  query: StructuredQuery;
  stage: number;
  expr: Expr;
}

/**
 * Where a step's column comes from: the step before, or the saved question
 * it is read from; `unread` where what that question holds it to, or the
 * unit it cut it in, is not at hand.
 */
function sourceOf(
  { query, stage, expr }: ColumnPlace,
  metadata: MetadataProvider,
  questions: readonly string[],
): { place: ColumnPlace; questions: readonly string[] } | "unread" | undefined {
  if (expr.type !== "column" || expr.via !== undefined) return undefined;
  const at = (of: StructuredQuery, index: number) => {
    const from = of.stages[index];
    const output = from && outputExpr(from, expr.name);
    return output && { query: of, stage: index, expr: output };
  };
  if (expr.join === undefined && stage > 0) {
    const place = at(query, stage - 1);
    return place && { place, questions };
  }
  const source =
    expr.join === undefined
      ? query.source
      : query.stages[stage]?.joins?.find((join) => join.alias === expr.join)?.source;
  if (source?.type !== "question" || questions.includes(source.questionId)) return undefined;
  const info = metadata.question(source.questionId);
  const question = info?.query;
  if (question === undefined) return "unread";
  if (question.type !== "structured") return undefined;
  const place = at(question, question.stages.length - 1);
  if (info?.remembered && place && isAutomatic(place.expr)) return "unread";
  return place && { place, questions: [...questions, source.questionId] };
}

/** What the filters of a column's step, and of what the step reads, hold it to. */
function heldAt(
  place: ColumnPlace,
  metadata: MetadataProvider,
  reach: Reach,
  widen: (unit: TimeUnit) => (held: Held) => Held,
  questions: readonly string[] = [],
): Held {
  const stage = place.query.stages[place.stage];
  if (stage === undefined) return NOT_HELD;
  const { column } = read(stage, place.expr);
  const own = (stage.filters ?? [])
    .map((filter) => heldByFilter(filter, bearsOn(stage, column, widen), reach))
    .reduce(both, NOT_HELD);
  const source = sourceOf({ ...place, expr: column }, metadata, questions);
  if (source === "unread") return { ...own, unread: true };
  return source ? both(own, heldAt(source.place, metadata, reach, widen, source.questions)) : own;
}

/** How a condition on an expression of `stage` bears on `column`, or on buckets of it. */
const bearsOn =
  (stage: Stage, column: Expr, widen: (unit: TimeUnit) => (held: Held) => Held) =>
  (subject: Expr): ((held: Held) => Held) | undefined => {
    const reads = read(stage, subject);
    if (!sameExpr(reads.column, column)) return undefined;
    return reads.bucket === null ? (held) => held : widen(reads.bucket);
  };

/** Whether whole units of `length` are whole buckets of `bucket`: a year is so many months, a month no number of weeks. */
const dividesInto = (length: TimeUnit, bucket: TimeUnit): boolean =>
  length === bucket || (bucket !== "week" && size(length) > size(bucket));

/**
 * The times a condition on buckets of `unit` holds: up to the end of the
 * last bucket it takes in. A relative period says how long they go on only
 * where its units are whole buckets.
 */
const throughBuckets =
  ({ timeZone, weekStart }: Calendar) =>
  (unit: TimeUnit) =>
  ({ from, to, lengths }: Held): Held => {
    const end = to === null ? null : shiftBucket(to - 1, 1, unit, timeZone, weekStart);
    return {
      from,
      // The calendar's last bucket has no end on it.
      to: end !== null && Number.isFinite(end) ? end : null,
      lengths: lengths.filter((length) => dividesInto(length.unit, unit)),
    };
  };

/**
 * The period a time is held to: `place` is the grouping's step and what it
 * groups, and `output` the name of what the grouping returns, which later
 * steps may filter.
 */
export function heldPeriod(
  place: ColumnPlace,
  output: string | undefined,
  metadata: MetadataProvider,
  calendar: Calendar,
): Held {
  const reach = timeReach(calendar);
  const widen = throughBuckets(calendar);
  const held = heldAt(place, metadata, reach, widen);
  return output === undefined
    ? held
    : both(held, heldAfter(place.query, place.stage, output, reach, widen));
}

/** Whether a column is held to one instant. */
const isInstant = ({ from, to }: Held): boolean => from !== null && to !== null && to - from <= 1;

/**
 * What the steps after `stage` hold the column it returns as `name` to. A
 * condition that it is one instant picks a bucket by its start: it says
 * nothing of how long the bucket is, and holds the times to no period.
 */
function heldAfter(
  query: StructuredQuery,
  stage: number,
  name: string,
  reach: Reach,
  widen: (unit: TimeUnit) => (held: Held) => Held,
): Held {
  const column: Expr = { type: "column", name };
  let held = NOT_HELD;
  for (let index = stage + 1; index < query.stages.length; index++) {
    // Rows a limit picked are picked before a later step filters them.
    if (query.stages[index - 1]?.limit !== undefined) break;
    const next = query.stages[index] as Stage;
    if (next.joins?.some((join) => join.strategy === "right" || join.strategy === "full")) break;
    held = (next.filters ?? [])
      .map((filter) => heldByFilter(filter, bearsOn(next, column, widen), reach))
      .filter((each) => !isInstant(each))
      .reduce(both, held);
    // Past this step the column goes on under its name only where the step passes it through.
    if (!sameExpr(outputExpr(next, name), column)) break;
  }
  return held;
}

/**
 * Whether what a step's grouping returns as `name` is only shown: the
 * steps after pass it on as it is, and none tests it, computes from it, or
 * leaves it out. What Novi chooses for a grouping may follow what is shown
 * only then: a condition someone saved on a bin ("the bin at 50") means the
 * same rows whatever the question is filtered to.
 */
export function isShown(query: StructuredQuery, stage: number, name: string): boolean {
  let column: Expr = { type: "column", name };
  const reads = (expr: Expr): boolean => {
    let found = false;
    walkExpr(expr, (each) => {
      if (sameExpr(each, column)) found = true;
    });
    return found;
  };
  for (const next of query.stages.slice(stage + 1)) {
    const { joins = [], custom = [], filters = [], breakouts = [], aggregations = [] } = next;
    const passed = breakouts.find(({ expr }) => sameExpr(expr, column));
    const computed = [...custom, ...aggregations, ...breakouts.filter((each) => each !== passed)];
    if ([...joins.map(({ on }) => on), ...filters, ...computed.map(({ expr }) => expr)].some(reads))
      return false;
    if (breakouts.length > 0 || aggregations.length > 0) {
      if (passed === undefined) return false;
      column = { type: "column", name: passed.name };
    } else if (next.fields !== undefined && !next.fields.some(reads)) return false;
  }
  return true;
}

/** The range a number is held to, both ends included. */
export function heldRange(place: ColumnPlace, metadata: MetadataProvider): Held {
  return heldAt(place, metadata, numberReach, () => (held) => held);
}
