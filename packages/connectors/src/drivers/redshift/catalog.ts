import { NoviError } from "@novi/core";
import type pg from "pg";
import { timeOfKeys } from "../../main-time.ts";
import type { IntrospectedColumn, IntrospectedTable } from "../../types.ts";
import { redshiftBaseType, redshiftTemporalStorage, redshiftTypeFromName } from "./types.ts";

/**
 * Redshift's catalog, read without scanning a table. Local tables and views
 * come from `pg_class` and `pg_attribute` on the leader node (their sort
 * keys from `attsortkeyord`, comments, and row estimates from `reltuples`);
 * columns of late-binding views from `PG_GET_LATE_BINDING_VIEW_COLS`;
 * materialized views are told apart by `SVV_MV_INFO`; Spectrum's external
 * tables come from `SVV_EXTERNAL_TABLES` and `SVV_EXTERNAL_COLUMNS`.
 *
 * The leader node runs an old PostgreSQL: no arrays as parameters, no row
 * comparisons, no `LATERAL`, so lists are written as one parameter each and
 * pages continue after a (schema, name) compared column by column.
 * Primary and foreign keys are declared, never enforced, in Redshift.
 */

/** Tables a page of the catalog holds. */
export const PAGE_SIZE = 100;

type Row = Record<string, unknown>;

/** `$from`, `$from + 1`, … for `count` values. */
const placeholders = (from: number, count: number): string =>
  Array.from({ length: count }, (_, index) => `$${from + index}`).join(", ");

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : value === null || value === undefined ? null : String(value);

/** Schemas of Redshift's own, never people's tables. */
const SYSTEM_SCHEMAS = "('information_schema', 'catalog_history')";

/**
 * A backing table of a materialized view (`mv_tbl__<view>__0`), which
 * people read through the view.
 */
const MV_BACKING = /^mv_tbl__.+__\d+$/;

/** The page of local tables and views after `after`, in (schema, name) order. */
function relationsQuery(schemas: readonly string[] | null): string {
  const only = schemas === null ? "" : `AND n.nspname IN (${placeholders(3, schemas.length)})`;
  return `
SELECT c.oid AS oid, n.nspname AS schema, c.relname AS name, c.relkind AS kind,
       obj_description(c.oid, 'pg_class') AS description,
       CASE WHEN c.relkind = 'r' AND c.reltuples > 0 THEN c.reltuples END AS estimate
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'v')
  AND n.nspname NOT LIKE 'pg!_%' ESCAPE '!'
  AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
  AND has_schema_privilege(n.oid, 'USAGE')
  AND has_table_privilege(c.oid, 'SELECT')
  AND (n.nspname > $1 OR (n.nspname = $1 AND c.relname > $2))
  ${only}
ORDER BY n.nspname, c.relname
LIMIT ${PAGE_SIZE}`;
}

const columnsQuery = (count: number) => `
SELECT a.attrelid AS rel, a.attnum AS num, a.attname AS name,
       format_type(a.atttypid, a.atttypmod) AS type, a.atttypid AS type_oid,
       a.attnotnull AS not_null, col_description(a.attrelid, a.attnum) AS description,
       a.attsortkeyord AS sort_order
FROM pg_catalog.pg_attribute a
WHERE a.attrelid IN (${placeholders(1, count)}) AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attrelid, a.attnum`;

const constraintsQuery = (count: number) => `
SELECT con.conrelid AS rel, con.contype AS type, con.conkey AS columns,
       con.confrelid AS ref, con.confkey AS ref_columns
FROM pg_catalog.pg_constraint con
WHERE con.contype IN ('p', 'f') AND con.conrelid IN (${placeholders(1, count)})
ORDER BY con.conname`;

const referencedQuery = (count: number) => `
SELECT a.attrelid AS rel, a.attnum AS num, a.attname AS name, n.nspname AS schema,
       c.relname AS table_name
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE a.attrelid IN (${placeholders(1, count)}) AND a.attnum > 0`;

/** Every late-binding view's columns: their types are known only when the view is read. */
export const LATE_BINDING_COLUMNS = `
SELECT view_schema, view_name, col_name, col_type, col_num
FROM pg_get_late_binding_view_cols() cols(view_schema name, view_name name, col_name name, col_type varchar, col_num int)`;

/** The materialized views the user may see. */
export const MATERIALIZED_VIEWS =
  "SELECT TRIM(schema_name) AS schema, TRIM(name) AS name FROM svv_mv_info";

function externalTablesQuery(schemas: readonly string[] | null): string {
  const only = schemas === null ? "" : `AND schemaname IN (${placeholders(3, schemas.length)})`;
  return `
SELECT TRIM(schemaname) AS schema, TRIM(tablename) AS name, parameters
FROM svv_external_tables
WHERE redshift_database_name = current_database()
  AND (schemaname > $1 OR (schemaname = $1 AND tablename > $2))
  ${only}
ORDER BY schemaname, tablename
LIMIT ${PAGE_SIZE}`;
}

const externalColumnsQuery = (count: number) => `
SELECT TRIM(schemaname) AS schema, TRIM(tablename) AS name, TRIM(columnname) AS column_name,
       external_type AS type, columnnum AS position, part_key, is_nullable
FROM svv_external_columns
WHERE redshift_database_name = current_database() AND (${Array.from({ length: count }, (_, index) => `(schemaname = $${index * 2 + 1} AND tablename = $${index * 2 + 2})`).join(" OR ")})
ORDER BY schemaname, tablename, columnnum`;

/** A page of the catalog: its tables, and where the next page starts (null after the last). */
export interface CatalogPage {
  tables: IntrospectedTable[];
  next: [string, string] | null;
}

/**
 * What one read of the catalog needs once, whatever the page, read on the
 * session of the page that first needs it.
 */
export interface CatalogContext {
  /** Late-binding views' columns, read the first time a page has such a view. */
  lateBinding(client: pg.PoolClient): Promise<Row[]>;
  /** The materialized views the user may see, as `schema\0name`. */
  materialized(client: pg.PoolClient): Promise<ReadonlySet<string>>;
}

/** Runs `work` on a session of the source's pool, given back when `work` settles. */
export type CatalogSession = <T>(work: (client: pg.PoolClient) => Promise<T>) => Promise<T>;

/**
 * The catalog a page at a time: local tables and views, then external
 * tables. A page and everything it needs are read on one session, so a
 * read never waits for a second connection of a pool it holds one of; a
 * failure fails the read rather than leave a table described wrongly.
 */
export async function* readCatalog(
  session: CatalogSession,
  schemas: readonly string[] | null,
  signal?: AbortSignal,
  start?: { schema: string | null; name: string },
): AsyncIterable<IntrospectedTable[]> {
  let late: Row[] | null = null;
  let materialized: ReadonlySet<string> | null = null;
  const context: CatalogContext = {
    lateBinding: async (client) => {
      late ??= (await client.query<Row>(LATE_BINDING_COLUMNS)).rows;
      return late;
    },
    // A user who owns no materialized view, and may not see others' in
    // SVV_MV_INFO, sees them as views.
    materialized: async (client) => {
      if (materialized === null) {
        const rows = (await client.query<Row>(MATERIALIZED_VIEWS)).rows;
        materialized = new Set(rows.map((row) => `${String(row.schema)}\u0000${String(row.name)}`));
      }
      return materialized;
    },
  };
  const phases: ((client: pg.PoolClient, after: [string, string]) => Promise<CatalogPage>)[] = [
    (client, after) => readLocalPage(client, schemas, after, context),
    (client, after) => readExternalPage(client, schemas, after),
  ];
  // Local tables come first, then external ones: a listing that goes on after `start` begins
  // in the phase that listed it, which an external table's schema tells.
  let phase = 0;
  let first: [string, string] = ["", ""];
  if (start !== undefined) {
    const from: [string, string] = [start.schema ?? "", start.name];
    const external = await session(
      async (client) =>
        (
          await client.query(
            "SELECT 1 FROM svv_external_tables WHERE redshift_database_name = current_database() AND schemaname = $1 LIMIT 1",
            [from[0]],
          )
        ).rows.length > 0,
    );
    phase = external ? 1 : 0;
    first = from;
  }
  for (const [index, readPage] of phases.entries()) {
    if (index < phase) continue;
    let after: [string, string] | null = index === phase ? first : ["", ""];
    while (after !== null) {
      if (signal?.aborted) {
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      }
      const from: [string, string] = after;
      const page: CatalogPage = await session((client) => readPage(client, from));
      if (page.tables.length > 0) yield page.tables;
      after = page.next;
    }
  }
}

/** The array PostgreSQL writes as `{1,2}`, as numbers. */
export function parseSmallInts(value: unknown): number[] {
  if (Array.isArray(value)) return value.map(Number);
  const inner = String(value ?? "").replace(/^\{|\}$/g, "");
  return inner === "" ? [] : inner.split(",").map((item) => Number(item.trim()));
}

/** One page of local tables and views after `after`, with their columns and keys. */
export async function readLocalPage(
  client: pg.PoolClient,
  schemas: readonly string[] | null,
  after: [string, string],
  context: CatalogContext,
): Promise<CatalogPage> {
  const params = [after[0], after[1], ...(schemas ?? [])];
  const relations = (await client.query<Row>(relationsQuery(schemas), params)).rows;
  if (relations.length === 0) return { tables: [], next: null };
  const oids = relations.map((row) => Number(row.oid));
  // One after another: a connection answers one statement at a time.
  const columns = await client.query<Row>(columnsQuery(oids.length), oids);
  const constraints = await client.query<Row>(constraintsQuery(oids.length), oids);
  const refs = [
    ...new Set(constraints.rows.filter((row) => row.type === "f").map((row) => Number(row.ref))),
  ];
  const referenced =
    refs.length === 0 ? [] : (await client.query<Row>(referencedQuery(refs.length), refs)).rows;
  const viewsWithoutColumns = relations.some(
    (row) =>
      row.kind === "v" && !columns.rows.some((column) => Number(column.rel) === Number(row.oid)),
  );
  const late = viewsWithoutColumns ? await context.lateBinding(client) : [];
  const materialized = await context.materialized(client);
  const last = relations[relations.length - 1] as Row;
  return {
    tables: assembleLocal({
      relations,
      columns: columns.rows,
      constraints: constraints.rows,
      referenced,
      late,
      materialized,
    }),
    next: relations.length < PAGE_SIZE ? null : [String(last.schema), String(last.name)],
  };
}

/** Rows of the catalog's queries, as Redshift returns them. */
export interface LocalRows {
  relations: Row[];
  columns: Row[];
  constraints: Row[];
  referenced: Row[];
  late: Row[];
  materialized: ReadonlySet<string>;
}

/** The tables of one page, from the rows of the catalog's queries. */
export function assembleLocal(rows: LocalRows): IntrospectedTable[] {
  const byOid = new Map<number, { table: IntrospectedTable; names: Map<number, string> }>();
  const tables: IntrospectedTable[] = [];
  for (const row of rows.relations) {
    const schema = String(row.schema);
    const name = String(row.name);
    if (row.kind === "r" && MV_BACKING.test(name)) continue;
    const estimate =
      row.estimate === null || row.estimate === undefined ? null : Number(row.estimate);
    const table: IntrospectedTable = {
      schema,
      name,
      kind: rows.materialized.has(`${schema}\u0000${name}`)
        ? "materialized-view"
        : row.kind === "v"
          ? "view"
          : "table",
      description: text(row.description),
      rowEstimate: estimate !== null && Number.isFinite(estimate) ? estimate : null,
      columns: [],
      foreignKeys: [],
      partitionKey: [],
      sortKey: [],
      mainTime: null,
    };
    byOid.set(Number(row.oid), { table, names: new Map() });
    tables.push(table);
  }
  const sortOrder: Map<IntrospectedTable, [number, string][]> = new Map();
  for (const row of rows.columns) {
    const entry = byOid.get(Number(row.rel));
    if (entry === undefined) continue;
    const name = String(row.name);
    const oid = Number(row.type_oid);
    entry.names.set(Number(row.num), name);
    entry.table.columns.push(
      column(entry.table, name, String(row.type), {
        baseType: redshiftBaseType(oid),
        temporalStorage: redshiftTemporalStorage(oid),
        nullable: row.not_null !== true,
        description: text(row.description),
      }),
    );
    // Positive in a compound sort key; alternately positive and negative in an interleaved one.
    const order = Math.abs(Number(row.sort_order ?? 0));
    if (order > 0) {
      const list = sortOrder.get(entry.table) ?? [];
      list.push([order, name]);
      sortOrder.set(entry.table, list);
    }
  }
  for (const [table, list] of sortOrder) {
    table.sortKey = list.sort((a, b) => a[0] - b[0]).map(([, name]) => name);
    table.mainTime = timeOfKeys(table.columns, table.sortKey);
  }
  // Late-binding views have no columns in the catalog until they are read.
  for (const { table } of byOid.values()) {
    if (table.kind !== "view" || table.columns.length > 0) continue;
    const own = rows.late
      .filter((row) => row.view_schema === table.schema && row.view_name === table.name)
      .sort((a, b) => Number(a.col_num) - Number(b.col_num));
    for (const row of own) {
      const type = String(row.col_type);
      table.columns.push(
        column(table, String(row.col_name), type, {
          ...redshiftTypeFromName(type),
          nullable: true,
          description: null,
        }),
      );
    }
  }
  const referenced = new Map<string, Row>();
  for (const row of rows.referenced) {
    referenced.set(`${Number(row.rel)}\u0000${Number(row.num)}`, row);
  }
  for (const row of rows.constraints) {
    const entry = byOid.get(Number(row.rel));
    if (entry === undefined) continue;
    const keys = parseSmallInts(row.columns);
    if (row.type === "p") {
      for (const key of keys) {
        const name = entry.names.get(key);
        const found = entry.table.columns.find((candidate) => candidate.name === name);
        // Declared, never enforced: it may hold repeats.
        if (found !== undefined) found.declaredPrimaryKey = true;
      }
      continue;
    }
    const refKeys = parseSmallInts(row.ref_columns);
    if (keys.length !== 1 || refKeys.length !== 1) continue;
    const from = entry.names.get(keys[0] as number);
    const to = referenced.get(`${Number(row.ref)}\u0000${refKeys[0]}`);
    if (from === undefined || to === undefined) continue;
    entry.table.foreignKeys.push({
      column: from,
      references: {
        schema: String(to.schema),
        table: String(to.table_name),
        column: String(to.name),
      },
      enforced: false,
    });
  }
  return tables;
}

function column(
  table: IntrospectedTable,
  name: string,
  databaseType: string,
  rest: Pick<IntrospectedColumn, "baseType" | "temporalStorage" | "nullable" | "description">,
): IntrospectedColumn {
  return {
    name,
    databaseType,
    ...rest,
    primaryKey: false,
    declaredPrimaryKey: false,
    position: table.columns.length,
  };
}

/** One page of Spectrum's external tables after `after`, with their columns. */
export async function readExternalPage(
  client: pg.PoolClient,
  schemas: readonly string[] | null,
  after: [string, string],
): Promise<CatalogPage> {
  const params = [after[0], after[1], ...(schemas ?? [])];
  const tables = (await client.query<Row>(externalTablesQuery(schemas), params)).rows;
  if (tables.length === 0) return { tables: [], next: null };
  const pairs = tables.flatMap((row) => [String(row.schema), String(row.name)]);
  const columns = (await client.query<Row>(externalColumnsQuery(tables.length), pairs)).rows;
  const last = tables[tables.length - 1] as Row;
  return {
    tables: assembleExternal(tables, columns),
    next: tables.length < PAGE_SIZE ? null : [String(last.schema), String(last.name)],
  };
}

/** The rows a table's count is kept in by the Glue or Hive catalog (`numRows`). */
function numRows(parameters: unknown): number | null {
  const match = /"numRows"\s*:\s*"?(\d+)/.exec(String(parameters ?? ""));
  if (match === null) return null;
  const rows = Number(match[1]);
  return Number.isFinite(rows) && rows >= 0 ? rows : null;
}

/** External tables, from the rows of `SVV_EXTERNAL_TABLES` and `SVV_EXTERNAL_COLUMNS`. */
export function assembleExternal(tables: Row[], columns: Row[]): IntrospectedTable[] {
  return tables.map((row) => {
    const schema = String(row.schema);
    const name = String(row.name);
    const table: IntrospectedTable = {
      schema,
      name,
      kind: "external",
      description: null,
      rowEstimate: numRows(row.parameters),
      columns: [],
      foreignKeys: [],
      partitionKey: [],
      sortKey: [],
      mainTime: null,
    };
    const own = columns
      .filter((candidate) => candidate.schema === schema && candidate.name === name)
      .sort((a, b) => Number(a.position) - Number(b.position));
    const partitions: [number, string][] = [];
    for (const entry of own) {
      const type = String(entry.type);
      const columnName = String(entry.column_name);
      table.columns.push(
        column(table, columnName, type, {
          ...redshiftTypeFromName(type),
          nullable: String(entry.is_nullable).toLowerCase() !== "false",
          description: null,
        }),
      );
      const key = Number(entry.part_key ?? 0);
      if (key > 0) partitions.push([key, columnName]);
    }
    table.partitionKey = partitions.sort((a, b) => a[0] - b[0]).map(([, columnName]) => columnName);
    table.mainTime = timeOfKeys(table.columns, table.partitionKey);
    return table;
  });
}
