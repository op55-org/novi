import type { DatasourceSummary, TableMetadata } from "@novi/core";
import { startAddress } from "./draft.ts";

/**
 * Whether the person may build questions on a data source, as the server
 * says: they may query it, and its engine builds questions (an engine with
 * no SQL of its own takes only questions written by hand).
 */
export function buildsQuestions(
  source: Pick<DatasourceSummary, "access" | "capabilities">,
): boolean {
  return source.access.canQuery && source.capabilities?.structured === true;
}

/**
 * The address of a new question on a table or a saved question (its
 * search): its first rows, as a table, or of a large table those of a
 * recent period.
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
