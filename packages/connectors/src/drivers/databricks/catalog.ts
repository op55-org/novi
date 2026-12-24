import { identifierSchema, NoviError } from "@novi/core";
import { unavailable } from "../../errors.ts";
import type { IntrospectedTable, IntrospectOptions, SqlParam } from "../../types.ts";
import { databricksBaseType, databricksTemporalStorage, databricksType } from "./types.ts";

/**
 * The tables of Unity Catalog, from `system.information_schema`, which
 * holds every catalog's and shows an account only what it may see
 * ("Information schema"). A `LIMIT` saves the warehouse nothing there and a
 * filter on the catalog and schema does (the page's notes), so each
 * statement names the schemas it reads: their tables' names first, then
 * the columns and keys of some tables at a time. Tables outside Unity
 * Catalog (`hive_metastore`) are not in it.
 */

/** Rows of a statement of Novi's own, and whether the service cut them. */
export interface CatalogRows {
  rows: (string | null)[][];
  truncated: boolean;
}

/** Runs one statement of Novi's own over the information schema. */
export type AskCatalog = (
  text: string,
  params: readonly SqlParam[],
  signal: AbortSignal | undefined,
) => Promise<CatalogRows>;

/** Schemas whose tables' names are asked for at once. */
const SCHEMAS_AT_ONCE = 40;
/** Tables whose columns and keys are asked for at once. */
const TABLES_AT_ONCE = 500;

/** Catalogs left out unless they are asked for: the account's own records, and Databricks' examples. */
const NOT_LISTED = ["system", "samples"];

interface SchemaName {
  catalog: string;
  schema: string;
}

interface TableName extends SchemaName {
  name: string;
}

const KINDS: Readonly<Record<string, IntrospectedTable["kind"]>> = {
  VIEW: "view",
  MATERIALIZED_VIEW: "materialized-view",
  FOREIGN: "external",
  EXTERNAL: "external",
};

/** Text in the order the engine sorts it by default, by its bytes. */
const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const bySchema = (a: SchemaName, b: SchemaName): number =>
  byBytes(a.catalog, b.catalog) || byBytes(a.schema, b.schema);

/** A schema as Novi names it: its catalog and itself (`NativeSyntax.catalogs`). No name of the two holds a dot ("Names"). */
const joined = ({ catalog, schema }: SchemaName): string => `${catalog}.${schema}`;

/** Whether the two names together are one Novi's queries can hold, which hold a schema's as one. */
const nameable = (name: SchemaName): boolean => identifierSchema.safeParse(joined(name)).success;

/** The catalog and schema of a name Novi was given; undefined where it does not have both. */
function apart(name: string): SchemaName | undefined {
  const dot = name.indexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  return { catalog: name.slice(0, dot), schema: name.slice(dot + 1) };
}

/** Collects a statement's values, giving each its placeholder. */
class Values {
  readonly params: SqlParam[] = [];
  add = (value: string): string => {
    this.params.push(value);
    return `:p${this.params.length}`;
  };
  list(values: readonly string[]): string {
    return values.map(this.add).join(", ");
  }
}

/**
 * Lists the tables of `catalogs` (every one but `NOT_LISTED` where none is
 * named), or of `options.schemas`, a page at a time in order of schema and
 * name, from after `options.after`.
 */
export async function* listTables(
  ask: AskCatalog,
  catalogs: readonly string[],
  options: IntrospectOptions,
): AsyncGenerator<IntrospectedTable[]> {
  const { signal } = options;
  const after = options.after?.schema == null ? undefined : apart(options.after.schema);
  const schemas = (await schemasOf(ask, catalogs, options)).filter(
    (each) => after === undefined || bySchema(each, after) >= 0,
  );
  for (let at = 0; at < schemas.length; ) {
    // Schemas of one catalog, so that the filter names it.
    const some: SchemaName[] = [];
    while (at < schemas.length && some.length < SCHEMAS_AT_ONCE) {
      const next = schemas[at] as SchemaName;
      if (some[0] !== undefined && some[0].catalog !== next.catalog) break;
      some.push(next);
      at += 1;
    }
    const first = some[0];
    let from: TableName | undefined =
      after !== undefined && first !== undefined && bySchema(first, after) === 0
        ? { ...after, name: options.after?.name ?? "" }
        : undefined;
    for (;;) {
      const { rows, truncated } = await tablesIn(ask, some, from, signal);
      const tables = rows.map(readTable);
      for (let page = 0; page < tables.length; page += TABLES_AT_ONCE) {
        const listed = tables.slice(page, page + TABLES_AT_ONCE);
        await describeTables(ask, listed, signal);
        yield listed.map(({ table }) => table);
      }
      const last = tables[tables.length - 1];
      if (!truncated) break;
      if (last === undefined) throw tooLarge();
      from = last.of;
    }
  }
}

/** The schemas to list, in order. */
async function schemasOf(
  ask: AskCatalog,
  catalogs: readonly string[],
  options: IntrospectOptions,
): Promise<SchemaName[]> {
  if (options.schemas !== undefined) {
    const named = options.schemas.flatMap((name) => apart(name) ?? []);
    return named.sort(bySchema);
  }
  const values = new Values();
  const within =
    catalogs.length > 0
      ? `catalog_name IN (${values.list(catalogs)})`
      : `catalog_name NOT IN (${values.list(NOT_LISTED)})`;
  const { rows, truncated } = await ask(
    `SELECT catalog_name, schema_name
FROM system.information_schema.schemata
WHERE ${within} AND schema_name <> 'information_schema'`,
    values.params,
    options.signal,
  );
  if (truncated) {
    throw unavailable(
      "This workspace shows Novi more schemas than it can list. Name the catalogs to read in the data source's settings.",
    );
  }
  return rows
    .map(([catalog, schema]) => ({ catalog: catalog ?? "", schema: schema ?? "" }))
    .filter((each) => each.catalog !== "" && each.schema !== "" && nameable(each))
    .sort(bySchema);
}

/** The tables of some schemas of one catalog, in order, from after `from`. */
function tablesIn(
  ask: AskCatalog,
  schemas: readonly SchemaName[],
  from: TableName | undefined,
  signal: AbortSignal | undefined,
): Promise<CatalogRows> {
  const values = new Values();
  const catalog = values.add(schemas[0]?.catalog ?? "");
  const names = values.list(schemas.map(({ schema }) => schema));
  let rest = "";
  if (from !== undefined) {
    const [schema, name] = [values.add(from.schema), values.add(from.name)];
    rest = `
  AND (table_schema > ${schema} OR (table_schema = ${schema} AND table_name > ${name}))`;
  }
  return ask(
    `SELECT table_catalog, table_schema, table_name, table_type, comment
FROM system.information_schema.tables
WHERE table_catalog = ${catalog} AND table_schema IN (${names})${rest}
ORDER BY table_schema, table_name`,
    values.params,
    signal,
  );
}

interface ListedTable {
  of: TableName;
  table: IntrospectedTable;
}

function readTable(row: readonly (string | null)[]): ListedTable {
  const [catalog, schema, name, type, comment] = row;
  const of = { catalog: catalog ?? "", schema: schema ?? "", name: name ?? "" };
  return {
    of,
    table: {
      schema: joined(of),
      name: of.name,
      kind: KINDS[type ?? ""] ?? "table",
      description: comment || null,
      // Unity Catalog counts no rows.
      rowEstimate: null,
      columns: [],
      foreignKeys: [],
      partitionKey: [],
      // The columns a table is clustered by are not in the information schema.
      sortKey: [],
    },
  };
}

/** A condition on the tables of a page: of each schema, those from its first to its last. */
function onPage(tables: readonly ListedTable[], values: Values, of = ""): string {
  const spans: { schema: string; first: string; last: string }[] = [];
  for (const { of: table } of tables) {
    const span = spans[spans.length - 1];
    if (span?.schema === table.schema) span.last = table.name;
    else spans.push({ schema: table.schema, first: table.name, last: table.name });
  }
  const catalog = values.add(tables[0]?.of.catalog ?? "");
  const each = spans.map((span) => {
    const [schema, first, last] = [span.schema, span.first, span.last].map(values.add);
    return `(${of}table_schema = ${schema} AND ${of}table_name >= ${first} AND ${of}table_name <= ${last})`;
  });
  return `${of}table_catalog = ${catalog} AND (${each.join(" OR ")})`;
}

/**
 * Fills in the columns and keys of a page of tables of one catalog. Where
 * they are more than one answer holds, each half is asked for by itself.
 */
async function describeTables(
  ask: AskCatalog,
  tables: readonly ListedTable[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const byName = new Map(tables.map(({ table }) => [`${table.schema}.${table.name}`, table]));
  const columns = new Values();
  const described = await ask(
    `SELECT table_schema, table_name, column_name, full_data_type, is_nullable, partition_index, comment, table_catalog
FROM system.information_schema.columns
WHERE ${onPage(tables, columns)}
ORDER BY table_schema, table_name, ordinal_position`,
    columns.params,
    signal,
  );
  const keys = new Values();
  const declared = described.truncated
    ? described
    : await ask(
        `SELECT c.table_schema, c.table_name, c.constraint_type, k.column_name, u.table_catalog, u.table_schema, u.table_name, u.column_name, c.table_catalog
FROM system.information_schema.table_constraints AS c
JOIN system.information_schema.key_column_usage AS k
  ON k.constraint_catalog = c.constraint_catalog AND k.constraint_schema = c.constraint_schema AND k.constraint_name = c.constraint_name
LEFT JOIN system.information_schema.referential_constraints AS r
  ON r.constraint_catalog = c.constraint_catalog AND r.constraint_schema = c.constraint_schema AND r.constraint_name = c.constraint_name
LEFT JOIN system.information_schema.key_column_usage AS u
  ON u.constraint_catalog = r.unique_constraint_catalog AND u.constraint_schema = r.unique_constraint_schema AND u.constraint_name = r.unique_constraint_name AND u.ordinal_position = k.position_in_unique_constraint
WHERE ${onPage(tables, keys, "c.")} AND c.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY')
ORDER BY c.table_schema, c.table_name, c.constraint_name, k.ordinal_position`,
        keys.params,
        signal,
      );
  if (declared.truncated) {
    if (tables.length < 2) throw tooLarge();
    const half = Math.ceil(tables.length / 2);
    await describeTables(ask, tables.slice(0, half), signal);
    await describeTables(ask, tables.slice(half), signal);
    return;
  }
  const partitions = new Map<IntrospectedTable, [index: number, name: string][]>();
  for (const row of described.rows) {
    const [schema, table, name, fullType, nullable, partition, comment, catalog] = row;
    const found = byName.get(`${catalog}.${schema}.${table}`);
    if (found === undefined || name == null) continue;
    const type = databricksType(fullType ?? "");
    found.columns.push({
      name,
      databaseType: type,
      baseType: databricksBaseType(type),
      temporalStorage: databricksTemporalStorage(type),
      nullable: nullable !== "NO",
      // Databricks enforces no key ("TABLE_CONSTRAINTS", `ENFORCED`).
      primaryKey: false,
      declaredPrimaryKey: false,
      position: found.columns.length,
      description: comment || null,
    });
    if (partition != null) {
      const parts = partitions.get(found) ?? [];
      parts.push([Number(partition), name]);
      partitions.set(found, parts);
    }
  }
  for (const [table, parts] of partitions) {
    table.partitionKey = parts.sort(([a], [b]) => a - b).map(([, name]) => name);
  }
  for (const row of declared.rows) {
    const [schema, table, type, column, toCatalog, toSchema, toTable, toColumn, catalog] = row;
    const found = byName.get(`${catalog}.${schema}.${table}`);
    if (found === undefined || column == null) continue;
    if (type === "PRIMARY KEY") {
      const key = found.columns.find(({ name }) => name === column);
      if (key !== undefined) key.declaredPrimaryKey = true;
    } else if (toCatalog != null && toSchema != null && toTable != null && toColumn != null) {
      const to = joined({ catalog: toCatalog, schema: toSchema });
      found.foreignKeys.push({
        column,
        references: { schema: to, table: toTable, column: toColumn },
        enforced: false,
      });
    }
  }
}

const tooLarge = (): NoviError =>
  new NoviError(
    "query-failed",
    "One table's description is larger than Databricks hands over in one answer, so Novi cannot list its columns.",
  );
