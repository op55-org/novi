import { z } from "zod";
import { identifierSchema, nameSchema } from "./expr.ts";
import { viewPlaceSchema, viewWindowEndSchema } from "./reading.ts";
import { type QueryColumn, resultSetSchema } from "./result.ts";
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
 * `min` and `max` of numbers and times; in a pivot, `only` the sole
 * distinct non-missing number or time, missing otherwise). The query library says which
 * columns each function takes: on a summarized question, a sum only of a
 * column whose values add up (`ResultColumn.additive`).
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
export const viewGroupValueSchema = z.union([
  z.string().max(1_000_000),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type ViewGroupValue = z.infer<typeof viewGroupValueSchema>;

/** How many values a pivot keeps across, each with up to six measures. */
export const VIEW_PIVOT_KEYS = 64;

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
  aggregates: z.array(viewAggregateSchema).min(1).max(6),
  totals: z.strictObject({ row: z.boolean(), columns: z.boolean() }),
  acrossOrder: sortDirectionSchema,
  maxKeys: z.number().int().min(1).max(VIEW_PIVOT_KEYS),
  sort: z.array(viewPivotSortSchema).max(8),
});
export type ViewPivot = z.infer<typeof viewPivotSchema>;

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
  count: (key: number) => `__n${key}`,
  cell: (key: number, measure: number) => `__c${key}_${measure}`,
  total: (measure: number) => `__t${measure}`,
};
