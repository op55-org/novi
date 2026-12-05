import type { TableMetadata } from "@novi/core";
import { newQuery } from "@novi/query";
import { draftOf, encodeDraft } from "./draft.ts";

/** The address of a new question on a table (its search): the table's first rows, as a table. */
export function newQuestionSearch(
  datasourceId: string,
  table: Pick<TableMetadata, "schema" | "name">,
): { q: string } {
  return {
    q: encodeDraft(
      draftOf(newQuery(datasourceId, { type: "table", schema: table.schema, table: table.name })),
    ),
  };
}

/** The tables a person may build questions on: the visible ones they have `query` on. */
export function queryableTables(tables: readonly TableMetadata[]): TableMetadata[] {
  return tables.filter((table) => table.visible && table.access.level === "query");
}
