import type { TableMetadata } from "@novi/core";
import { startAddress } from "./draft.ts";

/** The address of a new question on a table (its search): the table's first rows, as a table. */
export function newQuestionSearch(
  datasourceId: string,
  table: Pick<TableMetadata, "schema" | "name">,
): { q: string } {
  return { q: startAddress(datasourceId, table) };
}

/** The tables a person may build questions on: the visible ones they have `query` on. */
export function queryableTables<T extends Pick<TableMetadata, "visible" | "access">>(
  tables: readonly T[],
): T[] {
  return tables.filter((table) => table.visible && table.access.level === "query");
}
