import type {
  BaseType,
  ClickedGrouping,
  ClickedValue,
  Expr,
  MetadataProvider,
  NamedExpr,
  Query,
  QueryColumn,
  Stage,
  StructuredQuery,
  TimeUnit,
} from "@novi/core";
import {
  binRange,
  bucketEdgeIsExact,
  bucketEnd,
  bucketIsSpan,
  call,
  col,
  isDateOnly,
  isTemporal,
  lit,
  typeFamily,
  ZONED_EVERYWHERE,
} from "@novi/core";
import { rawRole } from "./columns.ts";
import { hasErrors } from "./diagnostics.ts";
import { humanize } from "./display.ts";
import { builtinFunctions } from "./functions/index.ts";
import type { FunctionRegistry } from "./functions/registry.ts";
import { UNIT_WORDS } from "./functions/time.ts";
import { outputNames, suggestName, uniqueName } from "./names.ts";
import { narrowedFilters } from "./ranges.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import type { ResolvedExpr, ResolvedQuery } from "./resolved.ts";
import { scopeOf } from "./scope.ts";
import { filterText } from "./sentence.ts";
import { numberLiteral } from "./types.ts";

/**
 * Drills: the questions a click on a result can lead to. A click gives the
 * values the clicked item stands for, column by column: a value, or a range
 * for a time bucket or a bin. From those come filters by the value, the rows
 * behind a summary, a zoom into a time bucket or bin, a breakdown of a
 * summary by another column, and the rows a click on unsummarized rows
 * stands for where no one filter says them (a bin or a point a chart made).
 *
 * A click on a number opens the rows that number counts, and no others: the
 * rows of the groups it is of (`ClickedValue`'s `of`), under the number's
 * own condition. In a question of rows they are the rows holding the click's
 * values and, where a chart leaves some of those out, one of the numbers it
 * lists. Where a click does not say which rows they are, no drill opens them.
 */

export type DrillKind = "filter" | "underlying" | "zoom" | "breakout";

export interface Drill {
  kind: DrillKind;
  /** What the action says: "Status is paid", "See these Orders", "Zoom in: by week". */
  label: string;
  /** The question it opens; absent for `breakout`, whose choices each have one. */
  query?: StructuredQuery | undefined;
  /** For `breakout`: the columns to break the summary down by. */
  options?: { label: string; query: StructuredQuery }[] | undefined;
}

/** Where a result column comes from. */
type Origin =
  | { kind: "breakout"; stage: number; index: number }
  | { kind: "aggregation"; stage: number; index: number }
  | { kind: "raw"; stage: number; ref: Expr };

interface Click {
  clicked: ClickedValue;
  column: QueryColumn;
  /** The column's place among the last stage's outputs. */
  output: number;
  origin: Origin;
}

/** The groups a clicked number counts (`ClickedValue`'s `of`), where the click says them. */
type Counted = Extract<ClickedValue, { of?: unknown }> & { of: ClickedGrouping[][] };

/** What drills need beyond resolving: where the clicked result came from. */
export interface DrillOptions extends ResolveOptions {
  /**
   * The zone the clicked result's times were truncated in
   * (`ResultSet.timeZone`). A click on a time bucket that is not one span of
   * instants there (`bucketIsSpan`) filters the bucket itself, not the
   * instants from its start to the next bucket's. UTC when absent.
   */
  timeZone?: string | undefined;
}

const FINER: Partial<Record<TimeUnit, TimeUnit>> = {
  year: "quarter",
  quarter: "month",
  month: "week",
  week: "day",
  day: "hour",
  hour: "minute",
};

/** The clicked values and the metadata the drill menu would use. */
export interface DrillTarget {
  clicked: readonly ClickedValue[];
  metadata: MetadataProvider;
  options?: DrillOptions | undefined;
}

/**
 * Whether a question supports drills, or, for a particular click, whether
 * its menu has at least one action whose question resolves.
 */
export function canDrill(query: Pick<Query, "type">): boolean;
export function canDrill(query: Query, target: DrillTarget): boolean;
export function canDrill(query: Pick<Query, "type"> | Query, target?: DrillTarget): boolean {
  if (query.type !== "structured") return false;
  if (target === undefined) return true;
  if (!isStructured(query)) return false;
  return drills(query, target.clicked, target.metadata, target.options).length > 0;
}

const isStructured = (query: Pick<Query, "type"> | Query): query is StructuredQuery =>
  query.type === "structured" && "stages" in query;

/** The clicked values the last stage outputs, each with where its column comes from. */
function clicksOf(resolved: ResolvedQuery, clicked: readonly ClickedValue[]): Click[] {
  const lastIndex = resolved.stages.length - 1;
  const last = resolved.stages[lastIndex];
  if (!last) return [];
  const clicks: Click[] = [];
  for (const entry of clicked) {
    const index = last.outputs.findIndex((output) => output.name === entry.column);
    const output = last.outputs[index];
    if (!output) continue;
    clicks.push({
      clicked: entry,
      column: output.column,
      output: index,
      origin: trace(resolved, lastIndex, index),
    });
  }
  return clicks;
}

/** The groups a clicked number counts, where a click says them beside its other values. */
function countedOf(clicks: readonly Click[]): Counted | undefined {
  for (const { clicked } of clicks) {
    if ("of" in clicked && clicked.of !== undefined) return clicked as Counted;
  }
  return undefined;
}

/** Whether a click names a value or a range of its column, and not only the groups its number counts. */
const names = ({ clicked }: Click): boolean => "value" in clicked || "from" in clicked;

/**
 * Whether a click on unsummarized rows stands for rows no one filter by a
 * value says: a range (a bin a chart made of the rows' numbers), values of
 * several columns at once (a point of a scatter plot), any value of rows a
 * limit chose, where a filter would let the limit choose others, or some
 * of the rows holding its values, which its number tells from the others
 * by theirs (`of`). Where it is of some of them and does not say which,
 * nothing shows them.
 */
function standsForRows(query: StructuredQuery, all: readonly Click[]): boolean {
  const counted = countedOf(all);
  if (all.some((click) => click.origin.kind !== "raw")) return false;
  if (counted !== undefined && counted.whole !== true) return counted.of.length > 0;
  const clicks = all.filter(names);
  return (
    clicks.length > 1 ||
    clicks.some((click) => !("value" in click.clicked)) ||
    (clicks.length > 0 && limited(query, clicks))
  );
}

/** Whether a limit at or after the stages the clicks come from chooses among their rows. */
const limited = (query: StructuredQuery, clicks: readonly Click[]): boolean =>
  query.stages
    .slice(Math.min(...clicks.map((click) => click.origin.stage)))
    .some((stage) => stage.limit !== undefined);

/**
 * The follow-up questions a click on a result of `query` allows. Only drills
 * whose question resolves without errors are offered, so a click on a broken
 * question offers what still applies (the rows behind a bar when only a
 * summary is broken), or nothing.
 */
export function drills(
  query: StructuredQuery,
  clicked: readonly ClickedValue[],
  metadata: MetadataProvider,
  options?: DrillOptions,
): Drill[] {
  const resolved = resolve(query, metadata, options);
  const all = clicksOf(resolved, clicked);
  if (all.length === 0) return [];
  const clicks = all.filter(names);

  const grouping = groupingStage(all);
  const timeZone = options?.timeZone ?? "UTC";
  const result: Drill[] = [];
  // Whether a drill's question resolves without errors, worked out once for each question.
  const checked = new WeakMap<StructuredQuery, boolean>();
  const check = (next: StructuredQuery) => {
    let fine = checked.get(next);
    if (fine === undefined) {
      fine = !hasErrors(resolve(next, metadata, options).diagnostics);
      checked.set(next, fine);
    }
    return fine;
  };

  // Filters by a clicked value.
  for (const click of clicks) {
    if (!("value" in click.clicked)) continue;
    for (const drill of filterDrills(query, click, metadata, options)) {
      if (drill.query && check(drill.query)) result.push(drill);
    }
  }

  if (grouping !== undefined) {
    const dimensions = clicks.filter(
      (click) => click.origin.kind === "breakout" && click.origin.stage === grouping,
    );
    const measures = all.filter(
      (click) => !dimensions.includes(click) && (click.column.role === "measure" || !names(click)),
    );
    // The groups clicked, as conditions on the rows they group. Where the
    // click does not say which they are, nothing below could show them.
    const filters = clickedGroups(query, resolved, grouping, dimensions, measures, timeZone);
    if (filters === undefined) return result;

    const functions = options?.functions ?? builtinFunctions();
    const counted = countedWhere(
      measures.flatMap(({ output }) =>
        summariesRead(query, resolved, resolved.stages.length - 1, output, grouping),
      ),
      functions,
    );
    const underlying: StructuredQuery = {
      ...query,
      stages: [
        ...query.stages.slice(0, grouping),
        groupRows(
          query.stages[grouping] ?? {},
          counted === undefined ? filters : [...filters, counted],
          timeZone,
        ),
      ],
    };
    if (check(underlying))
      result.push({
        kind: "underlying",
        label: `See these ${sourceName(resolved)}`,
        query: underlying,
      });

    for (const click of dimensions) {
      const zoom = zoomDrill(query, grouping, click, filters, timeZone, check);
      if (zoom?.query && check(zoom.query)) result.push(zoom);
    }

    if (measures.length > 0 || dimensions.length > 0) {
      const choices = breakoutChoices(
        query,
        resolved,
        grouping,
        filters,
        metadata,
        timeZone,
        check,
      ).filter((choice) => check(choice.query));
      if (choices.length > 0)
        result.push({ kind: "breakout", label: "Split by…", options: choices });
    }
  } else if (standsForRows(query, all)) {
    const rows = clickedRows(query, resolved, all, timeZone);
    if (rows && check(rows))
      result.push({ kind: "underlying", label: `See these ${sourceName(resolved)}`, query: rows });
  }
  return result;
}

/** Follows a result column back through stages that pass it on, to the stage that made it. */
function trace(resolved: ResolvedQuery, stageIndex: number, outputIndex: number): Origin {
  const stage = resolved.stages[stageIndex];
  const output = stage?.outputs[outputIndex];
  if (!stage || !output) return { kind: "raw", stage: stageIndex, ref: lit(null) };
  if (stage.grouped) {
    return outputIndex < stage.breakouts.length
      ? { kind: "breakout", stage: stageIndex, index: outputIndex }
      : { kind: "aggregation", stage: stageIndex, index: outputIndex - stage.breakouts.length };
  }
  const expr = output.expr;
  if (
    expr.kind === "column" &&
    stageIndex > 0 &&
    expr.column.from.kind === "source" &&
    expr.column.read.type === "position"
  ) {
    return trace(resolved, stageIndex - 1, expr.column.read.index);
  }
  if (expr.kind === "custom")
    return { kind: "raw", stage: stageIndex, ref: { type: "custom", name: expr.name } };
  if (expr.kind === "column") return { kind: "raw", stage: stageIndex, ref: expr.column.ref };
  return { kind: "raw", stage: stageIndex, ref: lit(null) };
}

/** The stage the clicked groupings and summaries come from, when they all come from one. */
function groupingStage(clicks: readonly Click[]): number | undefined {
  const stages = new Set(
    clicks.filter((click) => click.origin.kind !== "raw").map((click) => click.origin.stage),
  );
  return stages.size === 1 ? [...stages][0] : undefined;
}

/**
 * A clicked value as a constant of the column's type: times arrive as epoch
 * milliseconds, and numbers a double would change (an id past 2^53) as text
 * of their digits, which stays an exact number. Undefined for a time that is
 * not on the calendar or a number that is not one.
 */
export function valueConstant(
  value: string | number | boolean | null,
  type: BaseType,
): Expr | undefined {
  if (value === null) return lit(null);
  if (typeFamily(type) === "number" && typeof value === "string") {
    const number = numberLiteral(value);
    return number ? lit(number.value, number.as) : undefined;
  }
  if (isTemporal(type) && typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : lit(date.toISOString(), "datetime");
  }
  if (isTemporal(type) && typeof value === "string")
    return lit(value, isDateOnly(value) ? "date" : "datetime");
  return lit(value);
}

/**
 * The expression a clicked column stands for in the stage it came from. A
 * custom column that is a field unchanged, truncated, or binned stands for
 * that expression of the field, so a drill on it filters the field.
 */
function originExpr(query: StructuredQuery, origin: Origin): Expr | undefined {
  const stage = query.stages[origin.stage];
  if (origin.kind === "raw") return fieldExpr(stage, origin.ref);
  const named =
    origin.kind === "breakout"
      ? stage?.breakouts?.[origin.index]
      : stage?.aggregations?.[origin.index];
  return named ? fieldExpr(stage, named.expr) : undefined;
}

/**
 * `expr` with each custom column that is a field unchanged, truncated, or
 * binned replaced by its definition; anything else as it is.
 */
function fieldExpr(
  stage: Stage | undefined,
  expr: Expr,
  seen: ReadonlySet<string> = new Set(),
): Expr {
  if (expr.type === "custom") {
    const definition = stage?.custom?.find((named) => named.name === expr.name)?.expr;
    if (!definition || seen.has(expr.name)) return expr;
    const inlined = fieldExpr(stage, definition, new Set([...seen, expr.name]));
    return isField(inlined) ? inlined : expr;
  }
  if (expr.type === "call" && (expr.fn === "time-bucket" || expr.fn === "bin")) {
    const [inner] = expr.args;
    if (!inner || expr.args.length !== 1) return expr;
    const inlined = fieldExpr(stage, inner, seen);
    return inlined === inner ? expr : { ...expr, args: [inlined] };
  }
  return expr;
}

/** Whether an expression is a column, or a column truncated or binned. */
function isField(expr: Expr): boolean {
  if (expr.type === "column") return true;
  const inner = expr.type === "call" && expr.args.length === 1 ? expr.args[0] : undefined;
  return (
    expr.type === "call" &&
    (expr.fn === "time-bucket" || expr.fn === "bin") &&
    !!inner &&
    isField(inner)
  );
}

/** Whether a range is of several buckets: a brush's across them, or a day's drawn of a result of hours. */
const ofSeveral = (clicked: ClickedValue, unit: TimeUnit, timeZone: string): boolean =>
  "from" in clicked &&
  typeof clicked.from === "number" &&
  clicked.to !== bucketEnd(clicked.from, unit, timeZone);

/**
 * The condition a click puts on its column: equal to the value, or inside
 * the range. `timeZone` is the zone the clicked result's buckets were cut in.
 * The column is the expression it stands for in the stage it comes from,
 * or `subject` where the condition goes elsewhere.
 */
function condition(
  query: StructuredQuery,
  click: Click,
  timeZone: string,
  subject?: Expr,
): Expr | undefined {
  const expr = subject ?? originExpr(query, click.origin);
  if (!expr) return undefined;
  const entry = click.clicked;
  if (!("value" in entry || "from" in entry)) return undefined;
  if ("value" in entry) {
    if (entry.value === null) return call("is-null", [expr]);
    const value = valueConstant(entry.value, click.column.baseType);
    return value ? call("=", [expr, value]) : undefined;
  }
  // A range stands for a bin or for buckets: compare what was binned or truncated,
  // where the range holds exactly the buckets' rows; otherwise the bucket
  // itself. A bucket reaching outside the instants every engine reads in a
  // zone is missing for some of them there, so it is compared itself too.
  const bucket = expr.type === "call" && expr.fn === "time-bucket" ? expr : undefined;
  const unit = bucket?.options?.unit as TimeUnit | undefined;
  const [first, last] = ZONED_EVERYWHERE;
  if (bucket !== undefined && unit !== undefined && typeof entry.from === "number") {
    const { to } = entry;
    const several = typeof to === "number" && ofSeveral(entry, unit, timeZone);
    const instants =
      bucketIsSpan(entry.from, unit, timeZone) &&
      (!several || bucketEdgeIsExact(to, unit, timeZone));
    const outside =
      timeZone !== "UTC" &&
      unit !== "minute" &&
      (entry.from < first || (typeof to === "number" && to > last + 1));
    if (!instants || outside) {
      const start = valueConstant(entry.from, "datetime");
      if (!start) return undefined;
      if (!several) return call("=", [bucket, start]);
      const end = valueConstant(to, "datetime");
      return end ? call("and", [call(">=", [bucket, start]), call("<", [bucket, end])]) : undefined;
    }
  }
  const inner =
    expr.type === "call" && (expr.fn === "bin" || expr.fn === "time-bucket")
      ? (expr.args[0] ?? expr)
      : expr;
  const type = click.column.baseType;
  if (isTemporal(type)) {
    const from = valueConstant(entry.from, "datetime");
    const to = valueConstant(entry.to, "datetime");
    return from && to ? call("time-range", [inner, from, to]) : undefined;
  }
  // A bin is the range of its numbers where that range holds exactly them
  // in the column's type (`binRange`); otherwise the bin itself.
  const binning = click.column.binning;
  if (expr.type === "call" && expr.fn === "bin" && binning !== undefined) {
    const range = binRange(entry.from, binning, type);
    if (range === null) {
      const start = valueConstant(entry.from, type);
      return start ? call("=", [expr, start]) : undefined;
    }
    const from = valueConstant(range.from, type);
    const to = valueConstant(range.to, type);
    return from && to
      ? call("and", [call(">=", [inner, from]), call("<", [inner, to])])
      : undefined;
  }
  // A closed range (a chart's last bin) holds its end too.
  const from = valueConstant(entry.from, type);
  const to = valueConstant(entry.to, type);
  return from && to
    ? call("and", [
        call(">=", [inner, from]),
        call(entry.closed === true ? "<=" : "<", [inner, to]),
      ])
    : undefined;
}

/**
 * The conditions of several clicks; undefined when one of them has none, so
 * no drill widens the click. With `asNamed`, each is put on its column as
 * the last stage outputs it, for a stage after the last.
 */
function conditions(
  query: StructuredQuery,
  clicks: readonly Click[],
  timeZone: string,
  asNamed = false,
): Expr[] | undefined {
  const exprs = clicks.map((click) =>
    condition(query, click, timeZone, asNamed ? col(click.column.name) : undefined),
  );
  return exprs.every((expr) => expr !== undefined) ? (exprs as Expr[]) : undefined;
}

/**
 * The rows a click on unsummarized rows stands for (`standsForRows`): the
 * question with each click's condition in the stage its column comes from,
 * and that of the numbers they hold where the click lists them.
 * Where a limit at or after that stage chooses among the rows, filtering
 * there would let it choose others; the conditions then go in a stage after
 * the last, on the columns as the result names them, so the rows are among
 * those the result held.
 */
function clickedRows(
  query: StructuredQuery,
  resolved: ResolvedQuery,
  all: readonly Click[],
  timeZone: string,
): StructuredQuery | undefined {
  const counted = countedOf(all);
  const numbers =
    counted === undefined || counted.whole === true
      ? []
      : counted.of.flatMap((row) => clicksOf(resolved, row));
  const clicks = [...all.filter(names), ...numbers];
  // The conditions of some of the clicks: each named value's, and one that a row holds one of the numbers.
  const held = (own: readonly Click[], asNamed: boolean): Expr[] | undefined => {
    const named = conditions(
      query,
      own.filter((click) => !numbers.includes(click)),
      timeZone,
      asNamed,
    );
    const listed = own.filter((click) => numbers.includes(click));
    if (listed.length === 0) return named;
    const among = oneOfGrouping(query, listed, timeZone, asNamed);
    const [only] = among ?? [];
    return named && only && among?.length === 1 ? [...named, only] : undefined;
  };
  if (limited(query, clicks)) {
    const filters = held(clicks, true);
    return filters ? { ...query, stages: [...query.stages, { filters }] } : undefined;
  }
  let next = query;
  for (const index of new Set(clicks.map((click) => click.origin.stage))) {
    const filters = held(
      clicks.filter((click) => click.origin.stage === index),
      false,
    );
    if (!filters) return undefined;
    next = withStage(next, index, narrowTo(next.stages[index] ?? {}, filters, timeZone));
  }
  return next;
}

const withStage = (query: StructuredQuery, index: number, stage: Stage): StructuredQuery => ({
  ...query,
  stages: query.stages.map((current, i) => (i === index ? stage : current)),
});

const addFilters = (stage: Stage, filters: readonly Expr[]): Stage =>
  filters.length === 0 ? stage : { ...stage, filters: [...(stage.filters ?? []), ...filters] };

/**
 * A stage with the conditions of a click put among its filters: where a
 * click's range lies inside a range the stage holds on the same column, or
 * holds it, the narrower one alone (`narrowedFilters`), so the question
 * does not say the same thing twice.
 */
const narrowTo = (stage: Stage, filters: readonly Expr[], timeZone: string): Stage =>
  filters.length === 0
    ? stage
    : { ...stage, filters: narrowedFilters(stage.filters ?? [], filters, timeZone) };

function filterDrills(
  query: StructuredQuery,
  click: Click,
  metadata: MetadataProvider,
  options: ResolveOptions | undefined,
): Drill[] {
  const entry = click.clicked;
  if (!("value" in entry)) return [];
  const lastIndex = query.stages.length - 1;
  // A summary is filtered in a stage after the one that made it; anything
  // else where it is read: the stage that made it, or the last stage.
  let target: number;
  let subject: Expr;
  if (click.origin.kind === "aggregation") {
    subject = { type: "column", name: click.column.name };
    target = click.origin.stage === lastIndex ? lastIndex + 1 : lastIndex;
  } else {
    const expr = originExpr(query, click.origin);
    if (!expr) return [];
    subject = expr;
    target = click.origin.stage;
  }
  const family = typeFamily(click.column.baseType);
  const operators: string[] =
    entry.value === null
      ? ["is-null", "not-null"]
      : family === "number" || family === "temporal"
        ? ["=", "!=", "<", ">"]
        : ["=", "!="];
  const value = valueConstant(entry.value, click.column.baseType);
  if (!value) return [];
  return operators.map((fn) => {
    const filter =
      fn === "is-null" || fn === "not-null" ? call(fn, [subject]) : call(fn, [subject, value]);
    const base = target < query.stages.length ? query : { ...query, stages: [...query.stages, {}] };
    const next = withStage(base, target, addFilters(base.stages[target] ?? {}, [filter]));
    const words = resolve(next, metadata, options).stages[target]?.filters.at(-1);
    return { kind: "filter", label: words ? filterText(words) : fn, query: next };
  });
}

/** The most groups, or stretches of time, a drill names one by one: past it a question is not one to read. */
const MOST_NAMED = 100;

/**
 * The conditions that say which rows of a grouping stage a click stands
 * for; undefined where it does not say.
 *
 * | Click | Rows |
 * | --- | --- |
 * | Of no number (a period brushed, a row a chart filled in) | Those holding the values it names |
 * | Of a number of one group | That group's: every grouping of the stage is named |
 * | Of a number of every group its other values name (`whole`) | Those holding these values, where the question shows every group its stage makes |
 * | Of any other number of several groups | Those of each group (`of`), named one by one |
 *
 * A question that keeps some of its groups (a limit, a later filter) has
 * others under the same values, which the number does not count: only the
 * groups themselves say its rows then.
 */
function clickedGroups(
  query: StructuredQuery,
  resolved: ResolvedQuery,
  grouping: number,
  dimensions: readonly Click[],
  measures: readonly Click[],
  timeZone: string,
): Expr[] | undefined {
  const named = conditions(query, dimensions, timeZone);
  if (named === undefined || measures.length === 0) return named;
  const breakouts = query.stages[grouping]?.breakouts ?? [];
  /** A group's click on each grouping of the stage, in their order; undefined where it lacks one. */
  const inOrder = (clicks: readonly Click[]): Click[] | undefined => {
    const own = breakouts.map((_, index) =>
      clicks.find(
        ({ origin }) =>
          origin.kind === "breakout" && origin.stage === grouping && origin.index === index,
      ),
    );
    return own.every((click) => click !== undefined && isOneGroup(click, timeZone))
      ? (own as Click[])
      : undefined;
  };
  const counted = countedOf(measures);
  if (counted === undefined) return inOrder(dimensions) === undefined ? undefined : named;
  if (counted.whole === true && showsEveryGroup(query, grouping)) return named;
  const groups = counted.of.map((group) => inOrder(clicksOf(resolved, group)));
  if (groups.length === 0 || !groups.every((group) => group !== undefined)) return undefined;
  return amongGroups(query, groups as Click[][], timeZone);
}

/** Whether a question shows every group a stage of it makes: nothing there or later keeps only some. */
const showsEveryGroup = (query: StructuredQuery, grouping: number): boolean =>
  query.stages[grouping]?.limit === undefined &&
  query.stages
    .slice(grouping + 1)
    .every(
      (stage) =>
        stage.limit === undefined &&
        (stage.filters ?? []).length === 0 &&
        (stage.joins ?? []).length === 0,
    );

/** Whether a click on a grouping names one of its groups: a value, or the range of one bucket or bin. */
function isOneGroup({ clicked, column }: Click, timeZone: string): boolean {
  if (!("from" in clicked)) return "value" in clicked;
  return column.unit === undefined
    ? column.binning !== undefined
    : !ofSeveral(clicked, column.unit, timeZone);
}

/**
 * The conditions rows of any of some groups meet, each group a click on
 * every grouping of the stage: a grouping they all share once, then what
 * sets them apart, a grouping's values as a list and periods that follow
 * each other as one. Undefined where there are too many to name.
 */
function amongGroups(
  query: StructuredQuery,
  groups: readonly (readonly Click[])[],
  timeZone: string,
): Expr[] | undefined {
  const [first = []] = groups;
  const keyOf = (click: Click | undefined) => JSON.stringify(click?.clicked);
  const apart = first.flatMap((click, index) =>
    groups.some((group) => keyOf(group[index]) !== keyOf(click)) ? [index] : [],
  );
  const shared = conditions(
    query,
    first.filter((_, index) => !apart.includes(index)),
    timeZone,
  );
  if (shared === undefined || apart.length === 0) return shared;
  const own = [
    ...new Map(
      groups.map((group) => {
        const clicks = apart.flatMap((index) => group[index] ?? []);
        return [clicks.map(keyOf).join(), clicks] as const;
      }),
    ).values(),
  ];
  const [only] = apart;
  const each =
    apart.length === 1 && only !== undefined
      ? oneOfGrouping(
          query,
          own.flatMap((clicks) => clicks),
          timeZone,
        )
      : own.length > MOST_NAMED
        ? undefined
        : own.map((clicks) => {
            const held = conditions(query, clicks, timeZone);
            return held && call("and", held);
          });
  if (each === undefined || !each.every((expr) => expr !== undefined)) return undefined;
  const alternatives = each as Expr[];
  const [alone] = alternatives;
  return [
    ...shared,
    alternatives.length === 1 && alone !== undefined ? alone : call("or", alternatives),
  ];
}

/**
 * Conditions of which a row of any of several groups of one grouping meets
 * one; with `asNamed`, on its column as the last stage outputs it.
 */
function oneOfGrouping(
  query: StructuredQuery,
  clicks: readonly Click[],
  timeZone: string,
  asNamed = false,
): (Expr | undefined)[] | undefined {
  const valued = clicks.filter(({ clicked }) => "value" in clicked && clicked.value !== null);
  const [any] = valued;
  const subject = any && (asNamed ? col(any.column.name) : originExpr(query, any.origin));
  const constants = valued.map(({ clicked, column }) =>
    "value" in clicked ? valueConstant(clicked.value, column.baseType) : undefined,
  );
  if (!constants.every((constant) => constant !== undefined)) return undefined;
  const others = joinedPeriods(clicks.filter((click) => !valued.includes(click)));
  if (constants.length > MOST_NAMED || others.length > MOST_NAMED) return undefined;
  return [
    ...(subject === undefined
      ? []
      : [
          constants.length === 1
            ? call("=", [subject, ...(constants as Expr[])])
            : call("in", [subject, ...(constants as Expr[])]),
        ]),
    ...others.map((click) =>
      condition(query, click, timeZone, asNamed ? col(click.column.name) : undefined),
    ),
  ];
}

/** Clicks on periods of a time in their order, each run of them that follow each other as one range. */
function joinedPeriods(clicks: readonly Click[]): Click[] {
  const joined: Click[] = [];
  const startOf = ({ clicked }: Click) =>
    "from" in clicked && typeof clicked.from === "number" ? clicked.from : Number.NaN;
  for (const click of clicks.toSorted((a, b) => startOf(a) - startOf(b) || 0)) {
    const last = joined.at(-1);
    if (
      last !== undefined &&
      isTemporal(click.column.baseType) &&
      "from" in last.clicked &&
      "from" in click.clicked &&
      last.clicked.to === click.clicked.from
    ) {
      joined[joined.length - 1] = {
        ...last,
        clicked: { ...last.clicked, to: click.clicked.to },
      };
    } else joined.push(click);
  }
  return joined;
}

/**
 * The summaries of the stage `grouping` an output of a stage reads, as the
 * question writes them: the output's own, or those a later stage's column
 * is worked out from.
 */
function summariesRead(
  query: StructuredQuery,
  resolved: ResolvedQuery,
  stageIndex: number,
  outputIndex: number,
  grouping: number,
): Expr[] {
  const stage = resolved.stages[stageIndex];
  const output = stage?.outputs[outputIndex];
  if (!stage || !output) return [];
  if (stage.grouped) {
    const own = query.stages[stageIndex]?.aggregations?.[outputIndex - stage.breakouts.length];
    return stageIndex === grouping && own ? [own.expr] : [];
  }
  const found: Expr[] = [];
  const visit = (expr: ResolvedExpr) => {
    if (expr.kind === "custom") visit(expr.definition);
    else if (expr.kind === "call") expr.args.forEach(visit);
    else if (
      expr.kind === "column" &&
      expr.column.from.kind === "source" &&
      expr.column.read.type === "position"
    )
      found.push(
        ...summariesRead(query, resolved, stageIndex - 1, expr.column.read.index, grouping),
      );
  };
  visit(output.expr);
  return found;
}

/**
 * The condition a row meets to be counted by any of some summaries: a
 * summary's own ("sum where"), or any of several ("paid less refunded").
 * Undefined where one of them counts every row of its group.
 */
function countedWhere(summaries: readonly Expr[], functions: FunctionRegistry): Expr | undefined {
  const found = new Map<string, Expr>();
  let everyRow = false;
  const visit = (expr: Expr) => {
    if (expr.type !== "call") return;
    const known = functions.get(expr.fn);
    if (known?.kind !== "aggregate") {
      expr.args.forEach(visit);
      return;
    }
    const when = expr.args[known.params.findIndex(({ name }) => name === "condition")];
    if (when === undefined) everyRow = true;
    else found.set(JSON.stringify(when), when);
  };
  summaries.forEach(visit);
  const [only, ...more] = found.values();
  if (everyRow || only === undefined) return undefined;
  return more.length === 0 ? only : call("or", [only, ...more]);
}

/**
 * The rows a grouping stage summarizes, narrowed to `filters`: its joins,
 * its own columns, and its filters, and nothing it says of its groups.
 */
const groupRows = (stage: Stage, filters: readonly Expr[], timeZone: string): Stage =>
  narrowTo(
    {
      ...(stage.joins ? { joins: stage.joins } : {}),
      ...(stage.custom ? { custom: stage.custom } : {}),
      ...(stage.filters ? { filters: stage.filters } : {}),
    },
    filters,
    timeZone,
  );

/**
 * The columns the stages after a grouping stage compute, and nothing else
 * of them: each later stage's own columns and the columns it shows, without
 * its joins, filters, sort, or limit, which say what to keep of the old
 * groups. A stage that groups again ends them, with every stage after it.
 */
function laterColumns(query: StructuredQuery, grouping: number): Stage[] {
  const carried: Stage[] = [];
  for (const stage of query.stages.slice(grouping + 1)) {
    if ((stage.breakouts ?? []).length > 0 || (stage.aggregations ?? []).length > 0) break;
    const columns: Stage = {
      ...(stage.custom ? { custom: stage.custom } : {}),
      ...(stage.fields ? { fields: stage.fields } : {}),
    };
    if (columns.custom || columns.fields) carried.push(columns);
  }
  return carried;
}

/**
 * A drill that changes what the groups are (a zoom, a split): the grouping
 * stage's rows narrowed to the click, summarized by `breakouts` with the
 * stage's own summaries, then what the later stages compute of them
 * (`laterColumns`), where that still resolves (`resolves`); otherwise
 * without it, as a split that replaces a grouping a later column reads.
 * What the question says of its old groups does not carry over, since it
 * would judge the new ones: the stage's sort and limit, and the later
 * stages' filters, sorts, and limits. So the new groups hold exactly the
 * rows of the clicked group, and their counts add up to its count.
 */
function regrouped(
  query: StructuredQuery,
  grouping: number,
  breakouts: NamedExpr[],
  filters: readonly Expr[],
  timeZone: string,
  resolves: (query: StructuredQuery) => boolean,
): StructuredQuery {
  const stage = query.stages[grouping] ?? {};
  const next: Stage = {
    ...groupRows(stage, filters, timeZone),
    breakouts,
    ...(stage.aggregations ? { aggregations: stage.aggregations } : {}),
  };
  const cut: StructuredQuery = { ...query, stages: [...query.stages.slice(0, grouping), next] };
  const later = laterColumns(query, grouping);
  if (later.length === 0) return cut;
  const carried: StructuredQuery = { ...cut, stages: [...cut.stages, ...later] };
  return resolves(carried) ? carried : cut;
}

/**
 * A clicked time bucket or bin shown in finer pieces, the stage's other
 * groupings kept (`regrouped`).
 */
function zoomDrill(
  query: StructuredQuery,
  grouping: number,
  click: Click,
  filters: readonly Expr[],
  timeZone: string,
  resolves: (query: StructuredQuery) => boolean,
): Drill | undefined {
  if (click.origin.kind !== "breakout") return undefined;
  const position = click.origin.index;
  const stage = query.stages[grouping] ?? {};
  const breakouts = stage.breakouts ?? [];
  const named = breakouts[position];
  const expr = named?.expr;
  if (!named || expr?.type !== "call") return undefined;
  let finer: Expr;
  let label: string;
  if (expr.fn === "time-bucket") {
    const unit = expr.options?.unit as TimeUnit | undefined;
    const next = unit ? FINER[unit] : undefined;
    if (!unit || !next) return undefined;
    finer = { ...expr, options: { ...expr.options, unit: next } };
    const these = ofSeveral(click.clicked, unit, timeZone)
      ? `these ${UNIT_WORDS[unit].many}`
      : `this ${UNIT_WORDS[unit].one}`;
    label = `See ${these} by ${UNIT_WORDS[next].one}`;
  } else if (expr.fn === "bin" && click.column.binning) {
    const width = click.column.binning.width / 10;
    finer = {
      ...expr,
      options: { width: Number(width.toPrecision(12)), origin: click.column.binning.origin },
    };
    label = "See this bin in smaller bins";
  } else return undefined;
  // Narrowed to the groups clicked, so the finer groups split them alone.
  const replaced: NamedExpr = { ...named, expr: finer };
  if (replaced.displayName !== undefined) delete replaced.displayName;
  const next = breakouts.map((part, index) => (index === position ? replaced : part));
  return {
    kind: "zoom",
    label,
    query: regrouped(query, grouping, next, filters, timeZone, resolves),
  };
}

/** The summary of the clicked group broken down by another column instead (`regrouped`). */
function breakoutChoices(
  query: StructuredQuery,
  resolved: ResolvedQuery,
  grouping: number,
  filters: readonly Expr[],
  metadata: MetadataProvider,
  timeZone: string,
  resolves: (query: StructuredQuery) => boolean,
): { label: string; query: StructuredQuery }[] {
  const stage = query.stages[grouping] ?? {};
  const used = new Set(
    (resolved.stages[grouping]?.breakouts ?? []).map((named) =>
      JSON.stringify(named.expr.kind === "column" ? named.expr.expr : null),
    ),
  );
  const choices: { label: string; query: StructuredQuery }[] = [];
  for (const group of scopeOf(resolved, grouping, "breakouts", metadata)) {
    for (const column of group.columns) {
      if (column.ref.type === "output" || column.visibility !== "visible") continue;
      if (used.has(JSON.stringify(column.ref))) continue;
      if (rawRole(column.baseType, column.semanticType) !== "dimension") continue;
      if (column.semanticType === "key" || column.semanticType === "foreign-key") continue;
      if (column.name === "id" || /_id$/i.test(column.name)) continue;
      const expr: Expr = isTemporal(column.baseType)
        ? call("time-bucket", [column.ref], { unit: "month" })
        : column.ref;
      const aggregations = stage.aggregations ?? [];
      const name = uniqueName(suggestName(expr), outputNames({ aggregations }));
      choices.push({
        label: column.label,
        query: regrouped(query, grouping, [{ name, expr }], filters, timeZone, resolves),
      });
    }
  }
  return choices;
}

function sourceName(resolved: ResolvedQuery): string {
  const source = resolved.source;
  if (source.type === "table") return source.relation.displayName;
  if (source.type === "question") return source.name;
  return humanize("rows");
}
