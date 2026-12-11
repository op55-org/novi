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
  const source = resolved.source;
  const narrowed =
    resolved.stages.length !== 1 ||
    last.filters.length > 0 ||
    last.joins.length > 0 ||
    last.grouped;
  return narrowed || source.type !== "table"
    ? { order: "none" }
    : { order: "none", whole: { table: source.table, relation: source.relation } };
}

/** `rowsOf` for a query not yet resolved. */
export function describeRows(
  query: StructuredQuery,
  metadata: MetadataProvider,
  options?: ResolveOptions,
): QueryRows {
  return rowsOf(resolve(query, metadata, options));
}
