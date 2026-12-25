import type {
  Expr,
  Fingerprint,
  MetadataProvider,
  NamedExpr,
  Query,
  QueryColumn,
  StructuredQuery,
  TimeUnit,
} from "@novi/core";
import { holdsAtMost, mostBuckets, TIME_UNITS, timeUnitSchema, walkExpr } from "@novi/core";
import type { Calendar } from "./conditions.ts";
import { type Held, isAutomatic } from "./held.ts";
import { originOf } from "./origins.ts";
import { visitStage } from "./required.ts";
import {
  type Binning,
  type ResolvedExpr,
  type ResolvedQuery,
  type ResolvedStage,
  walkResolved,
} from "./resolved.ts";

/**
 * Automatic choices: the unit of a time grouping set to `auto`, and the
 * range a number of bins divides. One rule decides both, from the question
 * and what is already known of the column. No statement is ever run for it.
 *
 * | The column | A time's unit | The range bins divide |
 * | --- | --- | --- |
 * | Is held to a period or a range (`held.ts`) | The finest that gives at most `CHART_POINTS` points over it | That range, within the column's own where it is known |
 * | Is held at one end, and its own range is known | The same, over the period from that end to the range's | The same, from that end to the range's |
 * | Is not held, and its own range is known | The same, over that range | That range |
 * | Neither | `DEFAULT_TIME_UNIT` | No range: the bins are as wide as a sample suggests, and may be more than asked |
 *
 * Bins follow what a question holds their column to only where they are
 * shown and nothing reads them (`Resolver.binning`).
 *
 * A column's range is known only from a profile that read the whole table
 * (`knownRange`). A sample's smallest and largest say nothing of where the
 * column's values end: the first rows an engine gives are often the oldest.
 */

/**
 * The most points an automatic grouping gives a chart. A card half a
 * dashboard wide draws about 400 pixels of time: a hundred bars are four
 * pixels each, gap included, the least that is still seen and pointed at
 * one by one. It also keeps the periods people read by day in days: any
 * quarter has at most 92.
 */
export const CHART_POINTS = 100;

/** The unit of an automatic grouping of a time nothing is known of. */
export const DEFAULT_TIME_UNIT: TimeUnit = "month";

/** A column's smallest and largest value. */
export interface KnownRange {
  min: number;
  max: number;
}

/** The range of a column's values, where its profile read every row; null where a sample is all there is. */
export function knownRange(
  profile: Pick<Fingerprint, "min" | "max" | "complete"> | null | undefined,
): KnownRange | null {
  if (profile?.complete !== true || profile.min === null || profile.max === null) return null;
  return profile.max >= profile.min ? { min: profile.min, max: profile.max } : null;
}

/** What is known of a time's column without asking its data source. */
export interface KnownTimes {
  /** The finest unit its values tell apart: a day for a date, the bucket for a time already put in some. */
  finest: TimeUnit;
  range: KnownRange | null;
  /** Whether the table it comes from is not at hand, whose profile may say its range. */
  unread?: true | undefined;
}

/**
 * The unit an automatic grouping takes: the finest that gives no more than
 * `CHART_POINTS` points over the period the column is held to, or over what
 * is known of it where none holds it (the table above). A relative period
 * is measured by its length, so the unit is the same whenever it is asked.
 */
export function fittingUnit(held: Held, known: KnownTimes, calendar: Calendar): TimeUnit {
  const ladder = TIME_UNITS.slice(TIME_UNITS.indexOf(known.finest));
  const period = periodOf(held, known.range);
  if (period === null && held.lengths.length === 0) {
    return ladder.includes(DEFAULT_TIME_UNIT) ? DEFAULT_TIME_UNIT : known.finest;
  }
  const { timeZone, weekStart } = calendar;
  const fits = (unit: TimeUnit) =>
    held.lengths.some(
      ({ amount, unit: of }) => mostBuckets(amount, of, unit, timeZone) <= CHART_POINTS,
    ) ||
    (period !== null &&
      holdsAtMost(period.from, period.to, CHART_POINTS, unit, timeZone, weekStart));
  return ladder.find(fits) ?? "year";
}

/**
 * Whether `fittingUnit` had at hand all that decides the unit. The server
 * always does. A page may lack a table the person may not see, or the unit
 * a saved question's own automatic grouping takes now; the unit is then a
 * guess, which it never says.
 */
export function isCertain(held: Held, known: KnownTimes): boolean {
  if (held.unread) return false;
  const closed = held.lengths.length > 0 || (held.from !== null && held.to !== null);
  return closed || !known.unread;
}

/** The period a time is held to with both its ends, an open one closed by the column's own range where it is known. */
function periodOf(
  { from, to, lengths }: Held,
  range: KnownRange | null,
): { from: number; to: number } | null {
  if (from !== null && to !== null) return { from, to };
  // A relative period says how long it is by itself, whatever the profile held when it was made.
  if (range === null || lengths.length > 0) return null;
  const period = { from: from ?? range.min, to: to ?? range.max + 1 };
  // An end past every value known tells nothing of how far the column goes on.
  return period.to > period.from ? period : null;
}

/**
 * The range a number of bins divides, by the same rule; `known` is false
 * where all there is is a sample, whose smallest and largest say how far
 * apart values tend to lie and not where they end, so the bins may be more
 * than asked. Null where there is no profile either, unless the filters
 * leave no value.
 */
export function fittingRange(
  held: Pick<Held, "from" | "to">,
  profile: Fingerprint | null | undefined,
): (KnownRange & { known: boolean }) | null {
  const range = knownRange(profile);
  const within = (min: number | null, max: number | null, known: boolean) =>
    min !== null && max !== null && max >= min ? { min, max, known } : null;
  const { from, to } = held;
  const least = profile?.min ?? null;
  const greatest = profile?.max ?? null;
  return (
    (range &&
      within(Math.max(from ?? range.min, range.min), Math.min(to ?? range.max, range.max), true)) ??
    within(from, to, true) ??
    (range && within(range.min, range.max, true)) ??
    within(from ?? least, to ?? greatest, false) ??
    within(least, greatest, false) ??
    // Filters no number meets, and nothing known: there is no row to put in a bin, however wide.
    within(to, from, true)
  );
}

// ---------------------------------------------------------------------------
// What is known of a grouped expression
// ---------------------------------------------------------------------------

/** What is known of a resolved time, in a step that reads `stages`, the steps before it. */
export function knownTimes(
  expr: ResolvedExpr,
  stages: readonly ResolvedStage[],
  metadata: MetadataProvider,
): KnownTimes {
  const profile = profileOf(expr, stages, metadata);
  return {
    finest: finestUnit(expr),
    range: knownRange(profile),
    ...(profile === undefined ? { unread: true } : {}),
  };
}

/** The finest unit a time's values tell apart. */
function finestUnit(expr: ResolvedExpr): TimeUnit {
  if (expr.kind === "custom") return finestUnit(expr.definition);
  if (expr.kind === "call" && expr.fn.name === "time-bucket") {
    // A bucket of a unit that is none is reported where it is; it tells nothing here.
    const own = timeUnitSchema.safeParse(expr.options.unit);
    return own.success ? own.data : "minute";
  }
  const unit =
    expr.kind === "column" && expr.column.read.type === "position"
      ? expr.column.read.description.unit
      : undefined;
  return unit ?? (expr.type === "date" ? "day" : "minute");
}

/**
 * The profile of the table's column an expression is, unchanged or in
 * buckets, through the steps before and a saved question's columns: null
 * where there is none, undefined where the table is not at hand.
 */
export function profileOf(
  expr: ResolvedExpr,
  stages: readonly ResolvedStage[],
  metadata: MetadataProvider,
): Fingerprint | null | undefined {
  if (expr.kind === "custom") return profileOf(expr.definition, stages, metadata);
  if (expr.kind === "call") {
    const [arg] = expr.args;
    return expr.fn.name === "time-bucket" && arg ? profileOf(arg, stages, metadata) : null;
  }
  if (expr.kind !== "column") return null;
  const { read, from, field } = expr.column;
  if (read.type === "table") return read.info.fingerprint;
  const before = stages.at(-1);
  if (from.kind === "source" && before) {
    const output = before.outputs[read.index];
    return output ? profileOf(output.expr, stages.slice(0, -1), metadata) : null;
  }
  // A saved question's column that is a field of a table has that field's profile, but not once binned.
  if (!field || read.description.binning) return null;
  const tables =
    field.datasourceId === undefined ? metadata : metadata.source?.(field.datasourceId);
  const table = tables?.table({ schema: field.schema, table: field.table });
  if (table === undefined) return undefined;
  return table.columns.find((info) => info.name === field.column)?.fingerprint ?? null;
}

// ---------------------------------------------------------------------------
// The unit taken, in a question and its answer
// ---------------------------------------------------------------------------

/** The unit an automatic grouping takes; undefined for a grouping that names its own, or none. */
export function automaticUnit(expr: ResolvedExpr): TimeUnit | undefined {
  return expr.kind === "call" && expr.automatic ? (expr.options.unit as TimeUnit) : undefined;
}

/**
 * Whether a query leaves something of its columns to Novi: the unit of a
 * grouping by time, or the width of a number of bins. What it comes to
 * follows what its reader may know of the data, so it differs from one
 * reader to another, and is worked out for each.
 */
export function leavesChoices(query: Query): boolean {
  if (query.type !== "structured") return false;
  let leaves = false;
  const look = ({ expr }: NamedExpr) =>
    walkExpr(expr, (each) => {
      if (isAutomatic(each) || isNumberOfBins(each)) leaves = true;
    });
  for (const { custom, breakouts, aggregations } of query.stages) {
    for (const named of [custom, breakouts, aggregations]) named?.forEach(look);
  }
  return leaves;
}

/** Whether a query asks for a number of bins anywhere, a filter included: they need a width. */
export function asksForBins(query: Query): boolean {
  if (query.type !== "structured") return false;
  let asks = false;
  for (const stage of query.stages)
    visitStage(stage, (expr) => {
      if (isNumberOfBins(expr)) asks = true;
    });
  return asks;
}

const isNumberOfBins = (expr: Expr): boolean =>
  expr.type === "call" &&
  expr.fn === "bin" &&
  expr.options?.count !== undefined &&
  expr.options.width === undefined;

/**
 * A question's columns with what `described` says was chosen for them: each
 * one's unit, bins, and what follows from them, its name for people and its
 * type. `described` holds the same question's columns as another resolving
 * of it gives them; a column it lacks says nothing chosen.
 */
export function withChoices(
  columns: readonly QueryColumn[],
  described: readonly QueryColumn[],
): QueryColumn[] {
  return columns.map(({ unit: _u, binning: _b, ...column }) => {
    const as = described.find(({ name }) => name === column.name);
    if (as === undefined) return column;
    const { displayName, baseType, unit, binning } = as;
    return {
      ...column,
      displayName,
      baseType,
      ...(unit ? { unit } : {}),
      ...(binning ? { binning } : {}),
    };
  });
}

/** A grouping's place in a question. */
export interface GroupingPlace {
  stage: number;
  index: number;
}

/** A resolved question with its groupings changed as `change` says; itself where that changes none. */
function withGroupings(
  resolved: ResolvedQuery,
  change: (expr: Expr, grouping: ResolvedExpr, place: GroupingPlace) => Expr,
): StructuredQuery {
  const { query } = resolved;
  let changed = false;
  const stages = query.stages.map((stage, s) => {
    const breakouts = stage.breakouts?.map((named, index) => {
      const grouping = resolved.stages[s]?.breakouts[index]?.expr;
      const expr = grouping ? change(named.expr, grouping, { stage: s, index }) : named.expr;
      if (expr === named.expr) return named;
      changed = true;
      return { ...named, expr };
    });
    return breakouts ? { ...stage, breakouts } : stage;
  });
  return changed ? { ...query, stages } : query;
}

/**
 * The question with each automatic grouping given the unit it takes, by
 * `unitAt` where that says one: what a run compiles, so its statement, its
 * columns, and all that reads them hold units alone.
 */
export const withUnitsTaken = (
  resolved: ResolvedQuery,
  unitAt: (place: GroupingPlace) => TimeUnit | undefined = () => undefined,
): StructuredQuery =>
  withGroupings(resolved, (expr, grouping, place) => {
    const unit = automaticUnit(grouping);
    return unit !== undefined && expr.type === "call"
      ? { ...expr, options: { ...expr.options, unit: unitAt(place) ?? unit } }
      : expr;
  });

/**
 * The question with each grouping in a number of bins given the width they
 * come to: for a run that cuts them where the table's column is no longer
 * at hand, over rows read from several data sources.
 */
export const withBinsTaken = (resolved: ResolvedQuery): StructuredQuery =>
  withGroupings(resolved, (expr, grouping) => {
    const binning = grouping.kind === "call" ? grouping.binning : undefined;
    return binning && expr.type === "call"
      ? { ...expr, options: { width: binning.width, origin: binning.origin } }
      : expr;
  });

/**
 * Every unit and every bins' width and origin Novi chose in a question, in
 * its groupings, conditions, and formulas alike, in the order they are
 * written. Two resolvings of a question that choose the same group and
 * select the same.
 */
export function choicesTaken(resolved: ResolvedQuery): (TimeUnit | Binning)[] {
  const taken: (TimeUnit | Binning)[] = [];
  const look = (expr: ResolvedExpr) =>
    walkResolved(expr, (each) => {
      const unit = automaticUnit(each);
      if (unit !== undefined) taken.push(unit);
      if (each.kind === "call" && each.binning && each.options.count !== undefined)
        taken.push(each.binning);
    });
  for (const { joins, custom, filters, breakouts, aggregations, orderBy } of resolved.stages) {
    for (const { on } of joins) look(on);
    for (const { expr } of custom) look(expr);
    filters.forEach(look);
    for (const { expr } of [...breakouts, ...aggregations, ...orderBy]) look(expr);
  }
  return taken;
}

/**
 * The units an answer's columns say its automatic groupings took, by where
 * each grouping is. `answer` holds the columns of an answer to this very
 * question. A grouping no column of the answer comes from has none.
 */
export function unitsTaken(
  resolved: ResolvedQuery,
  answer: readonly Pick<QueryColumn, "name" | "unit">[] | undefined,
): (place: GroupingPlace) => TimeUnit | undefined {
  const taken = new Map<string, TimeUnit>();
  const last = resolved.stages.length - 1;
  resolved.stages[last]?.outputs.forEach((output, position) => {
    const unit = answer?.find((column) => column.name === output.name)?.unit;
    const origin = unit && originOf(resolved, last, position);
    if (unit && origin && origin.kind === "breakout") {
      taken.set(`${origin.stage}:${origin.index}`, unit);
    }
  });
  return ({ stage, index }) => taken.get(`${stage}:${index}`);
}
