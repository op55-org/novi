import type { TableMetadata } from "@novi/core";
import { type Answer, type Call, ok, partOf, refuse } from "./wire.ts";

/**
 * A data source's tables as the server lists and reads them, for the
 * fakes: what the person may not see is absent, alike whether it exists;
 * lists come a part at a time, by schema and name, and a cursor the server
 * never gave (another list's, a limit over 100) is refused; tables are read
 * with their fields by id and by name, at most 100 in one request.
 */

/** Whether the person may see a table at all, as its access says. */
const seen = (table: TableMetadata) => table.access.level !== "none";

/** The server's order for a list of tables: schema, then name, as bytes compare. */
const byPlace = (a: TableMetadata, b: TableMetadata) => {
  const first =
    (a.schema ?? "") < (b.schema ?? "") ? -1 : (a.schema ?? "") > (b.schema ?? "") ? 1 : 0;
  if (first !== 0) return first;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

/** What a list's row holds: a table without its fields. */
function summary(table: TableMetadata) {
  const { fields: _fields, ...rest } = table;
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
  options: { emptyFirst?: boolean } = {},
): Answer {
  const buildable = call.query?.get("buildable") ?? null;
  if (buildable !== null && buildable !== "true") {
    return refuse(400, "invalid-request", "The request is not valid.");
  }
  const words = call.query?.get("q")?.toLowerCase() ?? "";
  const listed = tables
    .filter(seen)
    .filter((table) => buildable === null || (table.visible && table.access.level === "query"))
    .filter(
      (table) =>
        table.name.toLowerCase().includes(words) || table.displayName.toLowerCase().includes(words),
    )
    .sort(byPlace)
    .map(summary);
  const part = partOf(listed, call.query, buildable === null ? undefined : "buildable", options);
  return part
    ? ok({ tables: part.items, nextCursor: part.nextCursor })
    : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
}

/** The most tables one request reads, as the server's contract says. */
const PER_READ = 100;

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
  const ids = body?.tableIds ?? [];
  const names = body?.tables ?? [];
  if (!Array.isArray(ids) || !Array.isArray(names)) {
    return refuse(400, "invalid-request", "The request is not valid.");
  }
  const total = ids.length + names.length;
  if (total < 1 || total > PER_READ) {
    return refuse(
      400,
      "invalid-request",
      "Ask for between 1 and 100 tables, by id and by name together.",
    );
  }
  const named = (table: TableMetadata) =>
    names.some(
      (name: unknown) =>
        typeof name === "object" &&
        name !== null &&
        (name as { schema?: unknown }).schema === table.schema &&
        (name as { name?: unknown }).name === table.name,
    );
  const found = [
    ...tables.filter((table) => ids.includes(table.id)),
    ...tables.filter((table) => !ids.includes(table.id) && named(table)),
  ];
  return ok({ tables: found.filter(seen) });
}
