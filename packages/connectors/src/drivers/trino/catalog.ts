import { UnreadableAnswer } from "../../json-rows.ts";
import type { IntrospectedTable, IntrospectOptions } from "../../types.ts";
import { type OwnCatalog, type OwnRows, TableColumns } from "../trino-family/columns.ts";
import { readingCancelled } from "../trino-family/own-rows.ts";

/**
 * A catalog's tables, from its `information_schema`: one schema at a time,
 * the names of its tables in pages, and the columns of a hundred of them at
 * once, which is as many as Trino looks up by name instead of reading the
 * whole catalog (its `optimizer.experimental-max-prefetched-information-schema-prefixes`).
 * Trino cannot begin a schema's names in the middle: each page of names
 * reads the schema's again, so a page of them is long, and nothing but one
 * page is held.
 *
 * A connector that cannot read a table's metadata may leave its columns out
 * of `information_schema` and say no more of it (Iceberg's and Hive's do,
 * and Iceberg's of every table of its metastore that is not Iceberg's): such
 * a table is listed as one that could not be read, not as one without
 * columns.
 *
 * None of these statements reads a table's data.
 */

const NAMES_PER_PAGE = 5000;
const TABLES_PER_PAGE = 100;
/** The most comments held for one schema's tables: past them, tables are listed without theirs. */
const COMMENTS = 20_000;

/** Why a table could not be read, where Trino says nothing of it. */
const SILENCE = "Trino gave no columns for this table. Check that it can be queried in Trino.";

const SCHEMAS = `SELECT schema_name FROM information_schema.schemata
WHERE schema_name <> 'information_schema' AND schema_name >= CAST(? AS varchar)
ORDER BY schema_name`;

/** At most `limit` of the catalog's schemas in order, those whose names hold the text given where `search` is set. */
const schemaChoices = (
  search: boolean,
  limit: number,
): string => `SELECT schema_name FROM information_schema.schemata
WHERE schema_name <> 'information_schema'${search ? " AND STRPOS(LOWER(schema_name), LOWER(CAST(? AS varchar))) > 0" : ""}
ORDER BY schema_name
LIMIT ${limit}`;

const NAMES = `SELECT table_name, table_type FROM information_schema.tables
WHERE table_schema = CAST(? AS varchar) AND table_name > CAST(? AS varchar)
ORDER BY table_name
LIMIT ${NAMES_PER_PAGE}`;

const TABLE_COMMENTS = `SELECT table_name, comment FROM system.metadata.table_comments
WHERE catalog_name = CAST(? AS varchar) AND schema_name = CAST(? AS varchar) AND comment <> ''
LIMIT ${COMMENTS}`;

/** A schema's or a table's name as the catalog lists it: what is listed without one is no list to go by. */
function nameOf(name: string | null | undefined): string {
  if (typeof name !== "string" || name === "") {
    throw new UnreadableAnswer("The catalog lists something without a name.");
  }
  return name;
}

/** The first `limit` of the catalog's schemas whose names hold `search`, whatever its case. */
export async function schemasHolding(
  rows: OwnRows,
  search: string,
  limit: number,
  signal: AbortSignal,
): Promise<string[]> {
  const params = search === "" ? [] : [search];
  const found = await rows(schemaChoices(search !== "", limit), params, signal);
  return found.map(([name]) => nameOf(name));
}

/** The catalog's schemas in order, from `first` on. */
async function schemaNames(
  rows: OwnRows,
  signal: AbortSignal | undefined,
  first: string,
): Promise<string[]> {
  const found = await rows(SCHEMAS, [first], signal);
  return found.map(([name]) => nameOf(name));
}

function kindOf(type: string | null): IntrospectedTable["kind"] {
  if (type === null || !/view/i.test(type)) return "table";
  return /materialized/i.test(type) ? "materialized-view" : "view";
}

/**
 * The comments on a schema's tables. Trino's own catalog holds them, which
 * an account may not be let read, and a catalog may fail to give them:
 * tables are then listed without.
 */
async function commentsOf(
  rows: OwnRows,
  catalog: string,
  schema: string,
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<string, string>> {
  try {
    const found = await rows(TABLE_COMMENTS, [catalog, schema], signal);
    return new Map(found.map(([table, comment]) => [table ?? "", comment ?? ""]));
  } catch (error) {
    if (signal?.aborted) throw error;
    return new Map();
  }
}

/** The tables of `catalog`, a page at a time (`Connection.introspect`). */
export async function* tablesOf(
  own: OwnCatalog,
  catalog: string,
  { schemas: only, after, signal }: IntrospectOptions,
): AsyncGenerator<IntrospectedTable[]> {
  const { rows } = own;
  const columns = new TableColumns(own, SILENCE);
  const chosen = only === undefined || only.length === 0 ? null : new Set(only);
  for (const schema of await schemaNames(rows, signal, after?.schema ?? "")) {
    if (chosen !== null && !chosen.has(schema)) continue;
    let last = after?.schema === schema ? after.name : "";
    let comments: ReadonlyMap<string, string> | undefined;
    for (;;) {
      const names = await rows(NAMES, [schema, last], signal);
      if (names.length > 0) comments ??= await commentsOf(rows, catalog, schema, signal);
      for (let start = 0; start < names.length; start += TABLES_PER_PAGE) {
        if (signal?.aborted) throw readingCancelled();
        const page = names.slice(start, start + TABLES_PER_PAGE).map(
          ([name, type]): IntrospectedTable => ({
            schema,
            name: nameOf(name),
            kind: kindOf(type ?? null),
            description: comments?.get(name ?? "") ?? null,
            // Trino counts a table's rows for one table at a time (`SHOW STATS`), which is not asked for.
            rowEstimate: null,
            columns: [],
            foreignKeys: [],
            partitionKey: [],
            sortKey: [],
            mainTime: null,
          }),
        );
        await columns.read(schema, page, signal);
        yield page;
      }
      if (names.length < NAMES_PER_PAGE) break;
      const end = nameOf(names.at(-1)?.[0]);
      if (end === last) throw new UnreadableAnswer("The catalog lists the same tables again.");
      last = end;
    }
  }
}
