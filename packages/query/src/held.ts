import type {
  CallExpr,
  Expr,
  LiteralExpr,
  MetadataProvider,
  Stage,
  StructuredQuery,
  TimeUnit,
} from "@novi/core";
import { AUTOMATIC_UNIT, mostBuckets, TIME_UNITS, timeUnitSchema, walkExpr } from "@novi/core";
import {
  type Calendar,
  type Comparison,
  type Condition,
  FLIPPED,
  throughBuckets,
  timeBuckets,
  timeCondition,
} from "./conditions.ts";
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
 * | The step's own filters on the column, all of them together | Comparisons with constants, "is between", "is one of", "is within", "is in the previous…", and those joined by "and" or "or", each by the rules it is run by (`conditions.ts`) |
 * | A filter on the column put in buckets ("Created at: Month is March 2026") | The times of those buckets |
 * | The steps before, and a saved question the step reads | Where the column is one of theirs unchanged, or a bucket of one |
 * | The steps after, for a grouping | Filters on what it returns, until a step picks rows by a limit, joins rows of its own, or groups. One that picks buckets by their starts holds nothing |
 *
 * Anything else (a comparison of two columns, "is not", a computed end) holds
 * nothing here: a column is never said to lie in less than it may.
 */

/** A period relative to now, in whole units of the calendar. */
export interface PeriodLength {
  amount: number;
  unit: TimeUnit;
  /**
   * The unit it starts with, counted from the one now is in: -30 for the
   * previous 30 days, 0 for this month, 1 for the next.
   */
  start: number;
}

/** What a column is held to. An end is null where nothing holds it. */
export interface Held {
  /** The least value it may have: an instant, or a number. */
  from: number | null;
  /** Where it ends: for a time, the instant it stays before; for a number, the greatest it may be. */
  to: number | null;
  /**
   * The relative periods it lies in too, by their lengths and where they
   * are from now: when that is depends on when the question runs, and how
   * long they are does not.
   */
  lengths: readonly PeriodLength[];
  /**
   * Whether the column comes from a saved question that was not all at
   * hand: its filters (`QuestionInfo.query`), which may hold it closer, or
   * the unit its own automatic grouping takes here (`remembered`).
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

/** What a condition nothing meets holds a column to: no value, from after every one to before every one. */
const NOTHING: Held = {
  from: Number.MAX_SAFE_INTEGER,
  to: Number.MIN_SAFE_INTEGER,
  lengths: [],
};

/** Whether what a column is held to leaves no value it may have. */
const isNothing = ({ from, to }: Held): boolean => from !== null && to !== null && from > to;

const size = (unit: TimeUnit): number => TIME_UNITS.indexOf(unit);

/** A relative period in a longer unit: the run of those that surely holds it. */
function inUnit({ start, amount, unit: of }: PeriodLength, unit: TimeUnit, timeZone: string) {
  if (of === unit) return { start, end: start + amount };
  // The units from its first to the one now is in, and from that one to its last.
  const before = start < 0 ? mostBuckets(1 - start, of, unit, timeZone) - 1 : 0;
  const after = Math.max(1, mostBuckets(Math.max(0, start + amount), of, unit, timeZone));
  return { start: 0 - before, end: after };
}

/** The period from where the first of two relative ones begins to where the last ends. */
function across(a: PeriodLength, b: PeriodLength, timeZone: string): PeriodLength {
  const unit = size(a.unit) > size(b.unit) ? a.unit : b.unit;
  const [first, second] = [inUnit(a, unit, timeZone), inUnit(b, unit, timeZone)];
  const start = Math.min(first.start, second.start);
  return { start, amount: Math.max(first.end, second.end) - start, unit };
}

/** Held to one or the other: from where the first begins to where the last ends. */
function either(a: Held, b: Held, timeZone: string): Held {
  if (isNothing(a)) return b;
  if (isNothing(b)) return a;
  return {
    from: a.from === null || b.from === null ? null : Math.min(a.from, b.from),
    to: a.to === null || b.to === null ? null : Math.max(a.to, b.to),
    // Both are counted from now, so they lie as far apart whenever that is; a fixed period does not.
    lengths: a.lengths.flatMap((one) => b.lengths.map((other) => across(one, other, timeZone))),
  };
}

/** How conditions on one kind of column are read. */
interface Reading {
  /** The report's zone, for what relative periods hold. */
  timeZone: string;
  /** What `column op constant` holds the column to; with `bucket`, the same said of its buckets. */
  compare(operator: Comparison, constant: LiteralExpr, bucket: TimeUnit | null): Held;
}

/** An end of a period, null where it is not on the calendar. */
const onCalendar = (at: number | undefined): number | null =>
  at !== undefined && Number.isFinite(at) ? at : null;

/**
 * Conditions on times, by the rules they are run by. `of` says whether the
 * column holds days or instants. With `picks`, one that is a point, the
 * start of a bucket of the column's, holds nothing: it says which bucket,
 * and not how long that is.
 */
const timeReading = (
  of: "date" | "datetime",
  calendar: Calendar,
  picks: boolean,
): Reading => ({
  timeZone: calendar.timeZone,
  compare(operator, constant, bucket) {
    let condition: Condition | undefined = timeCondition(operator, constant, of, calendar);
    if (condition === undefined) return NOT_HELD;
    if (picks && condition.kind === "point") return NOT_HELD;
    if (bucket !== null) condition = throughBuckets(condition, timeBuckets(bucket, calendar));
    // A day is every instant in it.
    if (of === "date") condition = throughBuckets(condition, timeBuckets("day", calendar));
    switch (condition.kind) {
      case "none":
        return NOTHING;
      case "point":
        return { ...NOT_HELD, from: condition.at, to: condition.at + 1 };
      case "range": {
        const { from, to } = condition;
        return {
          ...NOT_HELD,
          from: onCalendar(from && from.at + (from.inclusive ? 0 : 1)),
          to: onCalendar(to && to.at + (to.inclusive ? 1 : 0)),
        };
      }
    }
  },
});

/** Conditions on numbers: a number held above another is held from it on. */
const NUMBERS: Reading = {
  timeZone: "UTC",
  compare(operator, { value, as }) {
    const number =
      typeof value === "number"
        ? value
        : as === "number" && typeof value === "string"
          ? Number(value)
          : Number.NaN;
    if (!Number.isFinite(number)) return NOT_HELD;
    return {
      ...NOT_HELD,
      from: operator === "<" || operator === "<=" ? null : number,
      to: operator === ">" || operator === ">=" ? null : number,
    };
  },
};

/**
 * What one filter holds a column to. `on` says how an expression in it
 * reads the column: the unit of its buckets, null for the column itself,
 * undefined for anything else.
 */
function heldByFilter(
  filter: Expr,
  on: (subject: Expr) => TimeUnit | null | undefined,
  reading: Reading,
): Held {
  if (filter.type !== "call") return NOT_HELD;
  const { fn, args } = filter;
  if (fn === "and" || fn === "or") {
    const [first, ...rest] = args.map((arg) => heldByFilter(arg, on, reading));
    if (first === undefined) return NOT_HELD;
    return rest.reduce((a, b) => (fn === "and" ? both(a, b) : either(a, b, reading.timeZone)), first);
  }
  const [subject, ...values] = args;
  const [other] = values;
  if (isComparison(fn) && subject?.type === "literal" && other && other.type !== "literal") {
    return heldByFilter({ ...filter, fn: FLIPPED[fn], args: [other, subject] }, on, reading);
  }
  const bucket = subject && on(subject);
  return bucket === undefined ? NOT_HELD : heldBySubject(filter, values, bucket, reading);
}

const isComparison = (fn: string): fn is Comparison => Object.hasOwn(FLIPPED, fn);

/** What a condition holds the column its subject reads to. */
function heldBySubject(
  { fn, options }: CallExpr,
  values: readonly Expr[],
  bucket: TimeUnit | null,
  reading: Reading,
): Held {
  const compare = (operator: Comparison, value: Expr | undefined): Held =>
    value?.type === "literal" ? reading.compare(operator, value, bucket) : NOT_HELD;
  const [first, second] = values;
  if (isComparison(fn)) return compare(fn, first);
  switch (fn) {
    case "between":
      return both(compare(">=", first), compare("<=", second));
    // Half open, its ends the first moments of the days they name.
    case "time-range":
      return both(compare(">=", first), compare("<", second));
    case "in":
      return values
        .map((value) => compare("=", value))
        .reduce((a, b) => either(a, b, reading.timeZone), values.length > 0 ? NOTHING : NOT_HELD);
    case "time-relative": {
      const parsed = relativeOptionsSchema.safeParse(options);
      if (!parsed.success) return NOT_HELD;
      const { direction, amount, unit, includeCurrent } = parsed.data;
      // How long buckets go on, it says only where its units are whole ones.
      if (bucket !== null && !dividesInto(unit, bucket)) return NOT_HELD;
      const current = includeCurrent ? 1 : 0;
      const period =
        direction === "current"
          ? { start: 0, amount: 1 }
          : { start: direction === "last" ? -amount : 1 - current, amount: amount + current };
      return { ...NOT_HELD, lengths: [{ ...period, unit }] };
    }
    default:
      return NOT_HELD;
  }
}

/** Whether whole units of `length` are whole buckets of `bucket`: a year is so many months, a month no number of weeks. */
const dividesInto = (length: TimeUnit, bucket: TimeUnit): boolean =>
  length === bucket || (bucket !== "week" && size(length) > size(bucket));

/** A column as an expression reads it: unchanged, or put in buckets of a unit. */
interface Read {
  column: Expr;
  bucket: TimeUnit | null;
}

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

/** The saved questions gone through to a place, and whether its question's columns are remembered (`QuestionInfo`). */
interface Through {
  questions: readonly string[];
  remembered: boolean;
}

/**
 * Where a step's column comes from: the step before, or the saved question
 * it is read from; `unread` where what that question asks is not at hand.
 */
function sourceOf(
  { query, stage, expr }: ColumnPlace,
  metadata: MetadataProvider,
  through: Through,
): { place: ColumnPlace; through: Through } | "unread" | undefined {
  if (expr.type !== "column" || expr.via !== undefined) return undefined;
  const at = (of: StructuredQuery, index: number, by: Through) => {
    const from = of.stages[index];
    const output = from && outputExpr(from, expr.name);
    return output && { place: { query: of, stage: index, expr: output }, through: by };
  };
  if (expr.join === undefined && stage > 0) return at(query, stage - 1, through);
  const source =
    expr.join === undefined
      ? query.source
      : query.stages[stage]?.joins?.find((join) => join.alias === expr.join)?.source;
  if (source?.type !== "question" || through.questions.includes(source.questionId))
    return undefined;
  const info = metadata.question(source.questionId);
  if (info?.query === undefined) return "unread";
  if (info.query.type !== "structured") return undefined;
  return at(info.query, info.query.stages.length - 1, {
    questions: [...through.questions, source.questionId],
    remembered: info.remembered === true,
  });
}

/** What the filters of a column's step, and of what the step reads, hold it to. */
function heldAt(
  place: ColumnPlace,
  metadata: MetadataProvider,
  reading: Reading,
  through: Through = { questions: [], remembered: false },
): Held {
  const stage = place.query.stages[place.stage];
  if (stage === undefined) return NOT_HELD;
  const { column } = read(stage, place.expr);
  const own = (stage.filters ?? [])
    .map((filter) => heldByFilter(filter, bucketOf(stage, column), reading))
    .reduce(both, NOT_HELD);
  const source = sourceOf({ ...place, expr: column }, metadata, through);
  // A saved question's own automatic grouping, wherever in it the column comes from, cuts the
  // times in a unit that is only remembered.
  if (source === "unread" || (through.remembered && isAutomatic(place.expr)))
    return { ...own, unread: true };
  return source ? both(own, heldAt(source.place, metadata, reading, source.through)) : own;
}

/** How an expression of `stage` reads `column`: null as it is, or the unit of its buckets; undefined where it does not. */
const bucketOf =
  (stage: Stage, column: Expr) =>
  (subject: Expr): TimeUnit | null | undefined => {
    const reads = read(stage, subject);
    return sameExpr(reads.column, column) ? reads.bucket : undefined;
  };

/**
 * The period a time is held to: `place` is the grouping's step and what it
 * groups, `of` whether that holds days or instants, and `output` the name
 * of what the grouping returns, which later steps may filter.
 */
export function heldPeriod(
  place: ColumnPlace,
  of: "date" | "datetime",
  output: string | undefined,
  metadata: MetadataProvider,
  calendar: Calendar,
): Held {
  const held = heldAt(place, metadata, timeReading(of, calendar, false));
  return output === undefined
    ? held
    : both(held, heldAfter(place.query, place.stage, output, timeReading(of, calendar, true)));
}

/** What the steps after `stage` hold the column it returns as `name` to. */
function heldAfter(
  query: StructuredQuery,
  stage: number,
  name: string,
  reading: Reading,
): Held {
  const column: Expr = { type: "column", name };
  let held = NOT_HELD;
  for (let index = stage + 1; index < query.stages.length; index++) {
    // Rows a limit picked are picked before a later step filters them.
    if (query.stages[index - 1]?.limit !== undefined) break;
    const next = query.stages[index] as Stage;
    if (next.joins?.some((join) => join.strategy === "right" || join.strategy === "full")) break;
    held = (next.filters ?? [])
      .map((filter) => heldByFilter(filter, bucketOf(next, column), reading))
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
  return heldAt(place, metadata, NUMBERS);
}
