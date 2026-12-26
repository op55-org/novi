import { z } from "zod";
import { idSchema } from "./ids.ts";
import type { Query } from "./query.ts";
import type { QueryColumn } from "./result.ts";
import { baseTypeSchema, fieldDisplaySchema, semanticTypeSchema } from "./types.ts";

/**
 * Metadata of a data source's tables and fields: what sync reads from the
 * database, and what admins say about it (display names, descriptions,
 * semantic types, visibility, displays, foreign keys the database does not
 * declare).
 */

/**
 * Where a field is offered. Visibility tidies what people see; it does not
 * protect data: anyone who may query a table may read all its fields.
 */
export const fieldVisibilitySchema = z.enum([
  /** Shown everywhere. */
  "visible",
  /** Offered in the builder, left out of a table's default columns. */
  "details",
  /** Not offered and not shown. */
  "hidden",
]);
export type FieldVisibility = z.infer<typeof fieldVisibilitySchema>;

/**
 * How a column stores times, which decides how a dialect truncates and
 * compares them:
 *
 * | Storage | The column holds |
 * | --- | --- |
 * | `instant` | A point in time (`timestamptz`). |
 * | `local` | A date and time without a zone, read as wall-clock time in the data source's zone. |
 * | `date` | A calendar day. |
 * | `iso-text` | ISO 8601 text (SQLite). |
 * | `epoch-seconds`, `epoch-ms` | A number of seconds or milliseconds since 1970. |
 */
export const temporalStorageSchema = z.enum([
  "instant",
  "local",
  "date",
  "iso-text",
  "epoch-seconds",
  "epoch-ms",
]);
export type TemporalStorage = z.infer<typeof temporalStorageSchema>;

/**
 * The properties of a table an administrator can change. Sync leaves a
 * changed one alone until the administrator puts it back.
 */
export const TABLE_EDITS = ["displayName", "description", "visible", "mainTime"] as const;
export const tableEditSchema = z.enum(TABLE_EDITS);
export type TableEdit = z.infer<typeof tableEditSchema>;

/** The same for fields. */
export const FIELD_EDITS = [
  "displayName",
  "description",
  "semanticType",
  "visibility",
  "display",
  "temporalStorage",
  "foreignKey",
] as const;
export const fieldEditSchema = z.enum(FIELD_EDITS);
export type FieldEdit = z.infer<typeof fieldEditSchema>;

/** A column another one refers to. */
export const fieldRefSchema = z.object({
  schema: z.string().nullable(),
  table: z.string(),
  column: z.string(),
});
export type FieldRef = z.infer<typeof fieldRefSchema>;

/**
 * A field's reference to another table's column: whether the database or an
 * administrator declared it, and, for one the database declares, whether it
 * checks it. One an administrator declared is never checked by the database.
 */
export const fieldForeignKeySchema = fieldRefSchema.extend({
  declaredBy: z.enum(["database", "admin"]),
  enforced: z.boolean().optional(),
});
export type FieldForeignKey = z.infer<typeof fieldForeignKeySchema>;

/** What a sample of a field's values looked like, for defaults: filter widgets, binning, semantic types. */
export const fingerprintSchema = z.object({
  /** How many distinct values the sample held; null when not counted. */
  distinctCount: z.number().int().nullable(),
  /** The share of sampled values that were missing, 0 to 1. */
  nullShare: z.number().min(0).max(1).nullable(),
  /**
   * The smallest and largest value: numbers, or epoch milliseconds for
   * times. Null when not exact: a number a double cannot hold (large
   * integers, wide decimals) is left out rather than rounded.
   */
  min: z.number().nullable(),
  max: z.number().nullable(),
  /** When the sample was computed (an ISO 8601 instant). */
  sampledAt: z.string(),
  /** How many rows the sample read; absent in profiles from before it was kept. */
  sampleRows: z.number().int().min(0).nullable().optional(),
  /**
   * Whether the sample read the whole table. Only then do the counts, the
   * range, and `values` describe the table; otherwise they are a hint.
   */
  complete: z.boolean().optional(),
  /** Every distinct value, sorted, when the sample read the whole table and they are few. */
  values: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
});
export type Fingerprint = z.infer<typeof fingerprintSchema>;

/** Evidence that distinct text groups stay apart, optionally valid only
 * at the named schema revision. Only the source interprets that revision. */
export const exactGroupingSchema = z.union([z.literal(true), z.string().min(1)]);

/**
 * How the database spells a column's name, where that is not the field's own. Replacing an
 * uploaded file can change the case of a heading's letters: the field keeps its name, and a
 * statement needs the letters the database has (`storedName`).
 */
const storedAsSchema = z.string().optional();

export const fieldSchema = z.object({
  id: idSchema,
  /**
   * The column's name, exactly as the database reported it when the field was first read.
   * What is saved (questions, filters, row policies, links) names the field by it.
   */
  name: z.string(),
  storedAs: storedAsSchema,
  displayName: z.string(),
  description: z.string().nullable(),
  /** The type as the database names it (`timestamp with time zone`, `varchar(255)`). */
  databaseType: z.string(),
  /** Sync verified that the column's collation keeps distinct text keys apart. */
  exactGrouping: exactGroupingSchema.optional(),
  baseType: baseTypeSchema,
  semanticType: semanticTypeSchema.nullable(),
  /** For temporal fields, and for numbers and text an admin says hold times. */
  temporalStorage: temporalStorageSchema.nullable(),
  /** Its place among the table's columns, from 0. */
  position: z.number().int(),
  nullable: z.boolean(),
  /** Part of the table's primary key, which the database enforces as unique. */
  primaryKey: z.boolean(),
  /**
   * Part of a primary key the table declares and the database does not
   * enforce (warehouses): shown as a key, never trusted to be unique.
   */
  declaredPrimaryKey: z.boolean(),
  /** The column this one refers to, and whether the database or an admin said so. */
  foreignKey: fieldForeignKeySchema.nullable(),
  visibility: fieldVisibilitySchema,
  display: fieldDisplaySchema.nullable(),
  fingerprint: fingerprintSchema.nullable(),
  /** False once a sync no longer finds the column. */
  active: z.boolean(),
  /**
   * What an administrator changed, which sync leaves alone; the rest is what
   * sync found. Sent to administrators only.
   */
  edited: z.array(fieldEditSchema).optional(),
});
export type Field = z.infer<typeof fieldSchema>;

/** The field an edit replaces. A profile or its position can change
 * independently of how an administrator describes the field. */
export const fieldStateSchema = fieldSchema.pick({
  id: true,
  name: true,
  baseType: true,
  databaseType: true,
  displayName: true,
  description: true,
  semanticType: true,
  temporalStorage: true,
  foreignKey: true,
  visibility: true,
  display: true,
  edited: true,
});
/** A snapshot for a field edit or the answer to a conflicting edit. */
export type FieldState = z.infer<typeof fieldStateSchema>;

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value: unknown, i: number) => sameValue(value, b[i]))
    );
  const entries = Object.entries(a);
  return (
    entries.length === Object.keys(b).length &&
    entries.every(([key, value]) => Object.hasOwn(b, key) && sameValue(value, Reflect.get(b, key)))
  );
}

/** Compare parsed field values, including which properties sync owns.
 * Object order can change when settings travel through JSON storage. */
export function sameFieldState(left: FieldState, right: FieldState): boolean {
  return sameValue(fieldStateSchema.parse(left), fieldStateSchema.parse(right));
}

export const tableSchema = z.object({
  id: idSchema,
  datasourceId: idSchema,
  /** Null where the engine has no schemas. */
  schema: z.string().nullable(),
  /** The table's name in the database, exactly as it reports it. */
  name: z.string(),
  displayName: z.string(),
  description: z.string().nullable(),
  kind: z.enum(["table", "view", "materialized-view", "external"]),
  /** Whether the builder and the data browser offer it. */
  visible: z.boolean(),
  /** False once a sync no longer finds the table. */
  active: z.boolean(),
  /** A rough row count, when the engine gives one cheaply. */
  rowEstimate: z.number().nullable(),
  /** The columns the database partitions it by, in order; empty when none. */
  partitionKey: z.array(z.string()),
  /** The columns the database keeps it sorted by, in order; empty when none. */
  sortKey: z.array(z.string()),
  /**
   * The column whose time says when a row is from, by its name in the
   * database: the time the engine partitions or sorts the table by, or the
   * one an administrator chose. Null when neither gives one. A chosen
   * column may have left the table since, so what reads it looks it up
   * among the fields.
   */
  mainTime: z.string().nullable(),
  /**
   * What an administrator changed, which sync leaves alone; the rest is what
   * sync found. Sent to administrators only.
   */
  edited: z.array(tableEditSchema).optional(),
});
export type Table = z.infer<typeof tableSchema>;

/** The table an edit replaces: what an administrator may change of it, and what they changed. */
export const tableStateSchema = tableSchema.pick({
  id: true,
  displayName: true,
  description: true,
  visible: true,
  mainTime: true,
  edited: true,
});
/** A snapshot for a table edit or the answer to a conflicting edit. */
export type TableState = z.infer<typeof tableStateSchema>;

/** Compare schema-ordered values including which properties sync owns. */
export function sameTableState(left: TableState, right: TableState): boolean {
  return (
    JSON.stringify(tableStateSchema.parse(left)) === JSON.stringify(tableStateSchema.parse(right))
  );
}

export const tableWithFieldsSchema = tableSchema.extend({ fields: z.array(fieldSchema) });
export type TableWithFields = z.infer<typeof tableWithFieldsSchema>;

// ---------------------------------------------------------------------------
// What the query library reads
// ---------------------------------------------------------------------------

/** A dialect's exhaustive groups of stored types with an exact equality.
 * Patterns match a whole database type, ignoring case. For a group that
 * requires identical parameters, the first capture identifies the type. */
export const keyTypesSchema = z.array(
  z.strictObject({
    baseType: baseTypeSchema,
    pattern: z.string(),
    group: z.string(),
    identical: z.boolean().optional(),
    /** Whether grouping can collapse distinct keys, or relies on the column's own collation. */
    losesKeyOnGrouping: z.union([z.boolean(), z.literal("collation")]).optional(),
    /** True for an exact loading, or the engine's check required on every present value. */
    keepsKeyOnTransfer: z.union([z.boolean(), z.string().min(1)]).optional(),
    /** Checks for fields read as instants, by the configured storage. */
    timeChecks: z.partialRecord(temporalStorageSchema, z.string().min(1)).optional(),
    text: z.boolean().optional(),
  }),
);
/** The comparison groups a source reports to the builder. */
export type KeyTypes = z.infer<typeof keyTypesSchema>;

/** What `@novi/query` and `@novi/sql` need to know of one column of a table. */
export const columnInfoSchema = z.object({
  /** The field's name (`Field.name`), by which a query names the column. */
  name: z.string(),
  storedAs: storedAsSchema,
  displayName: z.string(),
  baseType: baseTypeSchema,
  /**
   * The type as the database names it, interpreted by the dialect and its
   * declared comparison groups. Null where it is not known.
   */
  databaseType: z.string().nullable(),
  /** The source has proved that this column groups text exactly. */
  exactGrouping: exactGroupingSchema.optional(),
  semanticType: semanticTypeSchema.nullable(),
  temporalStorage: temporalStorageSchema.nullable(),
  /**
   * Part of a primary key the database enforces as unique. A key it only
   * declares is not one here: nothing that relies on uniqueness (the
   * warning that a join repeats rows) may trust it.
   */
  primaryKey: z.boolean(),
  foreignKey: fieldRefSchema.nullable(),
  visibility: fieldVisibilitySchema,
  display: fieldDisplaySchema.nullable(),
  fingerprint: fingerprintSchema.nullable(),
});
export type ColumnInfo = z.infer<typeof columnInfoSchema>;

/** The name a statement calls a column by: the database's own spelling of it. */
export const storedName = ({ name, storedAs }: Pick<ColumnInfo, "name" | "storedAs">): string =>
  storedAs ?? name;

/** What they need to know of one table. */
export const relationInfoSchema = z.object({
  schema: z.string().nullable(),
  name: z.string(),
  displayName: z.string(),
  columns: z.array(columnInfoSchema),
  /**
   * Whether the person the metadata is for may build questions on it
   * (`query`). Read only where a caller asks to offer and accept what the
   * person may build on; absent counts as yes.
   */
  buildable: z.boolean().optional(),
  /**
   * The columns the engine keeps the table sorted by, in order
   * (`Table.sortKey`), which a dialect may read to find an order that
   * costs nothing (`Dialect.freeOrder`). Absent where not known.
   */
  sortKey: z.array(z.string()).optional(),
  /** A rough row count from the engine's statistics (`Table.rowEstimate`); absent or null where not known. */
  rowEstimate: z.number().nullable().optional(),
  /** Whether it counts as large (`TableMetadata.large`); absent counts as no. */
  large: z.boolean().optional(),
  /** The column whose time says when a row is from (`Table.mainTime`); absent or null where there is none. */
  mainTime: z.string().nullable().optional(),
});
export type RelationInfo = z.infer<typeof relationInfoSchema>;

/**
 * The metadata a query is checked and described against. It is synchronous:
 * `requiredMetadata(query)` in `@novi/query` lists what a query reads, the
 * caller loads that (the server from its database, the web app from the
 * metadata API, already limited to what the user may see), and then every
 * function of the library answers at once.
 */
export interface MetadataProvider {
  /** The query's own source. Without a declaration only the shared exact kinds match. */
  keyTypes?: KeyTypes | undefined;
  /** A table of the query's data source; undefined when unknown or not visible to the user. */
  table(ref: { schema: string | null; table: string }): RelationInfo | undefined;
  /**
   * A saved question read as a source or joined: its name, the columns it
   * returns, and its data source.
   */
  question(id: string): QuestionInfo | undefined;
  /**
   * Another data source a query may join tables of: its name and its
   * tables, as the person may see them. Undefined when unknown, or not one
   * the person may use. A provider without it knows no other data source,
   * so a join of one does not resolve.
   */
  source?(datasourceId: string): SourceInfo | undefined;
}

/** What the query library knows of a saved question. */
export interface QuestionInfo {
  name: string;
  columns: QueryColumn[];
  /** Its data source; absent for one of the query's own. */
  datasourceId?: string | undefined;
  /**
   * Whether it reads more than one data source: it is then combined
   * wherever it is read, and a question that reads it is combined too.
   */
  combined?: boolean | undefined;
  /**
   * What it asks, where the caller holds it: its filters hold its columns to
   * a period, which an automatic grouping of one in a question built on it
   * fits its unit to. Nothing else reads it here. Absent where the caller
   * does not hold it, and what it holds its columns to is not known.
   */
  query?: Query | undefined;
  /**
   * Whether `columns` were worked out for the question by itself, when it
   * was read, and not in the question that reads it: a grouping it leaves
   * to Novi may take another unit there, on another calendar or by a
   * profile made since.
   */
  remembered?: boolean | undefined;
}

/** What the query library knows of another data source: its name, and its tables. */
export interface SourceInfo {
  /** As people read it ("joined with Campaigns from Marketing"). */
  name: string;
  /** One of its tables; undefined when unknown or not visible to the user. */
  table(ref: { schema: string | null; table: string }): RelationInfo | undefined;
}

/**
 * A `MetadataProvider` over tables and questions already in hand, and the
 * tables of other data sources by their id.
 */
export function metadataFrom(
  tables: readonly RelationInfo[],
  questions: Readonly<Record<string, QuestionInfo>> = {},
  sources: Readonly<Record<string, { name: string; tables: readonly RelationInfo[] }>> = {},
): MetadataProvider {
  const lookup = (list: readonly RelationInfo[]) => {
    const key = (schema: string | null, table: string) => `${schema ?? ""}\u0000${table}`;
    const byName = new Map(list.map((table) => [key(table.schema, table.name), table]));
    return (ref: { schema: string | null; table: string }) =>
      byName.get(key(ref.schema, ref.table));
  };
  const others = new Map(
    Object.entries(sources).map(([id, source]): [string, SourceInfo] => [
      id,
      { name: source.name, table: lookup(source.tables) },
    ]),
  );
  return {
    table: lookup(tables),
    question: (id) => questions[id],
    source: (id) => others.get(id),
  };
}
