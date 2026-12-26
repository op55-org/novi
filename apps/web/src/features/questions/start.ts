import type { DatasourceSummary, TableMetadata } from "@novi/core";
import { takesBuiltQuestions } from "@novi/query";
import { startAddress } from "./draft.ts";

/**
 * Whether the person may build questions on a data source, as the server
 * says: they may query it, and its engine takes questions built.
 */
export function buildsQuestions(
  source: Pick<DatasourceSummary, "access" | "capabilities">,
): boolean {
  return source.access.canQuery && takesBuiltQuestions(source.capabilities);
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
