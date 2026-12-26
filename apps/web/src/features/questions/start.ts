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

/**
 * What an address of `/question/new` says the question is for: the
 * dashboard it is built for, which of the dashboard's own questions it
 * changes, and the collection it was started in. Starting over keeps it, so
 * the question stays the dashboard's until the person leaves the builder,
 * and goes where it was started.
 */
export function builtFor(search: Record<string, unknown>): {
  dashboard: string | undefined;
  owned: string | undefined;
  collection: string | undefined;
} {
  const id = (value: unknown) => (typeof value === "string" ? value : undefined);
  return {
    dashboard: id(search.dashboard),
    owned: id(search.owned),
    collection: id(search.collection),
  };
}
