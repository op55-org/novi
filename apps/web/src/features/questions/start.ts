import type { TableMetadata } from "@novi/core";
import { startAddress } from "./draft.ts";

/**
 * The address of a new question on a table or a saved question (its
 * search): its first rows, as a table.
 */
export function newQuestionSearch(
  datasourceId: string,
  data: Pick<TableMetadata, "schema" | "name"> | { questionId: string },
): { q: string } {
  return { q: startAddress(datasourceId, data) };
}

/** The tables a person may build questions on: the visible ones they have `query` on. */
export function queryableTables<T extends Pick<TableMetadata, "visible" | "access">>(
  tables: readonly T[],
): T[] {
  return tables.filter((table) => table.visible && table.access.level === "query");
}
