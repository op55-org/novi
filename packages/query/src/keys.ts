import type { ColumnInfo, KeyTypes, MetadataProvider } from "@novi/core";
import { keyMatch } from "@novi/core";
import type { ScopeColumn } from "./resolved.ts";
import type { ScopeEntry } from "./scope.ts";
import { compatible } from "./types.ts";

export { type KeyColumn, keyMatch } from "@novi/core";

/** The stored column behind a key. A bucket or a bin has lost its original values. */
export function keyField(column: ScopeColumn, metadata: MetadataProvider): ColumnInfo | undefined {
  if (column.read.type === "table") return column.read.info;
  const { description } = column.read;
  const field = column.field;
  if (!field || field.datasourceId !== undefined || description.unit || description.binning) return;
  return metadata
    .table({ schema: field.schema, table: field.table })
    ?.columns.find((info) => info.name === field.column);
}

/** Columns computed by a question compare as expressions. Direct columns
 * from different sources meet as the values transferred to the combiner. */
export function joinFits(left: ScopeEntry, right: ScopeEntry, types?: KeyTypes) {
  if (!left.stored || !right.stored) return compatible(left.baseType, right.baseType);
  return !!keyMatch(
    left.stored,
    right.stored,
    left.field?.datasourceId || right.field?.datasourceId ? undefined : types,
  );
}
