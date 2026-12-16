import type { ColumnInfo, KeyTypes } from "./metadata.ts";

/** What matters about a key before any display or time conversion. */
export type KeyColumn = Pick<ColumnInfo, "baseType" | "databaseType" | "exactGrouping">;

/** The first declared comparison group for a stored type. */
export function keyClassification(column: KeyColumn, types: KeyTypes | undefined) {
  const { baseType, databaseType } = column;
  if (!types) {
    if (["integer", "string", "date", "boolean"].includes(baseType))
      return {
        losesKeyOnGrouping: baseType === "string" && !column.exactGrouping,
        keepsKeyOnTransfer: false,
        timeChecks: undefined,
        group: baseType,
        text: baseType === "string",
        identity: undefined,
      };
    return;
  }
  if (!databaseType) return;
  for (const rule of types) {
    if (rule.baseType !== baseType) continue;
    const match = new RegExp(`^(?:${rule.pattern})$`, "i").exec(databaseType);
    if (match)
      return {
        group: rule.group,
        losesKeyOnGrouping:
          rule.losesKeyOnGrouping === "collation" ? !column.exactGrouping : rule.losesKeyOnGrouping,
        keepsKeyOnTransfer: rule.keepsKeyOnTransfer,
        timeChecks: rule.timeChecks,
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
  const left = keyClassification(a, types);
  if (!left) return;
  const right = keyClassification(b, types);
  if (
    !right ||
    left.group !== right.group ||
    left.identity !== right.identity ||
    left.text !== right.text
  )
    return;
  return left.text ? "text" : "equal";
}
