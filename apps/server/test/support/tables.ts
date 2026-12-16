import { metadataRoutes, TABLES_PER_READ, type TableMetadata, type TableSummary } from "@novi/core";
import type { TestClient } from "./server.ts";

/**
 * A data source's tables as one person reads them through the routes the
 * app reads: the list a part at a time (`table-list`), and their fields a
 * hundred tables at a time (`tables/fields`). Each is read as the client
 * it is given, so what a test asserts with them is what those routes
 * answer that person.
 */

/** Every table of the source the client may see, without fields, by schema and name. */
export async function listedTables(
  client: TestClient,
  datasourceId: string,
): Promise<TableSummary[]> {
  const out: TableSummary[] = [];
  let cursor: string | undefined;
  for (;;) {
    const part = await client.ok(metadataRoutes.tableList, {
      params: { id: datasourceId },
      query: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
    });
    out.push(...part.tables);
    if (part.nextCursor === null) return out;
    cursor = part.nextCursor;
  }
}

/** Every table of the source the client may see, with its fields, by schema and name. */
export async function tablesWithFields(
  client: TestClient,
  datasourceId: string,
): Promise<TableMetadata[]> {
  const listed = await listedTables(client, datasourceId);
  const out: TableMetadata[] = [];
  for (let start = 0; start < listed.length; start += TABLES_PER_READ) {
    const { tables } = await client.ok(metadataRoutes.tableFields, {
      params: { id: datasourceId },
      body: { tableIds: listed.slice(start, start + TABLES_PER_READ).map((table) => table.id) },
    });
    out.push(...tables);
  }
  return out;
}

/** The id of the table of that name the client may see; throws when there is none. */
export async function tableIdOf(
  client: TestClient,
  datasourceId: string,
  name: string,
): Promise<string> {
  const found = (await listedTables(client, datasourceId)).find((table) => table.name === name);
  if (!found) throw new Error(`No table ${name} is listed.`);
  return found.id;
}

/** Read the field an administrator is about to edit. */
export async function readField(client: TestClient, source: string, id: string) {
  const field = (await tablesWithFields(client, source))
    .flatMap((t) => t.fields)
    .find((f) => f.id === id);
  if (!field) throw new Error("There is no such field.");
  return field;
}
