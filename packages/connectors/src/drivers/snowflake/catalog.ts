import { NoviError } from "@novi/core";
import type {
  IntrospectedColumn,
  IntrospectedTable,
  IntrospectOptions,
  SqlParam,
} from "../../types.ts";
import { catalogTypeName, snowflakeBaseType, snowflakeTemporalStorage } from "./types.ts";

/**
 * A database's catalog, from its `INFORMATION_SCHEMA`
 * (docs.snowflake.com/en/sql-reference/info-schema) and, for the columns of
 * its keys, which that schema does not hold, from `SHOW PRIMARY KEYS` and
 * `SHOW IMPORTED KEYS`. The views need a running warehouse, and refuse a
 * query whose filters are not selective enough: each reads one schema, and a
 * page of its tables. The `SHOW` commands run without a warehouse, once for
 * each schema.
 */

/** A row of Novi's own statements: values by column name, as the API writes them. */
export type CatalogRow = Readonly<Record<string, string | null>>;
/** Runs one statement of Novi's own and gives all its rows. */
export type Ask = (text: string, params?: readonly SqlParam[]) => Promise<CatalogRow[]>;

const PAGE_SIZE = 100;
/** `SHOW` gives at most this many rows, and says nothing of those it leaves out. */
export const SHOWN_ROWS = 10_000;
const INFORMATION_SCHEMA = "INFORMATION_SCHEMA";

/** A name as SQL text, exactly as the catalog holds it. */
export const quotedName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const SCHEMAS = `SELECT SCHEMA_NAME AS "name"
FROM INFORMATION_SCHEMA.SCHEMATA
WHERE SCHEMA_NAME >= CAST(? AS VARCHAR)
ORDER BY SCHEMA_NAME`;

const TABLES = `SELECT TABLE_NAME AS "name", TABLE_TYPE AS "type", COMMENT AS "comment",
  ROW_COUNT AS "rows", CLUSTERING_KEY AS "clustering", IS_HYBRID AS "hybrid"
FROM INFORMATION_SCHEMA.TABLES
WHERE TABLE_SCHEMA = CAST(? AS VARCHAR) AND TABLE_NAME > CAST(? AS VARCHAR)
ORDER BY TABLE_NAME
LIMIT ${PAGE_SIZE}`;

const COLUMNS = `SELECT TABLE_NAME AS "table", COLUMN_NAME AS "name", DATA_TYPE AS "type",
  IS_NULLABLE AS "nullable", COMMENT AS "comment", CHARACTER_MAXIMUM_LENGTH AS "characters",
  NUMERIC_PRECISION AS "precision", NUMERIC_SCALE AS "scale", DATETIME_PRECISION AS "fraction",
  COLLATION_NAME AS "collation"
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = CAST(? AS VARCHAR)
  AND TABLE_NAME >= CAST(? AS VARCHAR) AND TABLE_NAME <= CAST(? AS VARCHAR)
ORDER BY TABLE_NAME, ORDINAL_POSITION`;

/** The keys a schema's tables declare, by table. */
interface Keys {
  primary: Map<string, Set<string>>;
  foreign: Map<string, { column: string; schema: string; table: string; references: string }[]>;
}

/** The tables of `database`, a page of a schema at a time, in order of schema and then name. */
export async function* listTables(
  ask: Ask,
  database: string,
  options: Pick<IntrospectOptions, "schemas" | "after">,
): AsyncIterable<IntrospectedTable[]> {
  const { after } = options;
  const wanted = options.schemas === undefined ? null : new Set(options.schemas);
  const schemas = (await ask(SCHEMAS, [after?.schema ?? ""]))
    .map((row) => row.name ?? "")
    .filter((name) => name !== "" && name !== INFORMATION_SCHEMA);
  for (const schema of schemas) {
    if (wanted !== null && !wanted.has(schema)) continue;
    let last = schema === after?.schema ? after.name : "";
    let keys: Keys | null = null;
    for (;;) {
      const listed = await ask(TABLES, [schema, last]);
      const first = listed[0]?.name;
      const end = listed[listed.length - 1]?.name;
      if (typeof first !== "string" || typeof end !== "string") break;
      const columns = await ask(COLUMNS, [schema, first, end]);
      keys ??= await declaredKeys(ask, database, schema);
      yield pageOf(schema, listed, columns, keys);
      if (listed.length < PAGE_SIZE) break;
      last = end;
    }
  }
}

function pageOf(
  schema: string,
  listed: readonly CatalogRow[],
  columns: readonly CatalogRow[],
  keys: Keys,
): IntrospectedTable[] {
  const byTable = new Map<string, CatalogRow[]>();
  for (const column of columns) {
    const table = column.table ?? "";
    const own = byTable.get(table);
    if (own === undefined) byTable.set(table, [column]);
    else own.push(column);
  }
  return listed.map((row) => {
    const name = row.name ?? "";
    // Hybrid tables enforce the keys they declare; no other kind does.
    const enforced = row.hybrid === "YES";
    const primary = keys.primary.get(name);
    const own = (byTable.get(name) ?? []).map((column, position) =>
      columnOf(column, position, primary?.has(column.name ?? "") === true, enforced),
    );
    const count = Number(row.rows);
    return {
      schema,
      name,
      kind: kindOf(row.type ?? ""),
      description: textOr(row.comment),
      rowEstimate: textOr(row.rows) !== null && Number.isFinite(count) ? count : null,
      columns: own,
      foreignKeys: (keys.foreign.get(name) ?? []).map((key) => ({
        column: key.column,
        references: { schema: key.schema, table: key.table, column: key.references },
        enforced,
      })),
      // Snowflake divides every table into micro-partitions by itself, by no column of the table.
      partitionKey: [],
      sortKey: clusteredBy(row.clustering ?? null, new Set(own.map((column) => column.name))),
    };
  });
}

/** Text that says something; Snowflake keeps an empty comment as one. */
const textOr = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value === "" ? null : value;

function kindOf(type: string): IntrospectedTable["kind"] {
  switch (type) {
    case "VIEW":
      return "view";
    case "MATERIALIZED VIEW":
      return "materialized-view";
    case "EXTERNAL TABLE":
      return "external";
    default:
      return "table";
  }
}

function columnOf(
  row: CatalogRow,
  position: number,
  key: boolean,
  enforced: boolean,
): IntrospectedColumn {
  const databaseType = catalogTypeName({
    dataType: row.type ?? "",
    characters: row.characters ?? null,
    precision: row.precision ?? null,
    scale: row.scale ?? null,
    fraction: row.fraction ?? null,
    collation: row.collation ?? null,
  });
  return {
    name: row.name ?? "",
    databaseType,
    baseType: snowflakeBaseType(databaseType),
    temporalStorage: snowflakeTemporalStorage(databaseType),
    nullable: row.nullable !== "NO",
    primaryKey: key && enforced,
    declaredPrimaryKey: key && !enforced,
    position,
    description: textOr(row.comment),
  };
}

/**
 * The columns a clustering key (`LINEAR(region, TO_DATE(at))`) begins with:
 * those before the first expression, since a table clustered by an
 * expression of a column is not kept in the column's own order.
 */
export function clusteredBy(key: string | null, columns: ReadonlySet<string>): string[] {
  const inside = /^\s*(?:LINEAR\s*)?\((.*)\)\s*$/is.exec(key ?? "")?.[1];
  if (inside === undefined) return [];
  const found: string[] = [];
  // A name, quoted or not, up to the comma after it or the end.
  const next = /\s*(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*))\s*(?:,|$)/y;
  while (next.lastIndex < inside.length) {
    const match = next.exec(inside);
    if (match === null) break;
    const name = match[1]?.replaceAll('""', '"') ?? match[2]?.toUpperCase() ?? "";
    if (!columns.has(name)) break;
    found.push(name);
  }
  return found;
}

/**
 * The keys the tables of `schema` declare. A schema with more than
 * `SHOWN_ROWS` columns in its keys is listed without them: which were left
 * out is not said, and a table must not be shown with part of its key. What
 * the role may not ask for is left out too. The columns `SHOW IMPORTED
 * KEYS` gives have no page of their own in the documentation: a row without
 * them names no key.
 */
async function declaredKeys(ask: Ask, database: string, schema: string): Promise<Keys> {
  const shown = async (what: "PRIMARY" | "IMPORTED"): Promise<CatalogRow[]> => {
    try {
      const rows = await ask(`SHOW ${what} KEYS IN SCHEMA ${quotedName(schema)}`);
      return rows.length < SHOWN_ROWS ? rows : [];
    } catch (error) {
      // Refused: the tables are listed all the same. Anything else ends the listing.
      if (error instanceof NoviError && error.code === "query-failed") return [];
      throw error;
    }
  };
  const keys: Keys = { primary: new Map(), foreign: new Map() };
  for (const row of await shown("PRIMARY")) {
    const { table_name: table, column_name: column } = row;
    if (!table || !column) continue;
    const columns = keys.primary.get(table);
    if (columns === undefined) keys.primary.set(table, new Set([column]));
    else columns.add(column);
  }
  for (const row of await shown("IMPORTED")) {
    const { fk_table_name: table, fk_column_name: column } = row;
    const { pk_schema_name: toSchema, pk_table_name: toTable, pk_column_name: toColumn } = row;
    if (!table || !column || !toSchema || !toTable || !toColumn) continue;
    // A table of another database is not one of this data source's.
    if (row.pk_database_name !== undefined && row.pk_database_name !== database) continue;
    const key = { column, schema: toSchema, table: toTable, references: toColumn };
    const own = keys.foreign.get(table);
    if (own === undefined) keys.foreign.set(table, [key]);
    else own.push(key);
  }
  return keys;
}
