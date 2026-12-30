import type {
  MetadataProvider,
  QueryColumn,
  RelationInfo,
  StructuredQuery,
  TableSource,
} from "@novi/core";
import { outputColumns, type ResolveOptions, resolve } from "./resolve.ts";
import type { ResolvedQuery } from "./resolved.ts";

/**
 * The columns a structured query returns, in order: names, display names,
 * types, what made each (a grouping, an aggregation, neither), whether
 * charts group by it or measure it, its unit or bins, and the field it comes
 * from. Results are matched to these by position.
 */
export function describe(
  query: StructuredQuery,
  metadata: MetadataProvider,
  options?: ResolveOptions,
): QueryColumn[] {
  return outputColumns(resolve(query, metadata, options));
}

/** What the rows a query returns are (`describeRows`). */
export type QueryRows =
  /** In an order: a sort, a summary's groupings, or the order of the step before. */
  | { order: "sorted" }
  /**
   * In no particular order (`ResolvedStage.someRows`): where a limit cuts
   * them, its own or the most a result holds, they are some rows, the ones
   * the engine gave first. `whole` is the table they are rows of where the
   * query reads one table and nothing narrows it (one step, no filter, no
   * join), so the table's row count is what they are some rows of.
   */
  | { order: "none"; whole?: { table: TableSource; relation: RelationInfo } | undefined };

/** What the rows of a resolved query are: in an order, or some rows of more. */
export function rowsOf(resolved: ResolvedQuery): QueryRows {
  const last = resolved.stages.at(-1);
  if (last === undefined || !last.someRows) return { order: "sorted" };
  const of = tableOf(resolved);
  return of === undefined ? { order: "none" } : { order: "none", whole: of };
}

/**
 * Whether a query's answer lists single rows of a table, as opposed to
 * summing some up at any step. `question` resolves a saved question it is
 * built on; what one in SQL lists is not known, so it is not said to.
 */
export function listsRows(
  resolved: ResolvedQuery,
  question: (id: string) => ResolvedQuery | null | undefined,
): boolean {
  if (resolved.stages.some((stage) => stage.grouped)) return false;
  const { source } = resolved;
  if (source.type !== "question") return source.type === "table";
  const read = question(source.questionId);
  return !!read && listsRows(read, question);
}

/**
 * The table every row of a query's answer comes from, where nothing
 * narrows which: one step over a table, with no filter, join, or summary.
 * A limit leaves its rows rows of the table, some of them (`rowsOf`).
 */
function tableOf(
  resolved: ResolvedQuery,
): { table: TableSource; relation: RelationInfo } | undefined {
  const [only, ...later] = resolved.stages;
  const source = resolved.source;
  if (only === undefined || later.length > 0 || source.type !== "table") return undefined;
  if (only.filters.length > 0 || only.joins.length > 0 || only.grouped) return undefined;
  return { table: source.table, relation: source.relation };
}

/**
 * The table a query's answer is, whole: every row of it once, as a table
 * that reads on lists it (one step over a table, with no filter, join,
 * summary, or limit), so the table's row count is the answer's.
 * Undefined for any other query, filtered by its own step, a dashboard's
 * filter, or a drill alike, since each is a filter of its step.
 */
export function wholeTable(
  resolved: ResolvedQuery,
): { table: TableSource; relation: RelationInfo } | undefined {
  if (resolved.stages[0]?.limit !== undefined) return undefined;
  return tableOf(resolved);
}

/** `rowsOf` for a query not yet resolved. */
export function describeRows(
  query: StructuredQuery,
  metadata: MetadataProvider,
  options?: ResolveOptions,
): QueryRows {
  return rowsOf(resolve(query, metadata, options));
}
