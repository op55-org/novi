import { z } from "zod";
import { identifierSchema, nameSchema } from "./expr.ts";
import { viewPlaceSchema, viewWindowEndSchema } from "./reading.ts";
import { type QueryColumn, resultSetSchema } from "./result.ts";
import { textUse } from "./storable.ts";
import { type BaseType, sortDirectionSchema } from "./types.ts";

/**
 * Reading a table on past its row limit, in the database ("Large tables" in
 * the architecture). A **view** is how a person looks at a question's
 * answer: a sort, groups, totals. A **window** is a part of what the view
 * lists: rows or groups, at the top or in an open group, from a place, at
 * most so many. A window is a run of the question with its view, through
 * the pipeline as the person, like any run.
 *
 * A view names columns of the question's result by their names
 * (`ResultColumn.name`) and nothing else: the result as the person running
 * it gets it, so a column hidden from them is not there to name. The query
 * library decides what a question with a view is, and refuses a view whose
 * column the result does not have, or whose type does not sort or group.
 */

/** The version of views this release reads; an unknown version is refused. */
export const TABLE_VIEW_VERSION = 1;

const SORTABLE: ReadonlySet<BaseType> = new Set([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "date",
  "datetime",
]);

/** Whether the database can put a column of the answer in order for a view. */
export function viewSorts(column: Pick<QueryColumn, "baseType" | "name">): boolean {
  return SORTABLE.has(column.baseType) && identifierSchema.safeParse(column.name).success;
}

/**
 * Whether a view may group by a column's values, and so a table its rows,
 * in the database or in the page: one whose values are shown as they are
 * stored. A time groups only where it is already a bucket (`unit`): a
 * time's own values can be finer than the millisecond it is shown to.
 */
export function viewGroups(column: Pick<QueryColumn, "baseType" | "name" | "unit">): boolean {
  if (!viewSorts(column)) return false;
  return column.baseType !== "datetime" || column.unit !== undefined;
}

/** The most levels a view groups its rows by, and so a table's "Group rows by" holds. */
export const VIEW_GROUP_LEVELS = 4;

/** The most rows or groups one window holds; the server also holds it to its row and size limits. */
export const VIEW_WINDOW_MAX_ROWS = 10_000;

/** A column of the question's result, by its name there. */
export const viewColumnSchema = z.string().min(1).max(2048);

/** A sort key of a view: a column of the result, ascending or descending, missing values last. */
export const viewSortSchema = z.strictObject({
  column: viewColumnSchema,
  direction: sortDirectionSchema,
});
export type ViewSort = z.infer<typeof viewSortSchema>;

/**
 * What one level of a view's groups groups by, as a described thing with a
 * kind so that other kinds join this list rather than make a second
 * contract. `value`: each value of a column of the result, as the result
 * shows it (a time to its millisecond, as a click on it selects).
 *
 * Planned kinds, in the words of `time.ts` and `bins.ts`:
 * `{ kind: "bucket", column, unit }` (a time's calendar bucket, one of
 * `TIME_UNITS`, on the run's report zone and week start) and
 * `{ kind: "bin", column, width, origin? }` (a number's bin, as `Binning`).
 */
export const viewGroupingSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("value"), column: viewColumnSchema }),
]);
export type ViewGrouping = z.infer<typeof viewGroupingSchema>;

/** Functions a view's aggregate may apply to a column of the result. */
export const VIEW_AGGREGATE_FUNCTIONS = ["count", "sum", "avg", "min", "max", "only"] as const;
export const viewAggregateFunctionSchema = z.enum(VIEW_AGGREGATE_FUNCTIONS);
export type ViewAggregateFunction = z.infer<typeof viewAggregateFunctionSchema>;

/**
 * What an aggregate computes, over the rows of a group or of the whole
 * answer: how many rows (`rows`), or a function of a column of the result
 * (`count` its values that are not missing; `sum` and `avg` of numbers;
 * `min` and `max` of numbers and times; in a pivot, `only` the one value
 * its records hold, of any type a view sorts, missing where they hold none
 * or several, which a column beside it tells apart, `pivotColumns.several`).
 * The query library says which columns each function takes: on a summarized
 * question, a sum only of a column whose values add up
 * (`ResultColumn.additive`).
 *
 * Planned: `{ kind: "measure", name }`, an aggregation of the question's
 * own by its name (an average, a distinct count), computed again from the
 * rows it was made of, which the server resolves.
 */
export const viewAggregateOfSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("rows") }),
  z.strictObject({
    kind: z.literal("column"),
    function: viewAggregateFunctionSchema,
    column: viewColumnSchema,
  }),
]);
export type ViewAggregateOf = z.infer<typeof viewAggregateOfSchema>;

/** An aggregate of a view, under a name unique among the view's aggregates; answers carry it under that name. */
export const viewAggregateSchema = z.strictObject({
  name: nameSchema,
  of: viewAggregateOfSchema,
});
export type ViewAggregate = z.infer<typeof viewAggregateSchema>;

/** A sort key of a level of groups: a grouping's column, or an aggregate by its name. */
export const viewGroupSortSchema = z.strictObject({
  by: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("grouping"), column: viewColumnSchema }),
    z.strictObject({ kind: z.literal("aggregate"), name: nameSchema }),
  ]),
  direction: sortDirectionSchema,
});
export type ViewGroupSort = z.infer<typeof viewGroupSortSchema>;

/**
 * Groups of the answer's rows, level by level (`by`), each with its
 * aggregates. `sort` orders each level's groups; ties, and groups it says
 * nothing of, go by their groupings, ascending, missing last. A group's
 * rows are in the view's own `sort`.
 */
export const viewGroupsSchema = z.strictObject({
  by: z.array(viewGroupingSchema).min(1).max(VIEW_GROUP_LEVELS),
  aggregates: z.array(viewAggregateSchema).max(16),
  sort: z.array(viewGroupSortSchema).max(8),
});
export type ViewGroups = z.infer<typeof viewGroupsSchema>;

/**
 * A value of a grouping, as the result writes the column's values: numbers
 * and times (epoch milliseconds) as numbers, whole numbers past 2^53 and
 * exact decimals as their digits, text, booleans, and null for missing.
 */
export const viewGroupValueSchema = textUse(
  "source",
  z.union([z.string().max(1_000_000), z.number(), z.boolean(), z.null()]),
);
export type ViewGroupValue = z.infer<typeof viewGroupValueSchema>;

/** How many values a pivot keeps across, each with up to `VIEW_PIVOT_MEASURES` measures. */
export const VIEW_PIVOT_KEYS = 64;

/** How many measures a pivot reads under each value across. */
export const VIEW_PIVOT_MEASURES = 6;

const pivotKeys = z.array(viewGroupValueSchema).max(VIEW_PIVOT_KEYS);

/** A pivot orders by a key down, a cell under a value across, or a total over every value across. */
export const viewPivotSortSchema = z.strictObject({
  by: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("grouping"), column: viewColumnSchema }),
    z.strictObject({ kind: z.literal("cell"), name: nameSchema, across: viewGroupValueSchema }),
    z.strictObject({ kind: z.literal("total"), name: nameSchema }),
  ]),
  direction: sortDirectionSchema,
});
export type ViewPivotSort = z.infer<typeof viewPivotSortSchema>;

/** The keys, measures, totals and order of a pivot. One grouping down for now. */
export const viewPivotSchema = z.strictObject({
  by: z.array(viewGroupingSchema).length(1),
  across: viewGroupingSchema,
  aggregates: z.array(viewAggregateSchema).min(1).max(VIEW_PIVOT_MEASURES),
  totals: z.strictObject({ row: z.boolean(), columns: z.boolean() }),
  acrossOrder: sortDirectionSchema,
  maxKeys: z.number().int().min(1).max(VIEW_PIVOT_KEYS),
  sort: z.array(viewPivotSortSchema).max(8),
});
export type ViewPivot = z.infer<typeof viewPivotSchema>;

/** A reading holds the same headings and totals in every row order. Places still bind the order. */
export function pivotShape({ sort: _sort, ...shape }: ViewPivot) {
  return shape;
}

/** A place ordered by the down key can narrow the input before grouping. */
export function pivotGroupsAll(pivot: ViewPivot, continued: boolean): boolean {
  return !continued || (pivot.sort.length > 0 && pivot.sort[0]?.by.kind !== "grouping");
}

/**
 * How a person looks at a question's answer. `sort` orders the rows (and a
 * group's rows), each key a column of the result; the server makes the
 * order total with the result's key, and a result without one is not read
 * on. `groups` groups them in the database. `totals` are aggregates over
 * every row of the answer, read by a statement of their own when asked for.
 * A pivot orders its groups and asks for its own totals instead.
 */
export const tableViewSchema = z.strictObject({
  version: z.literal(TABLE_VIEW_VERSION),
  sort: z.array(viewSortSchema).max(8),
  groups: viewGroupsSchema.optional(),
  pivot: viewPivotSchema.optional(),
  totals: z.array(viewAggregateSchema).max(32).optional(),
});
export type TableView = z.infer<typeof tableViewSchema>;

const page = {
  after: viewPlaceSchema.nullable(),
  skip: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  limit: z.number().int().min(1).max(VIEW_WINDOW_MAX_ROWS),
};

/**
 * Which part of a view a run reads.
 *
 * - `rows`: rows of the answer, or of the open group `parent` names (its
 *   groupings' values, outermost first).
 * - `groups`: the groups of the level below `parent` (`[]` for the first).
 * - `across`: the pivot keys kept so far (`keys`), continued in their order.
 * - `pivot`: rows of the pivot, under those same keys.
 * - `totals`: the view's totals over every row, for a pivot its counts too.
 *   The keys across for these totals and rows are bound to the reading.
 *
 * A list is read from the top, or from `after` (a place an earlier window
 * of the same reading and list gave), skipping `skip` rows or groups from
 * there: a window after another starts where it ended, with nothing to
 * skip. How many a window may skip is bounded by the server's setting.
 */
export const viewWindowSchema = z.discriminatedUnion("part", [
  z.strictObject({
    part: z.enum(["rows", "groups"]),
    parent: z.array(viewGroupValueSchema).max(VIEW_GROUP_LEVELS),
    ...page,
  }),
  z.strictObject({ part: z.enum(["across", "pivot"]), keys: pivotKeys, ...page }),
  z.strictObject({ part: z.literal("totals"), keys: pivotKeys.optional() }),
]);
export type ViewWindow = z.infer<typeof viewWindowSchema>;

/**
 * A window's answer, as a client puts it together from the window's
 * stream: its `result` and where it leaves its list (`ViewWindowEnd`).
 * The result holds the question's columns for `rows`; for `groups`, the
 * level's grouping (under its column's name) then the view's aggregates by
 * name; for `totals`, one row: how many rows (`__rows`), then the totals by
 * name.
 */
export const viewWindowAnswerSchema = viewWindowEndSchema.extend({ result: resultSetSchema });
export type ViewWindowAnswer = z.infer<typeof viewWindowAnswerSchema>;

/** Stable names in a pivot window. Values across are parameters, never identifiers. */
export const pivotColumns = {
  key: "__key",
  rows: "__rows",
  across: "__across",
  /** Records in the answer, and members of this group down. */
  records: "__records",
  members: "__members",
  /** Whether the non-missing inputs disagree. */
  several: (key: number, measure: number) => `__s${key}_${measure}`,
  /** Records under a heading, whatever their measures: this group's, or beside a totals row every one. */
  count: (key: number) => `__n${key}`,
  cell: (key: number, measure: number) => `__c${key}_${measure}`,
  total: (measure: number) => `__t${measure}`,
};

const NUMBERS: ReadonlySet<BaseType> = new Set(["integer", "float", "decimal"]);

/** Whether an aggregate's function applies to a column of the answer. */
export function viewAggregates(
  fn: ViewAggregateFunction,
  column: Pick<QueryColumn, "baseType" | "name" | "kind" | "additive">,
): boolean {
  if (!identifierSchema.safeParse(column.name).success) return false;
  switch (fn) {
    case "count":
      return true;
    case "sum":
      // A question's own measure totals only where its values add up.
      return (
        NUMBERS.has(column.baseType) && (column.kind !== "aggregation" || column.additive === true)
      );
    case "avg":
      return NUMBERS.has(column.baseType);
    case "only":
      return SORTABLE.has(column.baseType);
    case "min":
    case "max":
      return (
        NUMBERS.has(column.baseType) || column.baseType === "date" || column.baseType === "datetime"
      );
  }
}

/** Names a view may not give its aggregates: those of the window's own columns. */
const OWN = /^__/;

/**
 * What is wrong with a view of an answer with these columns, if anything:
 * every column it names must be one of them, of a type that does what the
 * view asks of it, and its aggregates' names must be its own and unique.
 */
export function viewColumnProblem(view: TableView, columns: readonly QueryColumn[]): string | null {
  const byName = new Map(columns.map((column) => [column.name, column]));
  const missing = (name: string) =>
    `This table has no column “${name}”. Reload the page to see its columns.`;
  for (const key of view.sort) {
    const column = byName.get(key.column);
    if (!column) return missing(key.column);
    if (!viewSorts(column)) return `“${column.displayName}” cannot be sorted in the database.`;
  }
  const aggregates = (list: readonly ViewAggregate[]): string | null => {
    const names = new Set<string>();
    for (const aggregate of list) {
      if (OWN.test(aggregate.name) || names.has(aggregate.name))
        return `The total “${aggregate.name}” is named twice or wrongly.`;
      names.add(aggregate.name);
      if (aggregate.of.kind === "rows") continue;
      const column = byName.get(aggregate.of.column);
      if (!column) return missing(aggregate.of.column);
      if (
        (aggregate.of.function === "only" && !view.pivot) ||
        !viewAggregates(aggregate.of.function, column)
      )
        return `“${column.displayName}” cannot be totalled that way (${aggregate.of.function}).`;
    }
    return null;
  };
  if (view.pivot) {
    const { by, across, aggregates: cells, sort, totals } = view.pivot;
    if (
      view.groups ||
      view.totals ||
      view.sort.length ||
      by.length !== 1 ||
      by[0]?.column === across.column
    )
      return "Choose one column down and a different one across.";
    for (const grouping of [...by, across]) {
      const column = byName.get(grouping.column);
      if (!column) return missing(grouping.column);
      if (!viewSorts(column)) return `“${column.displayName}” cannot group this pivot.`;
    }
    const problem = aggregates(cells);
    if (problem) return problem;
    const named = new Set(cells.map((each) => each.name));
    for (const { by: key } of sort) {
      if (key.kind === "grouping" && key.column !== by[0]?.column) return missing(key.column);
      if (key.kind !== "grouping" && !named.has(key.name)) return missing(key.name);
    }
    if (
      (totals.row || totals.columns) &&
      cells.some(({ of }) => of.kind === "column" && of.function === "only")
    )
      return "Leave totals off when values do not add up.";
  }
  if (view.groups) {
    const levels = new Set<string>();
    for (const grouping of view.groups.by) {
      const column = byName.get(grouping.column);
      if (!column) return missing(grouping.column);
      if (!viewGroups(column))
        return column.baseType === "datetime"
          ? `“${column.displayName}” is a time: group it by a period in the question instead.`
          : `“${column.displayName}” cannot be grouped in the database.`;
      if (levels.has(grouping.column)) return `“${column.displayName}” groups the table twice.`;
      levels.add(grouping.column);
    }
    const problem = aggregates(view.groups.aggregates);
    if (problem) return problem;
    const named = new Set(view.groups.aggregates.map((aggregate) => aggregate.name));
    for (const key of view.groups.sort) {
      if (key.by.kind === "grouping" && !levels.has(key.by.column)) return missing(key.by.column);
      if (key.by.kind === "aggregate" && !named.has(key.by.name)) return missing(key.by.name);
    }
  }
  return aggregates(view.totals ?? []);
}
