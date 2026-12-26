import { NoviError } from "@novi/core/engine";
import { timeOfKeys } from "../../main-time.ts";
import type { IntrospectedTable } from "../../types.ts";
import { type BoundValue, boundValue, columnType, spelledType } from "./values.ts";

/** Tables read and handed over together. */
const PAGE_SIZE = 100;

/**
 * Runs one statement of the catalog's with its values bound, and returns
 * its rows; cancelling the listing stops it.
 */
export type CatalogAsk = (sql: string, values: readonly BoundValue[]) => Promise<unknown[][]>;

/** Names are ordered and compared by their code points, whatever the database's own collation. */
const EXACT = "COLLATE Latin1_General_100_BIN2";

const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** What each type of object Novi lists is, as `sys.objects` names them: a table, a view, and a table kept elsewhere. */
const KINDS: Readonly<Record<string, IntrospectedTable["kind"]>> = {
  U: "table",
  V: "view",
  ET: "external",
};

/** The values of a list, `@p1` on, after `before` others. */
const list = (count: number, before = 0): string =>
  Array.from({ length: count }, (_, index) => `@p${before + index + 1}`).join(", ");

/** The comment of what `major` and `minor` name, as SQL Server's own tools keep one. */
const comment = (major: string, minor: string, as: string): string =>
  `LEFT JOIN sys.extended_properties AS ${as} ON ${as}.class = 1 AND ${as}.major_id = ${major} AND ${as}.minor_id = ${minor} AND ${as}.name = N'MS_Description'`;

/**
 * The tables and views of the database, of `schemas` where some are named,
 * a page at a time: each schema's together, in order of schema and then
 * name. Each page lists the next names after the last page's, then reads
 * only those tables' comments, columns, keys, and estimates, so neither
 * Novi nor the server holds every table at once. The server shows an
 * account only what it holds a right on.
 */
export async function* readCatalog(
  ask: CatalogAsk,
  schemas: readonly string[] | undefined,
  signal: AbortSignal | undefined,
  start?: { schema: string | null; name: string },
  pageSize = PAGE_SIZE,
): AsyncGenerator<IntrospectedTable[]> {
  const cancelled = () => {
    if (signal?.aborted) {
      throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
    }
  };
  const wanted = [...new Set(schemas ?? [])].map((schema) => boundValue(schema, "text"));
  let after = start;
  for (;;) {
    cancelled();
    const past =
      after === undefined
        ? []
        : [boundValue(after.schema ?? "", "text"), boundValue(after.name, "text")];
    const [schema, name] = [`@p${wanted.length + 1}`, `@p${wanted.length + 2}`];
    const names = await ask(
      `SELECT TOP (${pageSize}) o.object_id, s.name, o.name, o.type
FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id
WHERE o.type IN ('U', 'V', 'ET') AND o.is_ms_shipped = 0${
        wanted.length === 0 ? "" : ` AND s.name ${EXACT} IN (${list(wanted.length)})`
      }${
        past.length === 0
          ? ""
          : ` AND (s.name ${EXACT} > ${schema} OR (s.name ${EXACT} = ${schema} AND o.name ${EXACT} > ${name}))`
      }
ORDER BY s.name ${EXACT}, o.name ${EXACT}`,
      [...wanted, ...past],
    );
    const last = names.at(-1);
    if (last === undefined) return;
    cancelled();
    yield await readPage(ask, names);
    if (names.length < pageSize) return;
    after = { schema: String(last[1]), name: String(last[2]) };
  }
}

/** One page of tables, named in order, with their comments, columns, keys, and estimates. */
async function readPage(ask: CatalogAsk, names: unknown[][]): Promise<IntrospectedTable[]> {
  const tables = new Map<number, IntrospectedTable>();
  /** Each table's columns by the numbers the other views name them by. */
  const columnNames = new Map<number, Map<number, string>>();
  for (const [id, schema, name, kind] of names) {
    tables.set(Number(id), {
      schema: String(schema),
      name: String(name),
      // A `char(2)`, filled up with blanks.
      kind: KINDS[String(kind).trim()] ?? "table",
      description: null,
      rowEstimate: null,
      columns: [],
      foreignKeys: [],
      partitionKey: [],
      sortKey: [],
      mainTime: null,
    });
    columnNames.set(Number(id), new Map());
  }
  const ids = [...tables.keys()].map((id) => boundValue(id, "integer"));
  const these = list(ids.length);

  // The rows of a table are counted in its heap (0) or its clustered index (1), as it goes.
  for (const [id, rows, description] of await ask(
    `SELECT o.object_id, e.n, CAST(d.value AS nvarchar(4000))
FROM sys.objects AS o
LEFT JOIN (
  SELECT p.object_id, CAST(SUM(p.rows) AS bigint) AS n FROM sys.partitions AS p
  WHERE p.object_id IN (${these}) AND p.index_id IN (0, 1) GROUP BY p.object_id
) AS e ON e.object_id = o.object_id
${comment("o.object_id", "0", "d")}
WHERE o.object_id IN (${these})`,
    ids,
  )) {
    const table = tables.get(Number(id));
    if (table === undefined) continue;
    table.description = text(description);
    // An external table's rows are elsewhere, and a view's are no table's own.
    if (table.kind === "table" && rows !== null) table.rowEstimate = Number(rows);
  }

  // A type made from another reads as the one it is made from; one of an assembly has none.
  for (const [
    id,
    column,
    name,
    base,
    own,
    assembly,
    length,
    precision,
    scale,
    collation,
    nullable,
    encrypted,
    description,
  ] of await ask(
    `SELECT c.object_id, c.column_id, c.name, b.name, y.name, y.is_assembly_type,
  c.max_length, c.precision, c.scale, c.collation_name, c.is_nullable,
  CAST(CASE WHEN c.encryption_type IS NULL THEN 0 ELSE 1 END AS bit), CAST(d.value AS nvarchar(4000))
FROM sys.columns AS c
JOIN sys.types AS y ON y.user_type_id = c.user_type_id
LEFT JOIN sys.types AS b ON b.user_type_id = c.system_type_id
${comment("c.object_id", "c.column_id", "d")}
WHERE c.object_id IN (${these}) AND c.is_hidden = 0
ORDER BY c.object_id, c.column_id`,
    ids,
  )) {
    const table = tables.get(Number(id));
    if (table === undefined) continue;
    // An encrypted column's values are bytes to whoever holds no key, and Novi holds none.
    const databaseType =
      encrypted === true
        ? "varbinary(max)"
        : spelledType(
            String(base ?? own),
            Number(length),
            Number(precision),
            Number(scale),
            text(collation),
          );
    const type = columnType(databaseType, assembly === true);
    columnNames.get(Number(id))?.set(Number(column), String(name));
    table.columns.push({
      name: String(name),
      databaseType,
      baseType: type.baseType,
      temporalStorage: type.temporalStorage,
      nullable: nullable === true,
      primaryKey: false,
      declaredPrimaryKey: false,
      position: table.columns.length,
      description: text(description),
    });
  }

  for (const [id, index, kind, primary, column, keyed, partitioned] of await ask(
    `SELECT i.object_id, i.index_id, i.type, i.is_primary_key, k.column_id, k.key_ordinal, k.partition_ordinal
FROM sys.indexes AS i JOIN sys.index_columns AS k ON k.object_id = i.object_id AND k.index_id = i.index_id
WHERE i.object_id IN (${these}) AND i.is_disabled = 0 AND (i.is_primary_key = 1 OR i.index_id IN (0, 1))
ORDER BY i.object_id, i.index_id, k.key_ordinal, k.partition_ordinal`,
    ids,
  )) {
    const table = tables.get(Number(id));
    const name = columnNames.get(Number(id))?.get(Number(column));
    if (table === undefined || name === undefined) continue;
    if (primary === true && Number(keyed) > 0) {
      const key = table.columns.find((each) => each.name === name);
      if (key !== undefined) key.primaryKey = true;
    }
    // A clustered index of rows (1) is the table in its order; one of columns (5) has none.
    if (Number(index) === 1 && Number(kind) === 1 && Number(keyed) > 0) table.sortKey.push(name);
    if (Number(index) <= 1 && Number(partitioned) > 0) table.partitionKey.push(name);
  }

  for (const table of tables.values()) {
    table.mainTime = timeOfKeys(table.columns, table.partitionKey, table.sortKey);
  }

  const keys = new Map<unknown, unknown[][]>();
  for (const row of await ask(
    `SELECT f.object_id, f.parent_object_id, k.parent_column_id, s.name, o.name, c.name, f.is_disabled, f.is_not_trusted
FROM sys.foreign_keys AS f
JOIN sys.foreign_key_columns AS k ON k.constraint_object_id = f.object_id
JOIN sys.objects AS o ON o.object_id = k.referenced_object_id
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
JOIN sys.columns AS c ON c.object_id = k.referenced_object_id AND c.column_id = k.referenced_column_id
WHERE f.parent_object_id IN (${these})
ORDER BY f.object_id, k.constraint_column_id`,
    ids,
  )) {
    keys.set(row[0], [...(keys.get(row[0]) ?? []), row]);
  }
  for (const rows of keys.values()) {
    const [row] = rows;
    // A key over several columns does not fit the one-column shape; leave it out.
    if (rows.length !== 1 || row === undefined) continue;
    const [, id, column, schema, table, referenced, disabled, untrusted] = row;
    const name = columnNames.get(Number(id))?.get(Number(column));
    if (name === undefined) continue;
    tables.get(Number(id))?.foreignKeys.push({
      column: name,
      references: { schema: String(schema), table: String(table), column: String(referenced) },
      // One switched off, or switched back on without a check, may have values that are not there.
      enforced: disabled !== true && untrusted !== true,
    });
  }
  return [...tables.values()];
}
