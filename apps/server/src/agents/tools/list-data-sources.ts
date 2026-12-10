import { listDataSourcesInput, listDataSourcesOutput } from "@novi/core";
import { listDatasources } from "../../datasources/datasources.ts";
import { engineTakes } from "../answers.ts";
import { defineTool, refuse } from "../registry.ts";

/** Where the next page starts: the number of data sources before it, as text. */
function offsetOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = /^[0-9]{1,6}$/.test(cursor) ? Number(cursor) : Number.NaN;
  if (!Number.isInteger(offset)) {
    throw refuse(
      "invalid-request",
      "That cursor is not one this tool gave. Start again without it.",
    );
  }
  return offset;
}

/** The data sources the person may use. */
export const listDataSources = defineTool({
  name: "list_data_sources",
  title: "List data sources",
  description:
    "Lists the data sources the person may use, a page at a time: for each, whether they may only see saved questions' answers (`view`) or also run new queries (`query`), whether questions can be built on it, the languages queries may be written in by hand there, and whether such queries may be sent. List a data source's tables with list_tables.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  input: listDataSourcesInput,
  output: listDataSourcesOutput,
  async handler(context, input) {
    const rows = context.results === "rows";
    const limit = input.limit ?? 20;
    const offset = offsetOf(input.cursor);
    // The list is of what the person may use, judged one by one; a cursor counts only those.
    const all = await listDatasources(context.services, context.checker);
    const page = all.slice(offset, offset + limit);
    const dataSources = [];
    for (const source of page) {
      const tables = await context.checker.sourceAccess(source.id);
      dataSources.push({
        id: source.id,
        name: source.name,
        description: rows ? source.description : null,
        engine: source.engineName,
        access:
          tables.level === "query" || source.access.canQuery
            ? ("query" as const)
            : ("view" as const),
        sql: source.access.canWriteNative,
        ...engineTakes(context.services.engines.get(source.engine)),
      });
    }
    const next = offset + limit < all.length ? String(offset + limit) : null;
    return {
      data: { dataSources },
      nextCursor: next,
      note:
        dataSources.length === 0 && next === null
          ? "The person may use no data source, or this token is limited to none they may use."
          : `${dataSources.length} data source${dataSources.length === 1 ? "" : "s"}${next ? "; more follow: pass nextCursor." : "."}`,
    };
  },
});
