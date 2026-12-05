import type { MetadataProvider, QueryColumn, StructuredQuery } from "@novi/core";
import { outputColumns, type ResolveOptions, resolve } from "./resolve.ts";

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
