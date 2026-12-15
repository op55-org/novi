import type { ColumnInfo, KeyTypes, MetadataProvider } from "@novi/core";
import type { ScopeColumn } from "./resolved.ts";
import type { ScopeEntry } from "./scope.ts";
import { compatible } from "./types.ts";

/** What matters about a key before any display or time conversion. */
export type KeyColumn = Pick<ColumnInfo, "baseType" | "databaseType">;

function classification(column: KeyColumn, types: KeyTypes | undefined) {
  const { baseType, databaseType } = column;
  if (!types) {
    if (["integer", "string", "date", "boolean"].includes(baseType))
      return { group: baseType, text: baseType === "string", identity: undefined };
    return;
  }
  if (!databaseType) return;
  for (const rule of types) {
    if (rule.baseType !== baseType) continue;
    const match = new RegExp(`^(?:${rule.pattern})$`, "i").exec(databaseType);
    if (match)
      return {
        group: rule.group,
        text: !!rule.text,
        identity: rule.identical ? (match[1] ?? match[0]) : undefined,
      };
  }
}

/** How to compare stored columns without rounding, folding text or guessing a type.
 * No comparison means the pair cannot be offered, saved, or followed. */
export function keyMatch(
  a: KeyColumn,
  b: KeyColumn,
  types?: KeyTypes,
): "equal" | "text" | undefined {
  const left = classification(a, types);
  if (!left) return;
  const right = classification(b, types);
  if (
    !right ||
    left.group !== right.group ||
    left.identity !== right.identity ||
    left.text !== right.text
  )
    return;
  return left.text ? "text" : "equal";
}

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
