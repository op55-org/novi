import { isTemporal } from "@novi/core";
import type { IntrospectedColumn } from "./types.ts";

/**
 * The first column among a table's keys that holds dates or dates and
 * times, for a driver whose engine keeps tables by such keys
 * (`IntrospectedTable.mainTime`): a partition key's before a sort key's,
 * since a filter on it leaves whole partitions unread. Null when no key
 * holds one. A key whose times the engine stores as numbers or text is not
 * recognized: only an administrator knows that it holds times.
 */
export function timeOfKeys(
  columns: readonly Pick<IntrospectedColumn, "name" | "baseType">[],
  ...keys: readonly (readonly string[])[]
): string | null {
  const times = new Set(
    columns.filter((column) => isTemporal(column.baseType)).map((column) => column.name),
  );
  return keys.flat().find((name) => times.has(name)) ?? null;
}
