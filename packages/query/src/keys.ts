import type { ColumnInfo, KeyTypes, MetadataProvider, TemporalStorage } from "@novi/core";
import { type KeyColumn, keyClassification, keyMatch } from "@novi/core";
import type { ScopeColumn } from "./resolved.ts";
import type { ScopeEntry } from "./scope.ts";
import { compatible } from "./types.ts";

/** Given for a missing or hidden link without disclosing whether its target exists. */
export const LINK_UNAVAILABLE =
  "This link is unavailable. Ask an administrator to check the data model.";

export { type KeyColumn, keyMatch } from "@novi/core";

/** The stored column behind a key. A bucket or a bin has lost its original values. */
export function keyField(column: ScopeColumn, metadata: MetadataProvider): ColumnInfo | undefined {
  if (column.read.type === "table") return column.read.info;
  const { description } = column.read;
  const field = column.field;
  if (!field || field.datasourceId !== undefined || description.unit || description.binning) return;
  const source = metadata
    .table({ schema: field.schema, table: field.table })
    ?.columns.find((info) => info.name === field.column);
  if (
    source &&
    description.kind === "breakout" &&
    (source.baseType !== description.baseType ||
      keyClassification(source, metadata.keyTypes)?.losesKeyOnGrouping)
  )
    return;
  return source;
}

/** A join needs only the comparison type and a name for a diagnostic. */
export type JoinColumn = KeyColumn & {
  displayName: string;
  temporalStorage?: TemporalStorage | null;
};

/** Identity projections keep their field. Native outputs and materialized
 * inputs have a reported storage type of their own. Absence of both is
 * never evidence that the author chose a conversion. */
export function joinColumn(
  column: ScopeColumn,
  metadata: MetadataProvider,
  combined: boolean,
): JoinColumn | "calculation" {
  const { baseType, displayName } = column;
  const output = column.read.type === "position" ? column.read.description : undefined;
  if (output?.calculated || output?.kind === "aggregation" || output?.unit || output?.binning)
    return "calculation";
  // The first pass over a combined question checks the kinds guaranteed
  // by transfer. The rest resolves again over the actual loaded columns.
  if (combined) return { baseType, displayName, databaseType: null };
  const field = keyField(column, metadata);
  if (field) return field;
  const databaseType = output?.databaseType ?? null;
  if (
    output?.kind === "breakout" &&
    keyClassification({ baseType, databaseType }, metadata.keyTypes)?.losesKeyOnGrouping
  )
    return { baseType, displayName, databaseType: null };
  return { baseType, databaseType, displayName };
}

/** Scope and resolution distinguish an author's calculation from an
 * unknown column. Only the former uses expression compatibility. */
export function joinFits(
  left: Pick<ScopeEntry, "baseType" | "stored">,
  right: Pick<ScopeEntry, "baseType" | "stored">,
  types?: KeyTypes,
) {
  if (left.stored === "calculation" || right.stored === "calculation")
    return compatible(left.baseType, right.baseType);
  return !!(left.stored && right.stored && keyMatch(left.stored, right.stored, types));
}
