import { listTablesInput, listTablesOutput } from "@novi/core";
import { tableList, tableOpenings } from "../../datasources/metadata.ts";
import { defineTool, refuse } from "../registry.ts";

/** A data source's tables the person may see. */
export const listTables = defineTool({
  name: "list_tables",
  title: "List tables",
  description:
    "Lists a data source's tables the person may see, a page at a time, optionally those whose names hold some words: for each, its schema and name, what it is called in Novi, its row estimate, whether it counts as large here, its main time column, and whether the person may run new queries on it and sees all its rows. Describe one with describe_table.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  askForLess: "Ask for fewer with a smaller `limit`.",
  input: listTablesInput,
  output: listTablesOutput,
  async handler(context, input) {
    // One the person may not use answers as one that does not exist.
    if (!(await context.checker.hasAnyDataAccess(input.dataSourceId))) {
      throw refuse(
        "not-found",
        "There is no such data source, or the person this token acts for may not use it. list_data_sources lists those they may.",
      );
    }
    const part = await tableList(context.services, context.checker, input.dataSourceId, {
      q: input.words,
      cursor: input.cursor,
      limit: input.limit ?? 50,
    });
    const openings = await tableOpenings(
      context.services,
      context.checker,
      part.tables.map((table) => table.id),
    );
    const tables = part.tables.map((table) => ({
      id: table.id,
      schema: table.schema,
      name: table.name,
      displayName: table.displayName,
      description: table.description,
      kind: table.kind,
      rowEstimate: table.rowEstimate,
      large: openings.get(table.id)?.large ?? false,
      mainTime: openings.get(table.id)?.mainTime ?? null,
      access: table.access.level === "query" ? ("query" as const) : ("view" as const),
      rowsLimited: table.access.rowsLimited,
    }));
    return {
      data: { tables },
      nextCursor: part.nextCursor,
      note: `${tables.length} table${tables.length === 1 ? "" : "s"}${part.nextCursor ? "; more may follow: pass nextCursor." : "."}`,
    };
  },
});
