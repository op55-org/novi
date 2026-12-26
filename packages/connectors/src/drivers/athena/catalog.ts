import { UnreadableAnswer } from "../../json-rows.ts";
import type { IntrospectedColumn, IntrospectedTable, IntrospectOptions } from "../../types.ts";
import { judgeColumns, type OwnCatalog, TableColumns } from "../trino-family/columns.ts";
import { fieldOf } from "../trino-family/fields.ts";
import { readingCancelled } from "../trino-family/own-rows.ts";
import { trinoBaseType, trinoTemporalStorage } from "../trino-family/types.ts";
import { AthenaRefusal, textOf } from "./answer.ts";
import type { AthenaClient } from "./client.ts";
import { isForbidden } from "./errors.ts";

/**
 * A data catalog's tables, from Athena's own listing (`ListDatabases`,
 * `ListTableMetadata`): fifty at a time with their columns, which reads no
 * data and costs nothing, and holds no more than a page.
 *
 * An Iceberg table's columns are asked of Athena itself, in its
 * `information_schema`, with one query for a page of them. What AWS Glue
 * keeps of such a table is written by the program that last changed it:
 * Iceberg's own writes columns that were dropped among the others, a
 * `timestamp with time zone` as `timestamp`, and a `uuid` as `string`. So
 * where Athena cannot read a table's own columns, Glue's are not taken for
 * them: the table is listed as one that could not be read, with why. So is
 * any other whose columns Glue does not give in full, or describes by what
 * is not the list AWS says it is.
 */

function nameOf(table: unknown): string {
  const name = textOf(fieldOf(table, "Name"));
  if (name === null) throw new UnreadableAnswer("A table of a listing has no name.");
  return name;
}

function columnOf(column: unknown, position: number): IntrospectedColumn {
  const databaseType = textOf(fieldOf(column, "Type")) ?? "";
  return {
    // Without its name or its type it is no column (`judgeColumns`).
    name: textOf(fieldOf(column, "Name")) ?? "",
    databaseType,
    baseType: trinoBaseType(databaseType),
    temporalStorage: trinoTemporalStorage(databaseType),
    // A table over files says of no column that it is always there.
    nullable: true,
    // Athena's catalogs tell of no keys, declared or enforced.
    primaryKey: false,
    declaredPrimaryKey: false,
    position,
    description: textOf(fieldOf(column, "Comment")),
  };
}

function kindOf(type: string | null): IntrospectedTable["kind"] {
  if (type === null || !/view/i.test(type)) return "table";
  return /materialized/i.test(type) ? "materialized-view" : "view";
}

/** Why a table could not be read, where its description is not of the form AWS gives one. */
const MISDESCRIBED = "The data catalog describes this table in a way Novi cannot read.";

/**
 * What a table's description says of it: `Columns` and `PartitionKeys`,
 * lists, and `Parameters`, by their names. Each may be left out, which says
 * that there are none. Null where one is there and is something else: that
 * says nothing of what the table has.
 */
function partsOf(about: unknown): { given: readonly unknown[]; keys: readonly unknown[] } | null {
  const given = fieldOf(about, "Columns") ?? [];
  const keys = fieldOf(about, "PartitionKeys") ?? [];
  const parameters = fieldOf(about, "Parameters") ?? {};
  // Without them it cannot be told whether the columns are to be asked of Athena.
  if (typeof parameters !== "object" || Array.isArray(parameters)) return null;
  return Array.isArray(given) && Array.isArray(keys) ? { given, keys } : null;
}

/** A table as `TableMetadata` describes it: the columns it is partitioned by come after the others, as `SELECT *` has them. */
function tableOf(schema: string, about: unknown): IntrospectedTable {
  const parts = partsOf(about);
  const { given, keys } = parts ?? { given: [], keys: [] };
  const columns = [...given, ...keys].map(columnOf);
  return {
    schema,
    name: nameOf(about),
    kind: kindOf(textOf(fieldOf(about, "TableType"))),
    // A table's comment is a property of it (`CREATE TABLE … COMMENT`).
    description: textOf(fieldOf(fieldOf(about, "Parameters"), "comment")),
    // What a crawler counted once, if one did, is not how many rows there are.
    rowEstimate: null,
    columns,
    foreignKeys: [],
    partitionKey: columns.slice(columns.length - keys.length).map((column) => column.name),
    sortKey: [],
    // Its columns are judged first, and an Iceberg table's asked for (`judgeColumns`).
    mainTime: null,
    ...(parts === null ? { unread: MISDESCRIBED } : {}),
  };
}

/** Whether a table is an Iceberg table by its properties (`table_type`), or because its catalog is a bucket of S3 Tables. */
const isIceberg = (catalog: string, about: unknown): boolean =>
  catalog.includes("/") ||
  /^iceberg$/i.test(textOf(fieldOf(fieldOf(about, "Parameters"), "table_type")) ?? "");

/** Why a table could not be read, where AWS Glue has no columns of it. */
const NO_COLUMNS = "The data catalog has no columns for this table.";
/** The same where Athena says nothing of an Iceberg table: it leaves out one whose metadata it cannot read. */
const SILENCE =
  "Athena gave no columns for this Iceberg table. Check that it can be queried in Athena.";

/**
 * Puts the columns Athena itself gives of Iceberg tables in place of Glue's,
 * whose comments on them stay where Athena has none.
 */
async function askAthena(
  own: TableColumns,
  schema: string,
  tables: readonly IntrospectedTable[],
  signal: AbortSignal,
): Promise<void> {
  const said = tables.map(
    ({ columns }) => new Map(columns.map(({ name, description }) => [name, description])),
  );
  for (const table of tables) {
    table.columns = [];
    table.partitionKey = [];
  }
  await own.read(schema, tables, signal);
  for (const [index, table] of tables.entries()) {
    for (const column of table.columns) {
      column.description ??= said[index]?.get(column.name) ?? null;
    }
  }
}

/** The pages of one database's tables, in Athena's order. */
async function* databaseOf(
  client: AthenaClient,
  own: TableColumns,
  { catalog, schema }: { catalog: string; schema: string },
  signal: AbortSignal,
): AsyncGenerator<IntrospectedTable[]> {
  for await (const described of client.tables(catalog, schema, signal)) {
    if (signal.aborted) throw readingCancelled();
    const page = described.map((about) => tableOf(schema, about));
    const iceberg = page.filter(
      (table, index) =>
        table.kind === "table" &&
        table.unread === undefined &&
        isIceberg(catalog, described[index]),
    );
    if (iceberg.length > 0) await askAthena(own, schema, iceberg, signal);
    // Those of Iceberg were judged as they were read.
    for (const table of page) if (!iceberg.includes(table)) judgeColumns(table, NO_COLUMNS);
    if (page.length > 0) yield page;
  }
}

/**
 * The tables of `catalog`, a page at a time (`Connection.introspect`), its
 * databases in order. A database the access key may not read is left out, as
 * a table without a grant is of other engines, but not one asked for by
 * name, nor where nothing else is there to list.
 */
export async function* tablesOf(
  client: AthenaClient,
  own: OwnCatalog,
  catalog: string,
  options: IntrospectOptions,
): AsyncGenerator<IntrospectedTable[]> {
  const { schemas: only } = options;
  const chosen = only === undefined || only.length === 0 ? null : new Set(only);
  const columns = new TableColumns(own, SILENCE);
  // A signal of its own where the caller gives none: every request takes one.
  const signal = options.signal ?? new AbortController().signal;
  let kept: AthenaRefusal | null = null;
  let listed = false;
  // Each once, however often it is listed.
  for (const schema of [...new Set(await client.databases(catalog, signal))].sort()) {
    if (chosen !== null && !chosen.has(schema)) continue;
    let begun = false;
    try {
      for await (const page of databaseOf(client, columns, { catalog, schema }, signal)) {
        begun = true;
        listed = true;
        yield page;
      }
    } catch (error) {
      // One refused among its pages is not left out: half its tables would seem to be gone.
      const mayLeaveOut = chosen === null && !begun;
      if (!mayLeaveOut || !(error instanceof AthenaRefusal) || !isForbidden(error)) throw error;
      // Nor is one whose tables may be listed, where the key may run no query for their columns.
      if (error.operation !== "ListTableMetadata") throw error;
      kept ??= error;
    }
  }
  if (kept !== null && !listed) throw kept;
}
