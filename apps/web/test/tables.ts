import { metadataRoutes, type TableMetadata } from "@novi/core";
import { type Answer, type Call, listScope, ok, type PartOptions, partOf, refuse } from "./wire.ts";

/**
 * A data source's tables as the server lists and reads them, for the
 * fakes: what the person may not see is absent, alike whether it exists;
 * lists come a part at a time, by schema and name, and a cursor the server
 * never gave (another list's, a limit over 100) is refused; tables are read
 * with their fields by id and by name, at most 100 in one request.
 */

/** Whether the person may see a table at all, as its access says. */
const seen = (table: TableMetadata) => table.active && table.access.level !== "none";

/** The server's order for a list of tables: schema, then name, as bytes compare. */
const byPlace = (a: TableMetadata, b: TableMetadata) => {
  const first =
    (a.schema ?? "") < (b.schema ?? "") ? -1 : (a.schema ?? "") > (b.schema ?? "") ? 1 : 0;
  if (first !== 0) return first;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

/** What a list's row holds: a table without its fields. */
function summary(table: TableMetadata) {
  const { fields: _fields, accessKey: _accessKey, ...rest } = table;
  return rest;
}

/**
 * `GET /datasources/:id/table-list`: the tables the person may see whose
 * name or display name holds the words; with `buildable=true`, those shown
 * in the data model that the person may build on. `emptyFirst` answers a
 * first part that holds none with more to come, as when the server judged a
 * batch the person may see none of.
 */
export function tableListAnswer(
  tables: readonly TableMetadata[],
  call: Call,
  options: PartOptions = {},
): Answer {
  const parsed = metadataRoutes.tableList.query?.safeParse(Object.fromEntries(call.query ?? []));
  if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
  const { buildable, q, schema, name, ignoreCase } = parsed.data;
  const folded = (word: string) =>
    ignoreCase ? word.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : word;
  const words = q?.toLowerCase() ?? "";
  const listed = tables
    .filter(seen)
    .filter(
      (table) =>
        schema === undefined || (table.schema !== null && folded(table.schema) === folded(schema)),
    )
    .filter((table) => name === undefined || folded(table.name) === folded(name))
    .filter((table) => !buildable || (table.visible && table.access.level === "query"))
    .filter(
      (table) =>
        table.name.toLowerCase().includes(words) || table.displayName.toLowerCase().includes(words),
    )
    .sort(byPlace)
    .map(summary);
  const part = partOf(
    listed,
    call.query,
    listScope(call.path || tables[0]?.datasourceId || "", call.query),
    options,
  );
  return part
    ? ok({ tables: part.items, nextCursor: part.nextCursor })
    : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
}

/**
 * `POST /datasources/:id/tables/fields`: the tables asked for by id and by
 * schema and name that the person may see, hidden ones included (a
 * question may read them), with their fields; what is not there for them
 * is absent. Between 1 and 100 tables are asked for, or it is refused.
 */
export function tableFieldsAnswer(
  tables: readonly TableMetadata[],
  body: Record<string, unknown> | undefined,
): Answer {
  const parsed = metadataRoutes.tableFields.body?.safeParse(body);
  if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
  const { tableIds: ids = [], tables: names = [] } = parsed.data;
  const named = (table: TableMetadata) =>
    names.some((name) => name.schema === table.schema && name.name === table.name);
  const found = [
    ...tables.filter((table) => ids.includes(table.id)),
    ...tables.filter((table) => !ids.includes(table.id) && named(table)),
  ];
  return ok({ tables: found.filter(seen) });
}
