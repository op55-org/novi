import { createHash } from "node:crypto";
import { constants, copyFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  type DuckDBConnection,
  DuckDBDataChunk,
  DuckDBInstance,
  type DuckDBValue,
  VARCHAR,
} from "@duckdb/node-api";
import { type Json, NoviError } from "@novi/core";
import { messageOf } from "../errors.ts";
import { copyNames, RESERVED_PREFIX } from "./names.ts";
import type {
  PullBatch,
  PullEnd,
  Replaces,
  SyncedColumn,
  SyncedKey,
  SyncedRow,
  SyncedTable,
  SyncedValue,
} from "./types.ts";

/**
 * The store of synced sources: one DuckDB file per copy of a data source.
 *
 * A sync never writes a file a question reads. It writes a **working
 * copy**: a new file, made from the published copy (a cheap clone where the
 * file system has one) or empty, which questions never see. Once every
 * table is read, the working copy is finished (`finish`) and the server
 * publishes it as the next generation; questions running meanwhile read
 * the copy before, whole, and the next question reads the new one, whole.
 * A sync that fails leaves the published copy as it was. The store opens
 * for writing only a working copy's file (`work-…`), never a published one.
 *
 * - **Progress is written with the rows.** Each batch is one transaction
 *   of the working copy that holds its rows and where the pull goes on from
 *   (in the schema `__novi_sync`, dropped when the copy is finished), so a
 *   sync that stopped, on this server or a stopped one, goes on from
 *   exactly the last batch written. That record has a version
 *   (`WORKING_VERSION`): a working copy of another is begun again.
 * - **One row per key.** Changes replace rows of the same key; a full read
 *   or a slice is written to a stage first, and replaces the table (or its
 *   slice) when it ends, keeping the last row given for each key. The stage
 *   of a full read becomes the table, so the rows are not written twice.
 * - **Columns follow the declaration.** A column a table no longer
 *   declares is dropped; a new or retyped one makes the table be read in
 *   full (the rows already there have no value for it), except in an open
 *   table, which adds or widens columns as batches bring them (never
 *   narrowing one, `widerType`). A full read of an open table keeps the
 *   columns it found holding a value, with the types it found; a read of
 *   changes keeps the columns the table had.
 * - **A split table is kept as its parts** (`SyncedTable.splitBy`): its
 *   full read is staged whole, and when it ends each value of the column
 *   it is split by becomes a table of the copy with the rows of that value
 *   and the columns they hold. A part keeps its name from one read to the
 *   next; a part a read no longer makes is dropped with the table's
 *   others.
 * - **Names are the store's to give** (`names.ts`): any name a service
 *   gives becomes one people's SQL can use, distinct in its table, with the
 *   service's own kept as its label. The store's own tables are where no
 *   kind's name can reach them.
 * - **Values are converted by DuckDB from text**, after Novi has checked
 *   each one's form, so numbers and times keep every digit: a whole number
 *   is never rounded through a double, an instant needs its offset.
 * - **What a kind hands over is bounded**, whatever the kind: a batch of at
 *   most `MAX_BATCH_VALUES` values given, `MAX_BATCH_CELLS` places (rows
 *   times columns), and `MAX_BATCH_BYTES` of text, a table of at most
 *   `MAX_COLUMNS` columns and `MAX_PARTS` parts, and places to go on from (`resume`,
 *   `mark`) of at most `MAX_PLACE_BYTES`, `MAX_PLACE_DEPTH` deep, without
 *   characters the application database cannot keep. A pull that gives a
 *   place it already gave is going in circles, and fails.
 */

/** The version of a copy's declaration beside its file. */
export const COPY_VERSION = 1;

/** The version of a working copy's record of its progress (`__novi_sync`) and its stages. */
export const WORKING_VERSION = 3;

/** What the store declares of a copy's tables, kept beside its file (`copy-….json`). */
export interface CopyDeclaration {
  version: typeof COPY_VERSION;
  /** The tables as the copy holds them: open tables with the columns they found. */
  tables: SyncedTable[];
  /** The release of Novi that wrote it, so a release that cannot read it says which can. */
  release?: string | undefined;
}

/** A copy's declaration as read from its text: usable, or why not. */
export type DeclarationRead =
  | { kind: "ok"; declaration: CopyDeclaration }
  /** Written by an older release, in a form this one no longer reads: the copy is made again. */
  | { kind: "older" }
  /** Written by a newer release: refused, naming it when it said. */
  | { kind: "newer"; release: string | null }
  /** Not a declaration at all: damaged, cut short, or not Novi's. */
  | { kind: "damaged" };

/** Reads a copy's declaration from its JSON text, saying why it cannot be used if it cannot. */
export function readDeclaration(text: string): DeclarationRead {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "damaged" };
  }
  if (typeof value !== "object" || value === null) return { kind: "damaged" };
  const { version, tables, release } = value as Record<string, unknown>;
  if (typeof version !== "number" || !Number.isInteger(version)) return { kind: "damaged" };
  if (version > COPY_VERSION) {
    return { kind: "newer", release: typeof release === "string" ? release.slice(0, 64) : null };
  }
  if (version < COPY_VERSION) return { kind: "older" };
  if (!Array.isArray(tables)) return { kind: "damaged" };
  return { kind: "ok", declaration: value as CopyDeclaration };
}

/**
 * Reads a copy's declaration, refusing one this release cannot use in
 * words for whoever asked (an administrator can always start the copy over).
 */
export function parseDeclaration(text: string): CopyDeclaration {
  const read = readDeclaration(text);
  switch (read.kind) {
    case "ok":
      return read.declaration;
    case "newer":
      throw new NoviError(
        "unsupported",
        `This data source's copy was written by a newer release of Novi${read.release ? ` (${read.release})` : ""}. Run that release or a later one, or start the copy over.`,
      );
    case "older":
      throw new NoviError(
        "datasource-unavailable",
        "This data source's copy was written by an older release of Novi. Sync now to make it again.",
      );
    case "damaged":
      throw new NoviError(
        "datasource-unavailable",
        "This data source's copy is damaged. Sync now, or start the copy over.",
      );
  }
}

/** A pull in hand: what it replaces, where it goes on from, and whether its rows are staged. */
interface PullState {
  replaces: Replaces;
  resume: Json | null;
  staged: boolean;
}

/** One table's state in a working copy. */
interface TableState {
  /** The table as the working copy holds it, with the copy's names. */
  table: SyncedTable;
  /** Where the next pull starts (the mark of the last pull that ended), null to read in full. */
  mark: Json | null;
  /** Whether this working copy has read it. */
  done: boolean;
  pull: PullState | null;
  /** Rows written to it by this working copy. */
  rows: number;
  /** Rows given to the pull in hand so far: the order that decides which row of a key is kept. */
  seq: number;
  /**
   * The columns the kind declares, with the copy's names (an open table's
   * others are found by its pulls): those a full read begins with.
   * Absent in a working copy that did not record them: a full read then
   * begins with every column the table holds.
   */
  declared?: SyncedColumn[] | undefined;
}

/** What a table's next pull starts from. */
export interface TableStart {
  /** The table has been read by this working copy already. */
  done: boolean;
  mark: Json | null;
  resume: Json | null;
  resumes: Replaces | null;
}

export interface WorkingCopyOptions {
  /** The working file (named `work-…`): gone on with when it exists, else made from `base`. */
  file: string;
  /**
   * The published copy to start from: its file, declaration, and the marks
   * its pulls ended with. Null to start from nothing (a first sync, or one
   * that starts the copy over).
   */
  base: { file: string; declaration: CopyDeclaration; marks: Record<string, Json> } | null;
  /** A folder of the data source's own for DuckDB's temporary files. */
  tempDirectory: string;
  /** The least memory the writer uses, in megabytes; `WRITER_MEMORY_MB` when absent. */
  memoryLimitMb?: number | undefined;
}

const PROGRESS = `${RESERVED_PREFIX}_sync`;
const SEQ = `${RESERVED_PREFIX}_seq`;
/** Rows a DuckDB data chunk holds at most. */
const CHUNK_ROWS = 2048;
/**
 * The catalog the working file is attached as, named in every statement on
 * a table of the copy: DuckDB looks for `main.x` in its system catalog too,
 * where a table a service names `duckdb_tables` would meet DuckDB's own view.
 */
const WORK = "work";
/**
 * The rows of a row group the writer writes: DuckDB's own (122,880) holds
 * far more of each column in memory while it checkpoints a wide table.
 */
const ROW_GROUP_ROWS = 8192;

/**
 * The memory a working copy's writer may use, in megabytes, for tables up
 * to `WRITER_MEMORY_MB * 1024 / KIB_PER_COLUMN` columns. Past it DuckDB
 * spills to the copy's temporary folder: a full read of a large table
 * (finding the last row of each key) then takes longer, not more memory,
 * beside a server whose questions need it more.
 */
export const WRITER_MEMORY_MB = 64;

/**
 * The memory the writer needs for each column of the table it writes, in
 * KiB: a row group is written a block (256 KiB) of each column at a time,
 * and DuckDB holds every column of a chunk at its full width (2,048 rows),
 * as text and as the table's type. Measured with row groups of
 * `ROW_GROUP_ROWS`, each row holding text of about 25 characters in a third
 * of the columns: 300 columns of 40,000 rows write in 64 MB; 1,000 of
 * 30,000 rows fail in 125 MB and write in 250 MB; 2,000 of 15,000 rows
 * write in 500 MB.
 */
const KIB_PER_COLUMN = 256;

/** The most columns a table of a copy has: wider ones fail, naming the table. */
export const MAX_COLUMNS = 2_000;

/**
 * The most values one batch may hold: each row's values given (a column a
 * row leaves out or gives as null is none), and the keys it deletes or
 * lists.
 */
export const MAX_BATCH_VALUES = 1_000_000;

/**
 * The most places one batch's rows may fill, rows times the table's
 * columns: what the store writes, missing values included. Higher than
 * `MAX_BATCH_VALUES`, since rows of a table of items of several shapes
 * (DynamoDB's) leave most columns out.
 */
export const MAX_BATCH_CELLS = 16_000_000;

/** The most parts a split table (`SyncedTable.splitBy`) becomes. */
export const MAX_PARTS = 100;

/** Columns whose values a split table's parts are counted for in one statement. */
const PRESENCE_COLUMNS = 32;

/** The most text one batch's values may come to, in characters. */
export const MAX_BATCH_BYTES = 32 * 1024 * 1024;

/** The most a place to go on from (`resume`, `mark`) may take as JSON, in characters. */
export const MAX_PLACE_BYTES = 64 * 1024;

/** How deep a place to go on from may nest. */
export const MAX_PLACE_DEPTH = 32;

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/**
 * A table's stage: beside the copy's tables, under a name no kind's table
 * can have, so a full read's can become the table by a change of name.
 */
const stageName = (name: string) => `${RESERVED_PREFIX}_stage ${name}`;
const stageTable = (name: string) => `${WORK}.main.${quote(stageName(name))}`;
const keysTable = (name: string) => `${PROGRESS}.${quote(`keys ${name}`)}`;
/** The values a split table's full read has found of the column it is split by. */
const partsTable = (name: string) => `${PROGRESS}.${quote(`parts ${name}`)}`;
/** The store's temporary tables: in the temporary catalog, under names no kind's table can have. */
const temporary = (name: string) => `${RESERVED_PREFIX}_${name}`;
const temporaryTable = (name: string) => `temp.main.${quote(temporary(name))}`;

/** The DuckDB type a column is kept as. */
export function storedType(column: Pick<SyncedColumn, "type" | "scale">): string {
  switch (column.type) {
    case "text":
      return "VARCHAR";
    case "integer":
      return "BIGINT";
    case "number":
      return "DOUBLE";
    case "decimal":
      return `DECIMAL(38, ${Math.max(0, Math.min(38, column.scale ?? 0))})`;
    case "boolean":
      return "BOOLEAN";
    case "date":
      return "DATE";
    case "instant":
      return "TIMESTAMPTZ";
    case "json":
      return "JSON";
  }
}

const sameType = (a: SyncedColumn, b: SyncedColumn) => storedType(a) === storedType(b);

/**
 * The type that holds the values of two types of a column, never narrower
 * than either: the same type (a decimal with the larger scale), `integer`
 * within `decimal` or `number`, and `text` for any other two. Whether a
 * decimal's whole digits still fit beside the larger scale is the kind's
 * to know (it gives `text` when they do not).
 */
export function widerType(
  held: Pick<SyncedColumn, "type" | "scale">,
  given: Pick<SyncedColumn, "type" | "scale">,
): Pick<SyncedColumn, "type" | "scale"> {
  if (held.type === given.type) {
    return held.type === "decimal"
      ? { type: "decimal", scale: Math.max(held.scale ?? 0, given.scale ?? 0) }
      : { type: held.type };
  }
  for (const [narrow, wide] of [
    [held, given],
    [given, held],
  ] as const) {
    if (narrow.type === "integer" && wide.type === "decimal") {
      return { type: "decimal", scale: wide.scale ?? 0 };
    }
    if (narrow.type === "integer" && wide.type === "number") return { type: "number" };
  }
  return { type: "text" };
}

/**
 * SQL for a column's value as text: a decimal without the zeros its scale
 * pads it with (`12.50` in a column of scale 2 reads `12.5`, as the service
 * gave it), anything else as DuckDB writes it.
 */
function asText(column: Pick<SyncedColumn, "type" | "scale">, value: string): string {
  if (column.type === "decimal" && (column.scale ?? 0) > 0) {
    return `regexp_replace(regexp_replace(CAST(${value} AS VARCHAR), '0+$', ''), '\\.$', '')`;
  }
  return `CAST(${value} AS VARCHAR)`;
}

/** A column's name in what the service gives (rows, keys): its own, where the copy named it otherwise. */
const givenName = (column: SyncedColumn) => column.label ?? column.name;

/** `column` with `type` (and its scale, for a decimal). */
function withType(column: SyncedColumn, type: Pick<SyncedColumn, "type" | "scale">): SyncedColumn {
  const { scale: _, ...rest } = column;
  return type.type === "decimal"
    ? { ...rest, type: "decimal", scale: type.scale ?? 0 }
    : { ...rest, type: type.type };
}

/** A value as JSON text; whole numbers past a double's range keep every digit. */
function jsonText(value: SyncedValue): string {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(jsonText).join(",")}]`;
  return `{${Object.entries(value as Record<string, SyncedValue>)
    .map(([key, item]) => `${JSON.stringify(key)}:${jsonText(item)}`)
    .join(",")}}`;
}

/** JSON text with every object's keys in order: the same place always gives the same text. */
function canonicalText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalText).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, each]) => each !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonicalText(each)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Refuses a place to go on from (a batch's `resume`, a pull's `mark`) that
 * the application database could not keep or that is not JSON: too large,
 * too deep, a character `jsonb` refuses (NUL, half a surrogate pair), a
 * number that is not finite. Checked when a kind hands it over, so the
 * sync fails at once, naming the table, never after it read everything.
 */
export function checkPlace(table: string, value: unknown, what: "resume" | "mark"): void {
  const said =
    what === "resume"
      ? `where its pull of ${table} goes on from`
      : `where its next pull of ${table} starts`;
  const refuse = (why: string) =>
    new NoviError(
      "datasource-unavailable",
      `The service gave ${said} in a form Novi cannot keep (${why}), so the sync stopped. The copy before is kept.`,
    );
  const goodText = (text: string) => {
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code === 0) return false;
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = text.charCodeAt(index + 1);
        if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
        index++;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return false;
      }
    }
    return true;
  };
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 1 }];
  let seen = 0;
  while (stack.length > 0) {
    const { value: item, depth } = stack.pop() as { value: unknown; depth: number };
    if (++seen > MAX_PLACE_BYTES) throw refuse("it is too large");
    if (depth > MAX_PLACE_DEPTH) throw refuse(`it nests deeper than ${MAX_PLACE_DEPTH} levels`);
    if (item === null || typeof item === "boolean") continue;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw refuse("it holds a number that is not finite");
      continue;
    }
    if (typeof item === "string") {
      if (!goodText(item)) throw refuse("it holds a character that cannot be stored");
      continue;
    }
    if (Array.isArray(item)) {
      for (const each of item) stack.push({ value: each, depth: depth + 1 });
      continue;
    }
    if (typeof item === "object") {
      for (const [key, each] of Object.entries(item as Record<string, unknown>)) {
        if (!goodText(key)) throw refuse("it holds a character that cannot be stored");
        if (each !== undefined) stack.push({ value: each, depth: depth + 1 });
      }
      continue;
    }
    throw refuse("it is not JSON");
  }
  if (JSON.stringify(value ?? null).length > MAX_PLACE_BYTES) {
    throw refuse(`it is larger than ${MAX_PLACE_BYTES / 1024} KB`);
  }
}

const INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const WHOLE = /^-?\d+$/;

/**
 * A row's value as the text DuckDB converts to the column's type, checked
 * first so that a wrong value names its table and column. Null for missing.
 */
function textOf(
  table: string,
  column: SyncedColumn,
  value: SyncedValue | undefined,
): string | null {
  if (value === undefined || value === null) return null;
  const wrong = (why: string) =>
    new NoviError(
      "datasource-unavailable",
      `A value of ${givenName(column)} in ${table} is not ${why}, so the sync stopped. The service sent something Novi did not expect.`,
    );
  switch (column.type) {
    case "text":
      if (typeof value === "object") throw wrong("text");
      return String(value);
    case "integer":
      if (typeof value === "bigint") return value.toString();
      if (typeof value === "number" && Number.isInteger(value)) return String(value);
      if (typeof value === "string" && value.length <= 40 && WHOLE.test(value)) return value;
      throw wrong("a whole number");
    case "number":
    case "decimal":
      if (typeof value === "number" || typeof value === "bigint") return String(value);
      if (typeof value === "string" && value.trim() !== "") return value;
      throw wrong("a number");
    case "boolean":
      if (typeof value === "boolean") return value ? "true" : "false";
      throw wrong("true or false");
    case "date":
      if (typeof value === "string" && DAY.test(value)) return value;
      throw wrong("a day (YYYY-MM-DD)");
    case "instant":
      if (typeof value === "number" && Number.isFinite(value)) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) throw wrong("a time");
        return date.toISOString();
      }
      // A time without its offset could be read in any zone: it is refused, never guessed.
      if (typeof value === "string" && value.length <= 64 && INSTANT.test(value)) return value;
      throw wrong("a time with its offset from UTC");
    case "json":
      return typeof value === "string" ? value : jsonText(value);
  }
}

/** Refuses a declaration the store cannot keep: a kind's mistake, said as such. */
function checkTable(table: SyncedTable): void {
  const fail = (why: string) =>
    new NoviError(
      "internal",
      `The synced table "${table.label ?? table.name}" is declared wrongly: ${why}.`,
    );
  if (table.columns.length > MAX_COLUMNS) {
    throw new NoviError(
      "datasource-unavailable",
      `The table ${table.label ?? table.name} has ${table.columns.length.toLocaleString("en-US")} columns, more than Novi keeps in one table of a copy (${MAX_COLUMNS.toLocaleString("en-US")}), so the sync stopped. The copy before is kept.`,
    );
  }
  const seen = new Set<string>();
  for (const column of table.columns) {
    const folded = column.name.toLowerCase();
    if (seen.has(folded)) throw fail(`two columns are named "${givenName(column)}"`);
    seen.add(folded);
  }
  const byName = new Map(table.columns.map((column) => [column.name, column]));
  if (table.key.length === 0) throw fail("it has no key");
  if (
    table.splitBy !== undefined &&
    table.key.some((key) => {
      const column = byName.get(key);
      return column !== undefined && givenName(column) === table.splitBy;
    })
  ) {
    throw fail(`it is split by "${table.splitBy}", which is part of its key`);
  }
  for (const key of table.key) {
    const column = byName.get(key);
    if (!column || column.lookup) throw fail(`its key column "${key}" is not one of its columns`);
  }
  for (const relation of table.relations ?? []) {
    if (!byName.has(relation.column)) {
      throw fail(`the relation on "${relation.column}" is not on one of its columns`);
    }
  }
  for (const column of table.columns) {
    if (!column.lookup) continue;
    if (!(table.relations ?? []).some((relation) => relation.column === column.lookup?.via)) {
      throw fail(`"${column.name}" looks up through "${column.lookup.via}", which is no relation`);
    }
  }
}

/** The columns rows give values for (lookups are the store's own). */
const pulledColumns = (table: SyncedTable) => table.columns.filter((column) => !column.lookup);

/** `CAST(source.column AS type)` for each column, in order. */
const casts = (columns: readonly SyncedColumn[], source: string) =>
  columns.map((column) => `CAST(${source}.${quote(column.name)} AS ${storedType(column)})`);

/** Whether `error` is DuckDB refusing a value it was asked to convert. */
const conversionError = (error: unknown) =>
  /Conversion Error|Could not convert|Invalid Input Error/i.test(messageOf(error));

/** Whether `error` is DuckDB refusing a key twice. */
const duplicateError = (error: unknown) =>
  /Constraint Error|duplicate key|PRIMARY KEY/i.test(messageOf(error));

/** A column with the copy's name `name`, keeping the service's own as its label when it differs. */
function named(column: SyncedColumn, name: string): SyncedColumn {
  const given = givenName(column);
  const { label: _, ...rest } = column;
  return given === name ? { ...rest, name } : { ...rest, name, label: given };
}

/**
 * A table a kind declared, with the copy's names: for it, its columns, its
 * relations (through `tables`, the copy's names of the other tables, and
 * `columnsOf`, theirs of their columns), and its lookups. `taken`: names an
 * open table already has that this declaration does not give.
 */
function inCopy(
  declared: SyncedTable,
  tables: ReadonlyMap<string, string>,
  columnsOf: (table: string) => ReadonlyMap<string, string>,
  taken: readonly string[] = [],
): SyncedTable {
  const columns = copyNames(
    declared.columns.map((column) => column.name),
    taken,
  );
  const col = (name: string) => columns.get(name) ?? name;
  const name = tables.get(declared.name) ?? declared.name;
  return {
    ...declared,
    name,
    ...(name === declared.name ? {} : { label: declared.name }),
    columns: declared.columns.map((column) =>
      named(
        {
          ...column,
          ...(column.lookup
            ? {
                lookup: {
                  via: col(column.lookup.via),
                  column:
                    columnsOf(
                      (declared.relations ?? []).find((each) => each.column === column.lookup?.via)
                        ?.table ?? "",
                    ).get(column.lookup.column) ?? column.lookup.column,
                },
              }
            : {}),
        },
        col(column.name),
      ),
    ),
    key: declared.key.map(col),
    ...(declared.relations
      ? {
          relations: declared.relations.map((relation) => ({
            ...relation,
            column: col(relation.column),
            table: tables.get(relation.table) ?? relation.table,
            references: columnsOf(relation.table).get(relation.references) ?? relation.references,
          })),
        }
      : {}),
  };
}

/**
 * A working copy: the file a sync writes, the next generation of a data
 * source's copy. Open it with `WorkingCopy.open`, say which tables the
 * service has with `declare`, read each table with `start`, `begin`,
 * `write`, and `end`, then `finish` it, or `close` it to go on later.
 */
export class WorkingCopy {
  readonly file: string;
  readonly #instance: DuckDBInstance;
  readonly #connection: DuckDBConnection;
  /** By the copy's name of each table. */
  readonly #states: Map<string, TableState>;
  /** The copy's name of each table the service has, by the service's. */
  #tables = new Map<string, string>();
  /** The copy's names of each table's columns, by the service's table and column names. */
  #columns = new Map<string, Map<string, string>>();
  readonly #baseMemoryMb: number;
  #memoryMb: number;
  #closed = false;

  private constructor(
    file: string,
    instance: DuckDBInstance,
    connection: DuckDBConnection,
    states: Map<string, TableState>,
    memoryMb: number,
  ) {
    this.file = file;
    this.#instance = instance;
    this.#connection = connection;
    this.#states = states;
    this.#baseMemoryMb = memoryMb;
    this.#memoryMb = memoryMb;
  }

  /**
   * Opens the working file, going on with it when it exists, or making it
   * from `base`. Refuses any file not named as a working copy's (`work-…`):
   * a published copy is never opened for writing. A working copy whose
   * record of its progress is of another version (`WORKING_VERSION`) is
   * refused too (`isOtherWorkingCopy`): the server begins another.
   */
  static async open(options: WorkingCopyOptions): Promise<WorkingCopy> {
    if (!basename(options.file).startsWith("work-")) {
      throw new NoviError(
        "internal",
        "Novi writes only a working copy of a synced source, never a copy questions read.",
      );
    }
    const exists = await stat(options.file).then(
      () => true,
      () => false,
    );
    if (!exists && options.base !== null) {
      // A clone where the file system makes one (APFS, Btrfs, XFS); a copy elsewhere.
      await copyFile(options.base.file, options.file, constants.COPYFILE_FICLONE);
    }
    const memoryMb = options.memoryLimitMb ?? WRITER_MEMORY_MB;
    const instance = await DuckDBInstance.create(":memory:", {
      autoinstall_known_extensions: "false",
      autoload_known_extensions: "false",
      allow_community_extensions: "false",
      allow_unsigned_extensions: "false",
      memory_limit: `${memoryMb}MB`,
      temp_directory: options.tempDirectory,
      threads: "2",
    });
    const connection = await instance.connect();
    try {
      // The file is attached rather than opened so its row groups can be small: writing one
      // holds a block of each column at once (see `KIB_PER_COLUMN`).
      await connection
        .run(
          `ATTACH '${options.file.replaceAll("'", "''")}' AS ${WORK} (ROW_GROUP_SIZE ${ROW_GROUP_ROWS})`,
        )
        .catch((error: unknown) => {
          throw new NoviError(
            "unavailable",
            /lock/i.test(messageOf(error))
              ? "Another sync is still writing this data source's next copy. Try again in a minute."
              : `Novi could not open the data source's next copy: ${messageOf(error).split("\n")[0]}`,
          );
        });
      await connection.run(`USE ${WORK}`);
      await connection.run("SET write_buffer_row_group_count = 1");
      await connection.run("SET TimeZone = 'UTC'");
      if (exists) {
        const versions = (
          await connection.runAndReadAll(
            `SELECT count(*) FROM duckdb_tables() WHERE schema_name = '${PROGRESS}' AND table_name = 'version'`,
          )
        ).getRowsJson();
        const found = Number(versions[0]?.[0] ?? 0) > 0;
        const version = found
          ? Number(
              (
                await connection.runAndReadAll(`SELECT max(version) FROM ${PROGRESS}.version`)
              ).getRowsJson()[0]?.[0] ?? 0,
            )
          : 0;
        if (version !== WORKING_VERSION) throw otherWorkingCopy();
      }
      await connection.run(`CREATE SCHEMA IF NOT EXISTS ${PROGRESS}`);
      await connection.run(`CREATE TABLE IF NOT EXISTS ${PROGRESS}.version (version INTEGER)`);
      if (!exists) {
        await connection.run(`INSERT INTO ${PROGRESS}.version VALUES (${WORKING_VERSION})`);
      }
      await connection.run(
        `CREATE TABLE IF NOT EXISTS ${PROGRESS}.progress (name VARCHAR PRIMARY KEY, state VARCHAR NOT NULL)`,
      );
      await connection.run(
        `CREATE TABLE IF NOT EXISTS ${PROGRESS}.seen (name VARCHAR, place VARCHAR, PRIMARY KEY (name, place))`,
      );
      const rows = (
        await connection.runAndReadAll(`SELECT name, state FROM ${PROGRESS}.progress`)
      ).getRowsJson();
      const states = new Map<string, TableState>();
      for (const [name, state] of rows) {
        states.set(String(name), JSON.parse(String(state)) as TableState);
      }
      if (rows.length === 0 && !exists && options.base !== null) {
        // A new working copy starts from what the published copy holds and where its pulls ended.
        for (const table of options.base.declaration.tables) {
          const state: TableState = {
            table,
            mark: options.base.marks[table.name] ?? null,
            done: false,
            pull: null,
            rows: 0,
            seq: 0,
          };
          states.set(table.name, state);
          await connection.run(`INSERT INTO ${PROGRESS}.progress VALUES ($1, $2)`, [
            table.name,
            JSON.stringify(state),
          ]);
        }
      }
      return new WorkingCopy(options.file, instance, connection, states, memoryMb);
    } catch (error) {
      connection.closeSync();
      instance.closeSync();
      throw error;
    }
  }

  /** A table of the copy, as statements name it. */
  #mainTable(name: string): string {
    return `${WORK}.main.${quote(name)}`;
  }

  /** The rows written by this working copy so far, over every table. */
  get rows(): number {
    let total = 0;
    for (const state of this.#states.values()) total += state.rows;
    return total;
  }

  /** The tables this working copy has read, of those it holds. */
  get tablesDone(): number {
    let done = 0;
    for (const state of this.#states.values()) if (state.done) done++;
    return done;
  }

  /** Where each table's next pull starts, for the copy once published, by the copy's table names. */
  marks(): Record<string, Json> {
    const out: Record<string, Json> = {};
    for (const [name, state] of this.#states) out[name] = state.mark;
    return out;
  }

  async #run(sql: string, values?: DuckDBValue[]): Promise<void> {
    await this.#connection.run(sql, values);
  }

  async #save(name: string, state: TableState): Promise<void> {
    await this.#run(`INSERT OR REPLACE INTO ${PROGRESS}.progress (name, state) VALUES ($1, $2)`, [
      name,
      JSON.stringify(state),
    ]);
  }

  /** Runs `work` in one transaction; on failure the transaction and `name`'s state go back. */
  async #transaction<T>(name: string | null, work: () => Promise<T>): Promise<T> {
    const before =
      name === null ? undefined : structuredClone(this.#states.get(name) as TableState);
    await this.#run("BEGIN TRANSACTION");
    try {
      const result = await work();
      await this.#run("COMMIT");
      return result;
    } catch (error) {
      await this.#run("ROLLBACK").catch(() => {});
      if (name !== null && before !== undefined) this.#states.set(name, before);
      throw error;
    }
  }

  /** Gives the writer the memory a table of `columns` columns needs (see `KIB_PER_COLUMN`). */
  async #fit(columns: number): Promise<void> {
    const needed = Math.max(this.#baseMemoryMb, Math.ceil((columns * KIB_PER_COLUMN) / 1024));
    if (needed === this.#memoryMb) return;
    await this.#run(`SET memory_limit = '${needed}MB'`);
    this.#memoryMb = needed;
  }

  /** The copy's name of a table the service names `name`. */
  #nameOf(name: string): string {
    return this.#tables.get(name) ?? name;
  }

  /**
   * Says which tables the service has now: gives each, and each column, its
   * name in the copy, and drops the tables the service no longer has, with
   * the parts of a split table it no longer has.
   */
  async declare(tables: readonly SyncedTable[]): Promise<void> {
    this.#tables = copyNames(tables.map((table) => table.name));
    this.#columns = new Map(
      tables.map((table) => [table.name, copyNames(table.columns.map((column) => column.name))]),
    );
    const keep = new Set(this.#tables.values());
    /** Tables dropped with their rows; and tables this working copy reads again from nothing. */
    const drop = new Set<string>();
    const again = new Set<string>();
    for (const [name, state] of this.#states) {
      const partOf = state.table.partOf;
      if (!keep.has(partOf ?? name)) {
        drop.add(name);
      } else if (partOf !== undefined && keep.has(name)) {
        // A part gives way to a table the service names as it is named; the table it was
        // split from is read again, and names its parts anew.
        drop.add(name);
        again.add(partOf);
      }
    }
    for (const name of again) {
      await this.#transaction(null, async () => {
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
        await this.#run(`DROP TABLE IF EXISTS ${partsTable(name)}`);
        await this.#run(`DELETE FROM ${PROGRESS}.progress WHERE name = $1`, [name]);
        await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
      });
      this.#states.delete(name);
    }
    for (const name of drop) {
      await this.#transaction(null, async () => {
        await this.#run(`DROP TABLE IF EXISTS ${this.#mainTable(name)}`);
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
        await this.#run(`DROP TABLE IF EXISTS ${keysTable(name)}`);
        await this.#run(`DROP TABLE IF EXISTS ${partsTable(name)}`);
        await this.#run(`DELETE FROM ${PROGRESS}.progress WHERE name = $1`, [name]);
        await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
      });
      this.#states.delete(name);
    }
  }

  /**
   * Brings a table to its declaration as the service has it now, and says
   * where its next pull starts: with nothing (to read it in full) when it
   * is new, its key changed, or (unless it is open) a column was added or
   * retyped; with the unfinished pull of this working copy, if any.
   */
  async start(given: SyncedTable): Promise<TableStart> {
    if (!this.#tables.has(given.name)) {
      // Started without `declare`: named beside the tables it has.
      const names = copyNames([given.name], this.#tables.values());
      this.#tables.set(given.name, names.get(given.name) ?? given.name);
      this.#columns.set(given.name, copyNames(given.columns.map((column) => column.name)));
    }
    const name = this.#nameOf(given.name);
    const state = this.#states.get(name);
    const declaredNames = new Set(given.columns.map((column) => column.name));
    const taken =
      given.openColumns === true && state
        ? state.table.columns
            .filter((column) => !declaredNames.has(givenName(column)))
            .map((column) => column.name)
        : [];
    const declared = inCopy(
      given,
      this.#tables,
      (table) => this.#columns.get(table) ?? new Map(),
      taken,
    );
    checkTable(declared);
    if (state === undefined) {
      const fresh: TableState = {
        table: declared,
        mark: null,
        done: false,
        pull: null,
        rows: 0,
        seq: 0,
        declared: declared.columns,
      };
      await this.#fit(declared.columns.length);
      await this.#transaction(null, async () => {
        await this.#run(`DROP TABLE IF EXISTS ${this.#mainTable(name)}`);
        await this.#run(
          `CREATE TABLE ${this.#mainTable(name)} (${declared.columns
            .map((column) => `${quote(column.name)} ${storedType(column)}`)
            .join(", ")})`,
        );
        await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
        await this.#save(name, fresh);
      });
      this.#states.set(name, fresh);
      return { done: false, mark: null, resume: null, resumes: null };
    }
    if (state.done) return { done: true, mark: state.mark, resume: null, resumes: null };

    const held = new Map(state.table.columns.map((column) => [column.name, column]));
    const wanted = new Map(declared.columns.map((column) => [column.name, column]));
    const open = declared.openColumns === true;
    let readAgain = JSON.stringify(state.table.key) !== JSON.stringify(declared.key);
    const statements: string[] = [];
    const columns: SyncedColumn[] = [];
    if (readAgain) {
      statements.push(`DROP TABLE IF EXISTS ${this.#mainTable(name)}`);
      statements.push(
        `CREATE TABLE ${this.#mainTable(name)} (${declared.columns
          .map((column) => `${quote(column.name)} ${storedType(column)}`)
          .join(", ")})`,
      );
      columns.push(...declared.columns);
    } else {
      for (const column of declared.columns) {
        const had = held.get(column.name);
        if (had === undefined) {
          statements.push(
            `ALTER TABLE ${this.#mainTable(name)} ADD COLUMN ${quote(column.name)} ${storedType(column)}`,
          );
          if (!open && !column.lookup) readAgain = true;
        } else if (open && !column.lookup) {
          // Rows may have widened a column an open table declares: it is never narrowed again.
          const kept = withType(column, widerType(had, column));
          if (!sameType(had, kept)) {
            statements.push(
              `ALTER TABLE ${this.#mainTable(name)} ALTER COLUMN ${quote(column.name)} SET DATA TYPE ${storedType(kept)}`,
            );
          }
          columns.push(kept);
          continue;
        } else if (!sameType(had, column)) {
          statements.push(
            `ALTER TABLE ${this.#mainTable(name)} ALTER COLUMN ${quote(column.name)} SET DATA TYPE ${storedType(column)}`,
          );
          if (!open && !column.lookup) readAgain = true;
        }
        columns.push(column);
      }
      for (const column of state.table.columns) {
        if (wanted.has(column.name)) continue;
        // An open table keeps the columns its rows brought; any other drops what went away.
        if (open && !column.lookup) {
          columns.push(column);
          continue;
        }
        statements.push(`ALTER TABLE ${this.#mainTable(name)} DROP COLUMN ${quote(column.name)}`);
      }
    }
    const next: TableState = {
      ...state,
      table: { ...declared, columns },
      declared: declared.columns,
      ...(readAgain ? { mark: null, pull: null, seq: 0 } : {}),
    };
    checkTable(next.table);
    // A full read under way replaces the table when it ends, from its stage: the table is left
    // as it is meanwhile (an open table's columns are the stage's, not the table's, until then).
    const replacing =
      !readAgain && state.pull?.staged === true && state.pull.replaces.kind === "table";
    await this.#fit(columns.length);
    await this.#transaction(name, async () => {
      // A pull that was under way when the shape changed starts over in full.
      if (readAgain) {
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
        await this.#run(`DROP TABLE IF EXISTS ${keysTable(name)}`);
        await this.#run(`DROP TABLE IF EXISTS ${partsTable(name)}`);
        await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
      }
      if (!replacing) for (const statement of statements) await this.#run(statement);
      if (state.pull?.staged && !readAgain) {
        await this.#alignStage(name, next.table);
      }
      await this.#save(name, next);
    });
    this.#states.set(name, next);
    return {
      done: false,
      mark: next.mark,
      resume: next.pull?.resume ?? null,
      resumes: next.pull?.replaces ?? null,
    };
  }

  /** Brings a stage's columns to the table's, keeping its order column. */
  async #alignStage(name: string, table: SyncedTable): Promise<void> {
    const rows = (
      await this.#connection.runAndReadAll(
        `SELECT column_name, data_type FROM duckdb_columns() WHERE database_name = '${WORK}' AND schema_name = 'main' AND table_name = $1`,
        [stageName(name)],
      )
    ).getRowsJson();
    const staged = new Map(rows.map(([column, type]) => [String(column), String(type)]));
    for (const column of table.columns) {
      const type = staged.get(column.name);
      if (type === undefined) {
        await this.#run(
          `ALTER TABLE ${stageTable(name)} ADD COLUMN ${quote(column.name)} ${storedType(column)}`,
        );
      } else if (type !== storedType(column)) {
        await this.#run(
          `ALTER TABLE ${stageTable(name)} ALTER COLUMN ${quote(column.name)} SET DATA TYPE ${storedType(column)}`,
        );
      }
    }
    for (const column of staged.keys()) {
      if (column === SEQ || table.columns.some((each) => each.name === column)) continue;
      await this.#run(`ALTER TABLE ${stageTable(name)} DROP COLUMN ${quote(column)}`);
    }
  }

  /**
   * Begins a pull of a table that `start` said needs one, unless it goes on
   * with the pull in hand: rows that replace the whole table or a slice of
   * it are written to a stage until the pull ends.
   */
  async begin(given: string, replacesGiven: Replaces): Promise<void> {
    const name = this.#nameOf(given);
    const state = this.#need(name);
    const replaces: Replaces =
      replacesGiven.kind === "from"
        ? {
            ...replacesGiven,
            column:
              state.table.columns.find((column) => givenName(column) === replacesGiven.column)
                ?.name ?? replacesGiven.column,
          }
        : replacesGiven;
    if (state.pull !== null) {
      if (JSON.stringify(state.pull.replaces) !== JSON.stringify(replaces)) {
        throw new NoviError(
          "internal",
          `The pull of ${given} that went on replaces other rows than the pull it went on with.`,
        );
      }
      return;
    }
    if (replaces.kind === "from" && !state.table.columns.some((c) => c.name === replaces.column)) {
      throw new NoviError(
        "internal",
        `The pull of ${given} replaces rows by "${replacesGiven.kind === "from" ? replacesGiven.column : ""}", which is not one of its columns.`,
      );
    }
    if (state.table.splitBy !== undefined && replaces.kind !== "table") {
      throw new NoviError(
        "internal",
        `The pull of ${given} is not a full read, which is the only read a split table takes.`,
      );
    }
    const staged = replaces.kind !== "rows";
    const sweeps = replaces.kind === "rows" && replaces.sweep === true;
    // A full read keeps what it finds: it begins with the columns the kind declares, and its
    // rows bring the rest, with the types they hold this time.
    const table =
      replaces.kind === "table" && state.declared !== undefined
        ? { ...state.table, columns: state.declared }
        : state.table;
    const next: TableState = { ...state, table, pull: { replaces, resume: null, staged }, seq: 0 };
    await this.#fit(table.columns.length);
    await this.#transaction(name, async () => {
      await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
      if (sweeps) {
        await this.#run(`DROP TABLE IF EXISTS ${keysTable(name)}`);
        await this.#run(
          `CREATE TABLE ${keysTable(name)} (${table.key
            .map((key) => {
              const column = table.columns.find((each) => each.name === key) as SyncedColumn;
              return `${quote(key)} ${storedType(column)}`;
            })
            .join(", ")})`,
        );
      }
      if (staged) {
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
        await this.#run(
          `CREATE TABLE ${stageTable(name)} (${quote(SEQ)} BIGINT, ${table.columns
            .map((column) => `${quote(column.name)} ${storedType(column)}`)
            .join(", ")})`,
        );
      }
      await this.#run(`DROP TABLE IF EXISTS ${partsTable(name)}`);
      if (table.splitBy !== undefined) {
        await this.#run(`CREATE TABLE ${partsTable(name)} (value VARCHAR PRIMARY KEY)`);
      }
      await this.#save(name, next);
    });
    this.#states.set(name, next);
  }

  #need(name: string): TableState {
    const state = this.#states.get(name);
    if (state === undefined) throw new NoviError("internal", `No table ${name} was started.`);
    return state;
  }

  /**
   * Adds the columns a batch brings, and widens those it brings with
   * another type (`widerType`, never narrower), on the table and on its
   * stage; on the stage alone in a full read, whose end replaces the table.
   */
  async #addColumns(state: TableState, given: readonly SyncedColumn[]): Promise<void> {
    const name = state.table.name;
    const pull = state.pull;
    const targets = [
      ...(pull?.staged && pull.replaces.kind === "table" ? [] : [this.#mainTable(name)]),
      ...(pull?.staged ? [stageTable(name)] : []),
    ];
    const list = [...state.table.columns];
    const byGiven = new Map(list.map((column, index) => [givenName(column), index]));
    const fresh = copyNames(
      given.map((column) => column.name).filter((each) => !byGiven.has(each)),
      list.map((column) => column.name),
    );
    for (const raw of given) {
      const index = byGiven.get(raw.name);
      const had = index === undefined ? undefined : (list[index] as SyncedColumn);
      const offered = named(raw, had === undefined ? (fresh.get(raw.name) ?? raw.name) : had.name);
      // A column it has stays as it is unless the batch's type is wider; then it takes that
      // type, with what the batch says of it.
      const column = had === undefined ? offered : withType(offered, widerType(had, offered));
      if (had !== undefined && sameType(had, column)) continue;
      for (const target of targets) {
        await this.#run(
          had === undefined
            ? `ALTER TABLE ${target} ADD COLUMN ${quote(column.name)} ${storedType(column)}`
            : `ALTER TABLE ${target} ALTER COLUMN ${quote(column.name)} SET DATA TYPE ${storedType(column)}${
                column.type === "text" ? ` USING ${asText(had, quote(column.name))}` : ""
              }`,
        );
      }
      if (index === undefined) {
        byGiven.set(raw.name, list.length);
        list.push(column);
      } else {
        list[index] = column;
      }
    }
    state.table = { ...state.table, columns: list };
    checkTable(state.table);
    await this.#fit(list.length);
  }

  /**
   * Appends rows of text to one of the store's temporary tables, in chunks,
   * counting the text they come to against `MAX_BATCH_BYTES`.
   */
  async #stageText(
    table: string,
    given: string,
    columns: readonly string[],
    rows: { count: number; at(index: number): (string | null)[] },
  ): Promise<void> {
    await this.#run(
      `CREATE TEMP TABLE ${quote(temporary(table))} (${columns
        .map((column) => `${quote(column)} VARCHAR`)
        .join(", ")})`,
    );
    let bytes = 0;
    // Rows are made into text a chunk at a time, so a large batch is never held as text whole.
    const appender = await this.#connection.createAppender(temporary(table), "main", "temp");
    try {
      for (let start = 0; start < rows.count; start += CHUNK_ROWS) {
        const slice: (string | null)[][] = [];
        for (let index = start; index < Math.min(rows.count, start + CHUNK_ROWS); index++) {
          const row = rows.at(index);
          for (const value of row) bytes += value?.length ?? 0;
          if (bytes > MAX_BATCH_BYTES) {
            throw new NoviError(
              "datasource-unavailable",
              `A batch of ${given} came to more than Novi writes at once (${MAX_BATCH_BYTES / (1024 * 1024)} MB of values), so the sync stopped. The service sent more than Novi asked for.`,
            );
          }
          slice.push(row);
        }
        const chunk = DuckDBDataChunk.create(columns.map(() => VARCHAR));
        chunk.setColumns(columns.map((_, index) => slice.map((row) => row[index] ?? null)));
        appender.appendDataChunk(chunk);
      }
      appender.flushSync();
    } finally {
      appender.closeSync();
    }
  }

  /**
   * Writes one batch in one transaction with where the pull goes on from:
   * its new columns, its rows (to the stage, or replacing those of the same
   * key), and the keys it deletes. Returns how many rows it wrote.
   */
  async write(given: string, batch: PullBatch): Promise<number> {
    const name = this.#nameOf(given);
    const state = this.#need(name);
    const pull = state.pull;
    if (pull === null) throw new NoviError("internal", `No pull of ${given} was begun.`);
    if ((batch.deletes?.length ?? 0) > 0 && pull.replaces.kind !== "rows") {
      throw new NoviError(
        "internal",
        `A pull of ${given} that replaces a whole table or a slice of it cannot delete rows by key.`,
      );
    }
    checkPlace(given, batch.resume, "resume");
    const tooMuch = (what: string) =>
      new NoviError(
        "datasource-unavailable",
        `A batch of ${given} held ${batch.rows.length.toLocaleString("en-US")} rows, ${what}, so the sync stopped. The service sent more than Novi asked for.`,
      );
    const cells =
      batch.rows.length *
      Math.max(1, pulledColumns(state.table).length + (batch.columns?.length ?? 0));
    if (cells > MAX_BATCH_CELLS) {
      throw tooMuch(
        `${cells.toLocaleString("en-US")} places in all for ${(cells / batch.rows.length).toLocaleString("en-US")} columns, more than Novi writes at once (${MAX_BATCH_CELLS.toLocaleString("en-US")})`,
      );
    }
    let values =
      ((batch.deletes?.length ?? 0) + (batch.keys?.length ?? 0)) * state.table.key.length;
    for (const row of batch.rows) {
      for (const value of Object.values(row)) if (value !== undefined && value !== null) values++;
      if (values > MAX_BATCH_VALUES) break;
    }
    if (values > MAX_BATCH_VALUES) {
      throw tooMuch(
        `more than ${MAX_BATCH_VALUES.toLocaleString("en-US")} values in all, which is as many as Novi writes at once`,
      );
    }
    const place = createHash("sha256")
      .update(canonicalText(batch.resume ?? null))
      .digest("hex")
      .slice(0, 32);
    return this.#transaction(name, async () => {
      try {
        await this.#run(`INSERT INTO ${PROGRESS}.seen VALUES ($1, $2)`, [name, place]);
      } catch (error) {
        if (!duplicateError(error)) throw error;
        throw new NoviError(
          "datasource-unavailable",
          `The service led the sync of ${given} back to a place it had already read, so the sync stopped rather than read it again and again. The copy before is kept.`,
        );
      }
      if (batch.columns && batch.columns.length > 0) await this.#addColumns(state, batch.columns);
      const columns = pulledColumns(state.table);
      const keyColumns = state.table.key.map(
        (key) => state.table.columns.find((column) => column.name === key) as SyncedColumn,
      );
      const keyText = (key: SyncedKey) =>
        keyColumns.map((column) => textOf(given, column, key[givenName(column)]));
      if (batch.rows.length > 0) {
        const rows = batch.rows;
        await this.#stageText("batch", given, [SEQ, ...columns.map((c) => c.name)], {
          count: rows.length,
          at: (index: number) => {
            const row = rows[index] as SyncedRow;
            for (const key of keyColumns) {
              const value = row[givenName(key)];
              if (value === undefined || value === null) {
                throw new NoviError(
                  "datasource-unavailable",
                  `A row of ${given} has no ${givenName(key)}, which identifies its rows, so the sync stopped. The service sent something Novi did not expect.`,
                );
              }
            }
            return [
              String(state.seq + index),
              ...columns.map((column) => textOf(given, column, row[givenName(column)])),
            ];
          },
        });
        const list = columns.map((column) => quote(column.name)).join(", ");
        const converted = casts(columns, "b").join(", ");
        const keyOf = (source: string) => casts(keyColumns, source).join(", ");
        const batchTable = `${temporaryTable("batch")} b`;
        try {
          if (pull.staged) {
            await this.#run(
              `INSERT INTO ${stageTable(name)} (${quote(SEQ)}, ${list}) SELECT CAST(b.${quote(SEQ)} AS BIGINT), ${converted} FROM ${batchTable}`,
            );
          } else {
            await this.#run(
              `DELETE FROM ${this.#mainTable(name)} t WHERE EXISTS (SELECT 1 FROM ${batchTable} WHERE ${keyColumns
                .map(
                  (key) =>
                    `t.${quote(key.name)} = CAST(b.${quote(key.name)} AS ${storedType(key)})`,
                )
                .join(" AND ")})`,
            );
            await this.#run(
              `INSERT INTO ${this.#mainTable(name)} (${list}) SELECT ${converted} FROM ${batchTable} QUALIFY row_number() OVER (PARTITION BY ${keyOf("b")} ORDER BY CAST(b.${quote(SEQ)} AS BIGINT) DESC) = 1`,
            );
          }
        } catch (error) {
          if (!conversionError(error)) throw error;
          throw new NoviError(
            "datasource-unavailable",
            `A value in ${given} does not fit its column, so the sync stopped. The service sent something Novi did not expect.`,
          );
        } finally {
          await this.#run(`DROP TABLE IF EXISTS ${temporaryTable("batch")}`);
        }
        await this.#countParts(state, given);
      }
      const deletes = batch.deletes ?? [];
      if (deletes.length > 0) {
        await this.#stageText(
          "gone",
          given,
          keyColumns.map((column) => column.name),
          { count: deletes.length, at: (index) => keyText(deletes[index] as SyncedKey) },
        );
        try {
          await this.#run(
            `DELETE FROM ${this.#mainTable(name)} t WHERE EXISTS (SELECT 1 FROM ${temporaryTable("gone")} g WHERE ${keyColumns
              .map(
                (key) => `t.${quote(key.name)} = CAST(g.${quote(key.name)} AS ${storedType(key)})`,
              )
              .join(" AND ")})`,
          );
        } finally {
          await this.#run(`DROP TABLE IF EXISTS ${temporaryTable("gone")}`);
        }
      }
      const keys = batch.keys ?? [];
      if (keys.length > 0) {
        if (!(pull.replaces.kind === "rows" && pull.replaces.sweep === true)) {
          throw new NoviError(
            "internal",
            `A pull of ${given} that does not sweep listed the keys the service has.`,
          );
        }
        await this.#stageText(
          "keys",
          given,
          keyColumns.map((column) => column.name),
          { count: keys.length, at: (index) => keyText(keys[index] as SyncedKey) },
        );
        try {
          await this.#run(
            `INSERT INTO ${keysTable(name)} SELECT ${casts(keyColumns, "k").join(", ")} FROM ${temporaryTable("keys")} k`,
          );
        } finally {
          await this.#run(`DROP TABLE IF EXISTS ${temporaryTable("keys")}`);
        }
      }
      state.rows += batch.rows.length;
      state.seq += batch.rows.length;
      pull.resume = batch.resume;
      await this.#save(name, state);
      return batch.rows.length;
    });
  }

  /**
   * For a split table, adds the values of the column it is split by that
   * the rows just staged bring (from `state.seq` on) to those its pull has
   * found, and fails once they are more than `MAX_PARTS`: early, rather than
   * after reading the whole table.
   */
  async #countParts(state: TableState, given: string): Promise<void> {
    const name = state.table.name;
    const split = state.table.columns.find((column) => givenName(column) === state.table.splitBy);
    if (split === undefined || state.pull?.staged !== true) return;
    const value = asText(split, `s.${quote(split.name)}`);
    await this.#run(
      `INSERT INTO ${partsTable(name)} SELECT DISTINCT ${value} FROM ${stageTable(name)} s WHERE s.${quote(SEQ)} >= $1 AND s.${quote(split.name)} IS NOT NULL ON CONFLICT DO NOTHING`,
      [state.seq],
    );
    const found = Number(
      (
        await this.#connection.runAndReadAll(`SELECT count(*) FROM ${partsTable(name)}`)
      ).getRowsJson()[0]?.[0] ?? 0,
    );
    if (found > MAX_PARTS) throw tooManyParts(given, givenName(split));
  }

  /**
   * Leaves only the last row of each key in a table's stage, found from the
   * key and the order alone: a window over every column of a wide table
   * needs more memory than the writer has.
   */
  async #keepLast(name: string, table: SyncedTable): Promise<void> {
    const stage = stageTable(name);
    await this.#run(
      `DELETE FROM ${stage} WHERE ${quote(SEQ)} IN (SELECT ${quote(SEQ)} FROM (SELECT ${quote(SEQ)}, row_number() OVER (PARTITION BY ${table.key.map(quote).join(", ")} ORDER BY ${quote(SEQ)} DESC) AS n FROM ${stage}) WHERE n > 1)`,
    );
  }

  /**
   * Replaces a table read in full with the last row of each key its stage
   * holds: with the columns that hold a value, for an open table (and
   * every column it declares); or as its parts, for a split table, each
   * with its key and the columns its rows hold. Returns the parts made and
   * those of before, whose tables this read did not make again, dropped.
   */
  async #replaceFromStage(
    name: string,
    given: string,
    state: TableState,
  ): Promise<{ made: TableState[]; dropped: string[] }> {
    const table = state.table;
    const columns = table.columns;
    const key = new Set(table.key);
    const stage = stageTable(name);
    const one = async (sql: string, values: DuckDBValue[] = []) =>
      (await this.#connection.runAndReadAll(sql, values)).getRowsJson();
    await this.#keepLast(name, table);
    const declared = new Set((state.declared ?? columns).map((column) => column.name));
    // What may be left out of what is made: the columns an open table found (not those it
    // declares); every column but the key, of each part of a split table.
    const optional = columns.filter(
      (column) =>
        !key.has(column.name) &&
        !column.lookup &&
        (table.splitBy !== undefined || (table.openColumns === true && !declared.has(column.name))),
    );
    const counts = optional.map((column) => `count(${quote(column.name)})`);
    /** The columns of `columns` that hold a value where `held[i]` counts `optional[i]`'s. */
    const holding = (held: readonly unknown[], leaveOut?: SyncedColumn) => {
      const empty = new Set(optional.filter((_, index) => Number(held[index] ?? 0) === 0));
      return columns.filter(
        (column) => !empty.has(column) && (column !== leaveOut || key.has(column.name)),
      );
    };
    const before = [...this.#states.values()].filter((each) => each.table.partOf === name);
    const made: TableState[] = [];
    await this.#run(`DROP TABLE IF EXISTS ${this.#mainTable(name)}`);
    if (table.splitBy === undefined) {
      const held: unknown[] = [];
      for (let at = 0; at < counts.length; at += PRESENCE_COLUMNS) {
        const some = counts.slice(at, at + PRESENCE_COLUMNS);
        held.push(...((await one(`SELECT ${some.join(", ")} FROM ${stage}`))[0] ?? []));
      }
      const kept = holding(held);
      // The stage becomes the table: copying it would hold a block of each column twice over.
      for (const column of [
        SEQ,
        ...columns.filter((each) => !kept.includes(each)).map((each) => each.name),
      ]) {
        await this.#run(`ALTER TABLE ${stage} DROP COLUMN ${quote(column)}`);
      }
      await this.#run(`ALTER TABLE ${stage} RENAME TO ${quote(name)}`);
      state.table = { ...table, columns: kept };
    } else {
      const split = columns.find((column) => givenName(column) === table.splitBy);
      if (split === undefined) {
        const rows = Number((await one(`SELECT count(*) FROM ${stage}`))[0]?.[0] ?? 0);
        if (rows > 0) {
          throw new NoviError(
            "datasource-unavailable",
            `No row of ${given} has ${table.splitBy}, which it is split by, so the sync stopped. Check the name it is split by. The copy before is kept.`,
          );
        }
      } else {
        made.push(...(await this.#makeParts(name, given, state, split, optional, holding, before)));
      }
    }
    const dropped = before
      .map((old) => old.table.name)
      .filter((old) => !made.some((each) => each.table.name === old));
    for (const old of dropped) {
      await this.#run(`DROP TABLE IF EXISTS ${this.#mainTable(old)}`);
      await this.#run(`DELETE FROM ${PROGRESS}.progress WHERE name = $1`, [old]);
    }
    await this.#run(`DROP TABLE IF EXISTS ${partsTable(name)}`);
    return { made, dropped };
  }

  /**
   * Makes a table of the copy for each value of `split` in a full read's
   * last rows (its stage, once only the last row of each key is left), saving each as read: named `<table> <value>`
   * as the service would (`<table> without <column>` for rows without
   * one), keeping the name it had in the copy before.
   */
  async #makeParts(
    name: string,
    given: string,
    state: TableState,
    split: SyncedColumn,
    optional: readonly SyncedColumn[],
    holding: (held: readonly unknown[], leaveOut?: SyncedColumn) => SyncedColumn[],
    before: readonly TableState[],
  ): Promise<TableState[]> {
    const table = state.table;
    const stage = stageTable(name);
    const value = asText(split, quote(split.name));
    const read = async (sql: string) => (await this.#connection.runAndReadAll(sql)).getRowsJson();
    const values = (
      await read(
        `SELECT ${value} FROM ${stage} GROUP BY 1 ORDER BY 1 NULLS LAST LIMIT ${MAX_PARTS + 2}`,
      )
    ).map((row) => row[0] ?? null);
    if (values.filter((part) => part !== null).length > MAX_PARTS) {
      throw tooManyParts(given, givenName(split));
    }
    // Which columns each part's rows hold, counted a few dozen columns at a time: one count of
    // every column of a wide table at once needs more memory than the writer has.
    const counts = new Map(values.map((part) => [JSON.stringify(part), [] as unknown[]]));
    for (let at = 0; at < optional.length; at += PRESENCE_COLUMNS) {
      const some = optional.slice(at, at + PRESENCE_COLUMNS);
      for (const row of await read(
        `SELECT ${value}, ${some.map((column) => `count(${quote(column.name)})`).join(", ")} FROM ${stage} GROUP BY 1`,
      )) {
        counts.get(JSON.stringify(row[0] ?? null))?.push(...row.slice(1));
      }
    }
    const parts = values.map((part) => [part, ...(counts.get(JSON.stringify(part)) ?? [])]);
    const source = table.label ?? table.name;
    const column = givenName(split);
    const serviceName = (part: unknown) =>
      part === null ? `${source} without ${column}` : `${source} ${String(part)}`;
    // A part keeps its name in the copy from one read to the next; a new one takes a free one.
    const reuse = new Map(
      before.map((each) => [each.table.label ?? each.table.name, each.table.name]),
    );
    const others = [...this.#states.keys()].filter(
      (each) => !before.some((part) => part.table.name === each),
    );
    const fresh = copyNames(
      parts.map((part) => serviceName(part[0])).filter((each) => !reuse.has(each)),
      [...others, ...this.#tables.values(), ...reuse.values()],
    );
    const shown = (text: string) =>
      Array.from(text).length > 120 ? `${Array.from(text).slice(0, 119).join("")}…` : text;
    const made: TableState[] = [];
    for (const part of parts) {
      const label = serviceName(part[0]);
      const partName = reuse.get(label) ?? fresh.get(label) ?? label;
      const kept = holding(part.slice(1), split);
      const names = new Set(kept.map((each) => each.name));
      // A part is copied from the stage: a block of each of its columns read, and one written.
      await this.#fit(2 * kept.length);
      await this.#run(`DROP TABLE IF EXISTS ${this.#mainTable(partName)}`);
      await this.#run(
        `CREATE TABLE ${this.#mainTable(partName)} AS SELECT ${kept.map((each) => quote(each.name)).join(", ")} FROM ${stage} WHERE ${
          part[0] === null ? `${quote(split.name)} IS NULL` : `${value} = $1`
        }`,
        part[0] === null ? [] : [String(part[0])],
      );
      const partTable: SyncedTable = {
        name: partName,
        ...(partName === label ? {} : { label }),
        description:
          part[0] === null
            ? `The rows of ${source} without ${column}.`
            : `The rows of ${source} whose ${column} is ${shown(String(part[0]))}.`,
        columns: kept,
        key: table.key,
        ...(table.relations
          ? { relations: table.relations.filter((relation) => names.has(relation.column)) }
          : {}),
        openColumns: true,
        partOf: name,
      };
      checkTable(partTable);
      const partState: TableState = {
        table: partTable,
        mark: null,
        done: true,
        pull: null,
        rows: 0,
        seq: 0,
      };
      await this.#save(partName, partState);
      made.push(partState);
    }
    return made;
  }

  /**
   * Ends a table's pull: a staged one replaces the table, or its slice, with
   * the last row of each key; the table is then read for this working copy,
   * and its next pull starts from `end.mark`.
   */
  async end(given: string, end: PullEnd): Promise<void> {
    const name = this.#nameOf(given);
    const state = this.#need(name);
    checkPlace(given, end.mark, "mark");
    const pull = state.pull;
    let parts: { made: TableState[]; dropped: string[] } | null = null;
    await this.#transaction(name, async () => {
      if (pull?.staged) {
        const columns = state.table.columns;
        const list = columns.map((column) => quote(column.name)).join(", ");
        if (pull.replaces.kind === "table") {
          parts = await this.#replaceFromStage(name, given, state);
        } else if (pull.replaces.kind === "from") {
          const from = pull.replaces;
          const column = columns.find((each) => each.name === from.column) as SyncedColumn;
          await this.#run(
            `DELETE FROM ${this.#mainTable(name)} t WHERE t.${quote(column.name)} >= CAST($1 AS ${storedType(column)}) OR EXISTS (SELECT 1 FROM ${stageTable(name)} s WHERE ${state.table.key
              .map((each) => `s.${quote(each)} = t.${quote(each)}`)
              .join(" AND ")})`,
            [textOf(given, column, from.value)],
          );
          await this.#keepLast(name, state.table);
          await this.#run(
            `INSERT INTO ${this.#mainTable(name)} (${list}) SELECT ${list} FROM ${stageTable(name)}`,
          );
        }
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
      }
      if (pull?.replaces.kind === "rows" && pull.replaces.sweep === true) {
        // Rows whose key the service no longer listed are gone.
        await this.#run(
          `DELETE FROM ${this.#mainTable(name)} t WHERE NOT EXISTS (SELECT 1 FROM ${keysTable(name)} k WHERE ${state.table.key
            .map((key) => `k.${quote(key)} = t.${quote(key)}`)
            .join(" AND ")})`,
        );
        await this.#run(`DROP TABLE ${keysTable(name)}`);
      }
      await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
      state.pull = null;
      state.done = true;
      state.mark = end.mark;
      state.seq = 0;
      await this.#save(name, state);
    });
    // The parts' states follow what the transaction committed.
    const committed = parts as { made: TableState[]; dropped: string[] } | null;
    for (const old of committed?.dropped ?? []) this.#states.delete(old);
    for (const part of committed?.made ?? []) this.#states.set(part.table.name, part);
  }

  /**
   * Finishes the working copy: fills the columns looked up from related
   * tables, drops what only the sync used, and writes it to disk. Returns
   * the declaration of its tables, for beside the file. The copy is then
   * closed, and ready to publish.
   */
  async finish(): Promise<CopyDeclaration> {
    // A split table is kept as its parts only.
    const tables = [...this.#states.values()]
      .map((state) => state.table)
      .filter((table) => table.splitBy === undefined);
    const byName = new Map(tables.map((table) => [table.name, table]));
    // Rows whose owner is gone go with it; a row that names no owner stays.
    for (const table of tables) {
      for (const relation of table.relations ?? []) {
        if (!relation.owner || !byName.has(relation.table)) continue;
        await this.#run(
          `DELETE FROM ${this.#mainTable(table.name)} t WHERE t.${quote(relation.column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${this.#mainTable(relation.table)} r WHERE r.${quote(relation.references)} = t.${quote(relation.column)})`,
        );
      }
    }
    for (const table of tables) {
      for (const column of table.columns) {
        if (!column.lookup) continue;
        const relation = (table.relations ?? []).find((each) => each.column === column.lookup?.via);
        const related = relation ? byName.get(relation.table) : undefined;
        const source = related?.columns.find((each) => each.name === column.lookup?.column);
        if (!relation || !related || !source) {
          await this.#run(`UPDATE ${this.#mainTable(table.name)} SET ${quote(column.name)} = NULL`);
          continue;
        }
        await this.#run(
          `UPDATE ${this.#mainTable(table.name)} SET ${quote(column.name)} = (SELECT CAST(r.${quote(source.name)} AS ${storedType(column)}) FROM ${this.#mainTable(related.name)} r WHERE r.${quote(relation.references)} = ${this.#mainTable(table.name)}.${quote(relation.column)} LIMIT 1)`,
        );
      }
    }
    const stages = (
      await this.#connection.runAndReadAll(
        `SELECT table_name FROM duckdb_tables() WHERE database_name = '${WORK}' AND schema_name = 'main' AND starts_with(table_name, $1)`,
        [stageName("")],
      )
    ).getRowsJson();
    for (const [stage] of stages)
      await this.#run(`DROP TABLE ${WORK}.main.${quote(String(stage))}`);
    await this.#run(`DROP SCHEMA ${PROGRESS} CASCADE`);
    await this.#run("CHECKPOINT");
    this.close();
    return { version: COPY_VERSION, tables };
  }

  /** Closes the working copy; what it has written stays for the next sync to go on with. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#connection.closeSync();
    this.#instance.closeSync();
  }
}

/** The error a split table of more than `MAX_PARTS` parts fails with. */
function tooManyParts(table: string, column: string): NoviError {
  return new NoviError(
    "datasource-unavailable",
    `Splitting ${table} by ${column} would make more than ${MAX_PARTS} tables, so the sync stopped. Split it by a column with fewer values, such as the kind of each row. The copy before is kept.`,
  );
}

/** The error `WorkingCopy.open` refuses a working copy of another version with. */
function otherWorkingCopy(): NoviError {
  return new NoviError(
    "conflict",
    "This data source's unfinished copy was written by another release of Novi.",
    { details: { workingCopy: "other-version" } },
  );
}

/** Whether `error` is `WorkingCopy.open` refusing a working copy of another version: begin another. */
export function isOtherWorkingCopy(error: unknown): boolean {
  return (
    error instanceof NoviError &&
    error.code === "conflict" &&
    error.details?.workingCopy === "other-version"
  );
}
