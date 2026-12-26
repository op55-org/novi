import { isTemporal } from "@novi/core";
import type { IntrospectedColumn } from "./types.ts";

/**
 * One part of a table's key: a column by its name, or the columns an
 * expression names (`toYYYYMM(at)`: `at`), in its order.
 */
export type KeyPart = string | readonly string[];

/**
 * The first column among a table's keys that holds dates or dates and
 * times, for a driver whose engine keeps tables by such keys
 * (`IntrospectedTable.mainTime`): a partition key's before a sort key's,
 * since a filter on it leaves whole partitions unread. Null when no key
 * holds one. A part that names several times (`ended - started`) keeps the
 * table by none of them alone, and is passed over. A key whose times the
 * engine stores as numbers or text is not recognized: only an
 * administrator knows that it holds times.
 */
export function timeOfKeys(
  columns: readonly Pick<IntrospectedColumn, "name" | "baseType">[],
  ...keys: readonly (readonly KeyPart[])[]
): string | null {
  const times = new Set(
    columns.filter((column) => isTemporal(column.baseType)).map((column) => column.name),
  );
  for (const part of keys.flat()) {
    const [time, ...others] = new Set([part].flat().filter((name) => times.has(name)));
    if (time !== undefined && others.length === 0) return time;
  }
  return null;
}
