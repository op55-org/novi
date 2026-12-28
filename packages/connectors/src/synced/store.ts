import { createHash } from "node:crypto";
import { constants, copyFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { DuckDBConnection, DuckDBInstance, DuckDBValue } from "@duckdb/node-api";
import {
  canonicalJson,
  DUCKDB_KEY_TYPES,
  isNoviError,
  isStorable,
  type Json,
  keyMatch,
  NoviError,
} from "@novi/core/engine";
import { duckdbColumnType } from "../drivers/duckdb/column-type.ts";
import { messageOf } from "../errors.ts";
import { loadFile } from "./delimited.ts";
import { copyNames, RESERVED_PREFIX } from "./names.ts";
import type {
  PullBatch,
  PullEnd,
  Replaces,
  SyncedColumn,
  SyncedKey,
  SyncedRelation,
  SyncedRow,
  SyncedTable,
  SyncedValue,
} from "./types.ts";

/**
 * The store of synced sources: one DuckDB file per copy of a data source.
 *
 * A sync never writes a file a question reads. It writes a **working
 * copy**: a new file, which questions never see, begun in one of three ways:
 *
 * | The published copy's tables | The working copy begins |
 * | --- | --- |
 * | None has a mark: each will be read in full | Empty |
 * | One that keeps every row (`allRows`) has none, others have | Empty, and `start` copies the rows of each table with a mark |
 * | They have, and the file has grown past `GROWN` | The same |
 * | Any other | As a copy of the file (a cheap clone where the file system has one) |
 *
 * So a table that keeps every row leaves nothing in the next copy's blocks
 * once it is gone or read again in full. Once every table is read, the working copy is finished (`finish`) and the server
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
  /** The name the copy was finished under (`WorkingCopy.finish`), as its file says too. */
  name?: string | undefined;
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
  /** Its rows are in the published copy alone so far: `start` copies them. */
  published?: true | undefined;
}

/** What a table's next pull starts from. */
export interface TableStart {
  /** The table has been read by this working copy already. */
  done: boolean;
  mark: Json | null;
  resume: Json | null;
  resumes: Replaces | null;
  /** See `PullRequest.rows`. */
  rows?: number | undefined;
}

export interface WorkingCopyOptions {
  /** Only these opaque ids may be handed to the writer by a pull. */
  files?: Record<string, string> | undefined;
  /** The working file (named `work-…`): gone on with when it exists, else made from `base`. */
  file: string;
  /**
   * The published copy to start from: its file, declaration, and the marks
   * its pulls ended with, of those the next pulls go on from. Null to start
   * from nothing (a first sync, or one that starts the copy over). With
   * `name`, nothing is kept unless the file and the declaration both say
   * they were finished under that name (`finish`) and hold the same tables:
   * another copy's may have been put in the place of either.
   */
  base: {
    file: string;
    declaration: CopyDeclaration;
    marks: Record<string, Json>;
    name?: string | undefined;
  } | null;
  /** A folder of the data source's own for DuckDB's temporary files. */
  tempDirectory: string;
  /** The least memory the writer uses, in megabytes; `WRITER_MEMORY_MB` when absent. */
  memoryLimitMb?: number | undefined;
}

/** A table's mark, or null: a table may be named as something every object inherits is (`constructor`). */
export const markOf = (marks: Readonly<Record<string, Json>>, name: string): Json | null =>
  Object.hasOwn(marks, name) ? (marks[name] ?? null) : null;

const PROGRESS = `${RESERVED_PREFIX}_sync`;
const SEQ = `${RESERVED_PREFIX}_seq`;
/** The catalog the published copy is attached as while rows are copied from it. */
const PUBLISHED = `${RESERVED_PREFIX}_published`;
/**
 * What a finished copy says which it is by: a macro, which takes no block
 * of the file and is in no list of its tables, people's SQL included.
 */
const IDENTITY = `main.${RESERVED_PREFIX}_copy`;
/** What a copy says its file's bytes were by when it was last written whole; a clone says it on. */
const WHOLE_BYTES = `${RESERVED_PREFIX}_whole`;
/**
 * A file whose rows were only added to is written whole again once it is
 * more than `times` what it was then, and more than `bytes`: each addition
 * leaves blocks part empty (about 130 KB for one of 4,096 rows). So the
 * additions that made it grow share the cost, and it stays within that.
 */
const GROWN = { times: 2, bytes: 4 * 1024 ** 2 };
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

/** The most memory the writer can request for a table. */
export const WIDEST_WRITER_MB = Math.ceil((KIB_PER_COLUMN * MAX_COLUMNS) / 1024);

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

/**
 * The columns one transaction adds or retypes. DuckDB keeps every version
 * of a table an `ALTER` makes until its transaction ends (measured: about
 * 600 bytes a column of the table, each), and holds a new column's empty
 * values until a checkpoint: so columns go this many to a transaction,
 * with a checkpoint between one group and the next. 1,998 columns at once,
 * onto a stage of 50,000 rows: 2.8 s and 306 MB this way; in one
 * transaction, out of memory past 1.1 GB.
 */
const ALTER_GROUP = 16;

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
    case "local":
      return "TIMESTAMP";
    case "instant":
      return "TIMESTAMPTZ";
    case "json":
      return "JSON";
  }
}

/** Check the whole declaration before a deletion, including a declaration
 * widened by an open table while its rows were read. A service can omit a
 * related table entirely, in which case there is no lookup or pruning. */
function relationComparisons(tables: readonly SyncedTable[]) {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const comparisons = new Map<SyncedRelation, (source: string) => string>();
  const kind = (column: SyncedColumn) => {
    const databaseType = storedType(column);
    return { databaseType, baseType: duckdbColumnType(databaseType).baseType };
  };
  for (const table of tables) {
    for (const relation of table.relations ?? []) {
      const other = byName.get(relation.table);
      if (!other) continue;
      const a = table.columns.find((c) => c.name === relation.column);
      const b = other.columns.find((c) => c.name === relation.references);
      const form = a && b && keyMatch(kind(a), kind(b), DUCKDB_KEY_TYPES);
      if (!form || !a || !b)
        throw new NoviError(
          "invalid-query",
          `The link from ${table.name}.${relation.column} (${a ? storedType(a) : "missing"}) to ${other.name}.${relation.references} (${b ? storedType(b) : "missing"}) cannot be matched exactly. Check the source's column types and sync again.`,
        );
      comparisons.set(relation, (source) => {
        const field = `${source}.${quote(a.name)}`,
          key = `r.${quote(b.name)}`;
        if (form === "text") return `${field} COLLATE "binary" = ${key} COLLATE "binary"`;
        const equal = `${field} = ${key}`;
        return ["number", "date", "instant", "local"].includes(b.type)
          ? `${equal} AND isfinite(${key})`
          : equal;
      });
    }
  }
  return comparisons;
}

const sameType = (a: SyncedColumn, b: SyncedColumn) => storedType(a) === storedType(b);

/** The digits a DuckDB decimal holds, whole and fraction together. */
const DECIMAL_DIGITS = 38;
/** The whole digits a BIGINT holds (9,223,372,036,854,775,807). */
const INTEGER_DIGITS = 19;
/** The whole digits every whole number of which a double holds exactly (2^53 is 9,007,199,254,740,992). */
const DOUBLE_WHOLE_DIGITS = 15;

/**
 * A column's type, with the most whole digits its values have where it is
 * a whole number or a decimal. Without `whole`, as many as the type holds.
 */
export interface HeldType {
  type: SyncedColumn["type"];
  scale?: number | undefined;
  whole?: number | undefined;
}

const isWholeOrDecimal = (column: Pick<SyncedColumn, "type">) =>
  column.type === "integer" || column.type === "decimal";

const isNumeric = (column: Pick<SyncedColumn, "type">) =>
  isWholeOrDecimal(column) || column.type === "number";

/** The whole digits a type has room for. */
const wholeRoom = (column: HeldType) =>
  column.type === "integer"
    ? INTEGER_DIGITS
    : column.type === "decimal"
      ? DECIMAL_DIGITS - Math.max(0, Math.min(DECIMAL_DIGITS, column.scale ?? 0))
      : 0;

/**
 * The type that holds every value of two types of a column, never
 * narrower than either and never changing a value: the same type; for
 * whole numbers and decimals, a decimal of the larger scale where the most
 * whole digits of either still fit beside it in 38 digits; for whole
 * numbers and doubles (`number`), a double where the whole numbers have
 * at most 15 digits, which a double holds exactly; and `text` for any
 * other two (a decimal and a double among them: a double rounds a
 * decimal's digits, and a decimal cannot hold a double's range). `whole`
 * is known from the values; unknown, it is as many digits as the type has
 * room for. Text keeps each value as it was written.
 */
export function widerType(held: HeldType, given: HeldType): Pick<SyncedColumn, "type" | "scale"> {
  if (held.type === given.type && held.type !== "decimal") return { type: held.type };
  for (const [whole, other] of [
    [held, given],
    [given, held],
  ] as const) {
    if (whole.type === "integer" && other.type === "number") {
      return (whole.whole ?? INTEGER_DIGITS) <= DOUBLE_WHOLE_DIGITS
        ? { type: "number" }
        : { type: "text" };
    }
  }
  if (isWholeOrDecimal(held) && isWholeOrDecimal(given)) {
    const scale = Math.max(
      held.type === "decimal" ? (held.scale ?? 0) : 0,
      given.type === "decimal" ? (given.scale ?? 0) : 0,
    );
    const whole = Math.max(held.whole ?? wholeRoom(held), given.whole ?? wholeRoom(given));
    if (whole + scale > DECIMAL_DIGITS) return { type: "text" };
    return held.type === "integer" && given.type === "integer"
      ? { type: "integer" }
      : { type: "decimal", scale };
  }
  return { type: "text" };
}

/**
 * The whole digits of a number written as text, exponent and all
 * (`-0012.50` has 2, `1.5E+3` has 4, `0.004` has 0); null for text that is
 * not a number.
 */
export function wholeDigitsOf(value: SyncedValue | undefined): number | null {
  if (typeof value === "bigint")
    return value === 0n ? 0 : (value < 0n ? -value : value).toString().length;
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    text = String(value);
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    return null;
  }
  const match = /^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,12}))?$/.exec(text);
  if (match === null) return null;
  const whole = match[1] ?? "";
  const fraction = match[2] ?? "";
  if (whole === "" && fraction === "") return null;
  const digits = whole + fraction;
  const first = digits.search(/[1-9]/);
  if (first < 0) return 0;
  // Where the point stands among the digits, after the exponent moves it.
  const point = whole.length + Number(match[3] ?? 0);
  return Math.max(0, point - first);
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

/**
 * Refuses a place to go on from (a batch's `resume`, a pull's `mark`) that
 * the application database could not keep or that is not JSON: too large,
 * too deep, a character it cannot hold (`isStorable`), a number that is
 * not finite. Checked when a kind hands it over, so the sync fails at once,
 * naming the table, never after it read everything.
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
      if (!isStorable(item)) throw refuse("it holds a character that cannot be stored");
      continue;
    }
    if (Array.isArray(item)) {
      for (const each of item) stack.push({ value: each, depth: depth + 1 });
      continue;
    }
    if (typeof item === "object") {
      for (const [key, each] of Object.entries(item as Record<string, unknown>)) {
        if (!isStorable(key)) throw refuse("it holds a character that cannot be stored");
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
  // The next pass would meet the same value: the round ends, as for a value that does not fit.
  const wrong = (why: string) =>
    new NoviError(
      "datasource-unavailable",
      `A value of ${givenName(column)} in ${table} is not ${why}, so the sync stopped. The service sent something Novi did not expect. The copy before is kept.`,
      { details: { discardWorking: true } },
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
    case "local":
      if (
        typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(value)
      )
        return value;
      throw wrong("a date and time");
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
    throw tooManyColumns(table.label ?? table.name, table.columns.length);
  }
  const seen = new Set<string>();
  for (const column of table.columns) {
    const folded = column.name.toLowerCase();
    if (seen.has(folded)) throw fail(`two columns are named "${givenName(column)}"`);
    seen.add(folded);
  }
  const byName = new Map(table.columns.map((column) => [column.name, column]));
  if (table.allRows) {
    if (
      table.key.length ||
      table.splitBy ||
      table.openColumns ||
      table.columns.some((c) => c.lookup)
    )
      throw fail("a table keeping every row must have fixed columns and no key");
  } else if (table.key.length === 0) throw fail("it has no key");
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

/** The columns of a table's key, in the key's order. */
const keyColumnsOf = (table: SyncedTable) =>
  table.key.map((key) => table.columns.find((column) => column.name === key) as SyncedColumn);

/** The columns rows give values for (lookups are the store's own). */
const pulledColumns = (table: SyncedTable) => table.columns.filter((column) => !column.lookup);

/** Each column as a `CREATE TABLE` declares it, in order. */
const declarations = (columns: readonly SyncedColumn[]) =>
  columns.map((column) => `${quote(column.name)} ${storedType(column)}`).join(", ");

/** `CAST(source.column AS type)` for each column, in order. */
const casts = (columns: readonly SyncedColumn[], source: string) =>
  columns.map((column) => `CAST(${source}.${quote(column.name)} AS ${storedType(column)})`);

/** The condition that a row of `t` has the key of a row of text, `source`. */
const sameKey = (key: readonly SyncedColumn[], source: string) =>
  key
    .map(
      (column) =>
        `t.${quote(column.name)} = CAST(${source}.${quote(column.name)} AS ${storedType(column)})`,
    )
    .join(" AND ");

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
  #files = new Map<string, string>();
  /** The published copy; null when this one starts from nothing. */
  #published: WorkingCopyOptions["base"] = null;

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
    // A table without a mark is read in full (the contract's rule), so nothing goes on with its
    // rows, and a clone would carry their blocks into the next copy: see the module comment.
    const base = options.base;
    const marked = (table: SyncedTable) => base !== null && markOf(base.marks, table.name) !== null;
    const keeps = base?.declaration.tables.some(marked) === true;
    // One table that keeps every row says so for all: a declaration that has lost it for another
    // must not let that one's rows through.
    const everyRow = base?.declaration.tables.some((table) => table.allRows) === true;
    let clones = keeps && (!everyRow || base.declaration.tables.every(marked));
    const memoryMb = options.memoryLimitMb ?? WRITER_MEMORY_MB;
    const { DuckDBInstance } = await import("@duckdb/node-api");
    const { jsonRows } = await import("../drivers/duckdb/text.ts");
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
      if (!exists && base !== null && keeps) {
        if (await isGrown(connection, base)) clones = false;
        // A clone where the file system makes one (APFS, Btrfs, XFS); a copy elsewhere.
        if (clones) await copyFile(base.file, options.file, constants.COPYFILE_FICLONE);
      }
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
        const versions = await jsonRows(
          connection,
          `SELECT count(*) FROM duckdb_tables() WHERE schema_name = '${PROGRESS}' AND table_name = 'version'`,
        );
        const found = Number(versions[0]?.[0] ?? 0) > 0;
        const version = found
          ? Number(
              (
                await jsonRows(connection, `SELECT max(version) FROM ${PROGRESS}.version`)
              )[0]?.[0] ?? 0,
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
      const rows = await jsonRows(connection, `SELECT name, state FROM ${PROGRESS}.progress`);
      const states = new Map<string, TableState>();
      for (const [name, state] of rows) {
        states.set(String(name), JSON.parse(String(state)) as TableState);
      }
      if (rows.length === 0 && !exists && options.base !== null) {
        // A new working copy starts from what the published copy holds and where its pulls ended;
        // begun empty, with its tables empty, each to be read in full or copied by `start`.
        for (const table of options.base.declaration.tables) {
          if (!clones) {
            await connection.run(
              `CREATE TABLE IF NOT EXISTS ${WORK}.main.${quote(table.name)} (${declarations(table.columns)})`,
            );
          }
          const state: TableState = {
            table,
            mark: markOf(options.base.marks, table.name),
            done: false,
            pull: null,
            rows: 0,
            seq: 0,
            ...(!clones && marked(table) ? { published: true } : {}),
          };
          states.set(table.name, state);
          await connection.run(`INSERT INTO ${PROGRESS}.progress VALUES ($1, $2)`, [
            table.name,
            JSON.stringify(state),
          ]);
        }
      }
      const copy = new WorkingCopy(options.file, instance, connection, states, memoryMb);
      copy.#files = new Map(Object.entries(options.files ?? {}));
      copy.#published = base;
      return copy;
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
    return Object.fromEntries([...this.#states].map(([name, state]) => [name, state.mark]));
  }

  async #run(sql: string, values?: DuckDBValue[]): Promise<void> {
    await this.#connection.run(sql, values);
  }

  /** The rows a statement answers with. */
  async #read(sql: string, values?: DuckDBValue[]) {
    const { jsonRows } = await import("../drivers/duckdb/text.ts");
    return jsonRows(this.#connection, sql, values);
  }

  /** The number a statement answers with: a count. */
  async #count(sql: string): Promise<number> {
    return Number((await this.#read(sql))[0]?.[0] ?? 0);
  }

  /** Drops what a table's pull keeps beside its rows: its stage, keys, and parts, and the places seen. */
  async #dropPull(name: string): Promise<void> {
    for (const table of [stageTable(name), keysTable(name), partsTable(name)]) {
      await this.#run(`DROP TABLE IF EXISTS ${table}`);
    }
    await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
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

  /** Runs a step of the store, its failures in words (`writingFailed`) unless they are Novi's. */
  async #guard<T>(table: string | null, doing: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw isNoviError(error) ? error : writingFailed(table, doing, error);
    }
  }

  /** Gives the writer the memory a table of `columns` columns needs (see `KIB_PER_COLUMN`). */
  async #fit(columns: number): Promise<void> {
    const needed = Math.max(this.#baseMemoryMb, Math.ceil((columns * KIB_PER_COLUMN) / 1024));
    if (needed === this.#memoryMb) return;
    await this.#run(`SET memory_limit = '${needed}MB'`);
    this.#memoryMb = needed;
  }

  /**
   * Copies a table's rows from the published copy. Where they cannot be
   * read (the file is gone or damaged), the table is left empty and without
   * its mark, to be read in full. So is one too wide to copy within the
   * writer's memory: a block of each column is read, and one written.
   */
  async #carry(name: string, state: TableState): Promise<TableState> {
    const { published: _, ...rest } = state;
    const columns = state.table.columns;
    const list = columns.map((column) => quote(column.name)).join(", ");
    try {
      if (this.#published === null) throw new Error("There is no published copy.");
      if (2 * columns.length > MAX_COLUMNS) throw new Error("The table is too wide to copy.");
      await this.#fit(2 * columns.length);
      await attachPublished(this.#connection, this.#published);
      try {
        await this.#transaction(name, async () => {
          await this.#run(
            `INSERT INTO ${this.#mainTable(name)} (${list}) SELECT ${list} FROM ${PUBLISHED}.main.${quote(name)}`,
          );
          await this.#save(name, rest);
        });
      } finally {
        await this.#run(`DETACH ${PUBLISHED}`);
      }
      this.#states.set(name, rest);
      return rest;
    } catch {
      const unread: TableState = { ...rest, mark: null };
      await this.#transaction(name, () => this.#save(name, unread));
      this.#states.set(name, unread);
      return unread;
    }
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
    await this.#guard(null, "make room for the service's tables", () => this.#declare(tables));
  }

  async #declare(tables: readonly SyncedTable[]): Promise<void> {
    relationComparisons(tables);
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
    for (const name of [...again, ...drop]) {
      await this.#transaction(null, async () => {
        if (drop.has(name)) await this.#run(`DROP TABLE IF EXISTS ${this.#mainTable(name)}`);
        await this.#dropPull(name);
        await this.#run(`DELETE FROM ${PROGRESS}.progress WHERE name = $1`, [name]);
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
    return this.#guard(given.name, "bring the table to its columns", () => this.#start(given));
  }

  async #start(given: SyncedTable): Promise<TableStart> {
    if (!this.#tables.has(given.name)) {
      // Started without `declare`: named beside the tables it has.
      const names = copyNames([given.name], this.#tables.values());
      this.#tables.set(given.name, names.get(given.name) ?? given.name);
      this.#columns.set(given.name, copyNames(given.columns.map((column) => column.name)));
    }
    const name = this.#nameOf(given.name);
    let state = this.#states.get(name);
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
          `CREATE TABLE ${this.#mainTable(name)} (${declarations(declared.columns)})`,
        );
        await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
        await this.#save(name, fresh);
      });
      this.#states.set(name, fresh);
      return { done: false, mark: null, resume: null, resumes: null };
    }
    if (state.done) return { done: true, mark: state.mark, resume: null, resumes: null };
    if (state.published) state = await this.#carry(name, state);

    const held = new Map(state.table.columns.map((column) => [column.name, column]));
    const wanted = new Map(declared.columns.map((column) => [column.name, column]));
    const open = declared.openColumns === true;
    // An open table's number columns its rows widened: how many whole digits they hold, so a
    // declaration of a narrower type never takes them back to one that cannot hold them.
    const widened = open
      ? declared.columns.filter((column) => {
          const had = held.get(column.name);
          return (
            had !== undefined &&
            !column.lookup &&
            !sameType(had, column) &&
            isWholeOrDecimal(had) &&
            isNumeric(column)
          );
        })
      : [];
    // A full read under way holds its rows in its stage; any other read, in the table.
    const heldWhole = await this.#wholeDigits(
      widened.length === 0
        ? []
        : state.pull?.staged !== true
          ? [this.#mainTable(name)]
          : state.pull.replaces.kind === "table"
            ? [stageTable(name)]
            : [this.#mainTable(name), stageTable(name)],
      widened.map((column) => held.get(column.name) as SyncedColumn),
    );
    let readAgain = JSON.stringify(state.table.key) !== JSON.stringify(declared.key);
    // Names here are one whatever the case of their letters, so a column whose letters alone
    // changed case is the one it was, renamed where it stands. (The columns an open table's rows
    // brought keep their names, and what it declares is named beside them.)
    const inAnyCase = new Map(
      open ? [] : state.table.columns.map((column) => [column.name.toLowerCase(), column]),
    );
    const renamed = new Set<string>();
    const statements: string[] = [];
    const columns: SyncedColumn[] = [];
    if (readAgain) {
      statements.push(`DROP TABLE IF EXISTS ${this.#mainTable(name)}`);
      statements.push(`CREATE TABLE ${this.#mainTable(name)} (${declarations(declared.columns)})`);
      columns.push(...declared.columns);
    } else {
      for (const column of declared.columns) {
        let had = held.get(column.name);
        const other = had === undefined ? inAnyCase.get(column.name.toLowerCase()) : undefined;
        if (other !== undefined) {
          statements.push(
            `ALTER TABLE ${this.#mainTable(name)} RENAME COLUMN ${quote(other.name)} TO ${quote(column.name)}`,
          );
          renamed.add(other.name);
          had = { ...other, name: column.name };
          // What an unfinished read wrote holds the name as it was, and so may its place to go on.
          if (state.pull !== null) readAgain = true;
        }
        if (had === undefined) {
          statements.push(
            `ALTER TABLE ${this.#mainTable(name)} ADD COLUMN ${quote(column.name)} ${storedType(column)}`,
          );
          if (!open && !column.lookup) readAgain = true;
        } else if (open && !column.lookup) {
          // Rows may have widened a column an open table declares: it is never narrowed again.
          const kept = withType(
            column,
            widerType({ ...had, whole: heldWhole.get(had.name) }, { ...column, whole: 0 }),
          );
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
        if (wanted.has(column.name) || renamed.has(column.name)) continue;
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
    // The rows it goes on with count as read, so a table's files count alike read now or before.
    if (declared.allRows && next.mark !== null && next.pull === null)
      next.rows = await this.#count(`SELECT count(*) FROM ${this.#mainTable(name)}`);
    checkTable(next.table);
    // A full read under way replaces the table when it ends, from its stage: the table is left
    // as it is meanwhile (an open table's columns are the stage's, not the table's, until then).
    const replacing =
      !readAgain && state.pull?.staged === true && state.pull.replaces.kind === "table";
    await this.#fit(columns.length);
    await this.#transaction(name, async () => {
      // A pull that was under way when the shape changed starts over in full.
      if (readAgain) await this.#dropPull(name);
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
      ...(declared.allRows && next.mark !== null ? { rows: next.rows } : {}),
    };
  }

  /** Brings a stage's columns to the table's, keeping its order column. */
  async #alignStage(name: string, table: SyncedTable): Promise<void> {
    const rows = await this.#read(
      `SELECT column_name, data_type FROM duckdb_columns() WHERE database_name = '${WORK}' AND schema_name = 'main' AND table_name = $1`,
      [stageName(name)],
    );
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
    await this.#guard(given, "begin reading the table", () => this.#begin(given, replacesGiven));
  }

  async #begin(given: string, replacesGiven: Replaces): Promise<void> {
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
    const adds = replaces.kind === "nothing";
    if (
      state.table.allRows
        ? replaces.kind !== "table" && !adds
        : adds || (state.table.splitBy !== undefined && replaces.kind !== "table")
    ) {
      throw new NoviError(
        "internal",
        `The pull of ${given} replaces "${replaces.kind}", which this table does not take.`,
      );
    }
    const staged = replaces.kind !== "rows" && !adds;
    const sweeps = replaces.kind === "rows" && replaces.sweep === true;
    // A full read keeps what it finds: it begins with the columns the kind declares, and its
    // rows bring the rest, with the types they hold this time.
    const table =
      replaces.kind === "table" && state.declared !== undefined
        ? { ...state.table, columns: state.declared }
        : state.table;
    const next: TableState = {
      ...state,
      table,
      pull: { replaces, resume: null, staged },
      seq: 0,
      // The rows counted by `start` go with the table made again.
      ...(table.allRows && !adds ? { rows: 0 } : {}),
    };
    await this.#fit(table.columns.length);
    await this.#transaction(name, async () => {
      await this.#run(`DELETE FROM ${PROGRESS}.seen WHERE name = $1`, [name]);
      if (sweeps) {
        await this.#run(`DROP TABLE IF EXISTS ${keysTable(name)}`);
        await this.#run(`CREATE TABLE ${keysTable(name)} (${declarations(keyColumnsOf(table))})`);
      }
      if (staged) {
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
        await this.#run(
          `CREATE TABLE ${stageTable(name)} (${quote(SEQ)} BIGINT, ${declarations(table.columns)})`,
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
   * another type (`widerType`, from the whole digits the column holds and
   * those the batch's rows give), on the table and on its stage; on the
   * stage alone in a full read, whose end replaces the table. The limit on
   * a table's columns is checked first, so a batch past it changes
   * nothing. The columns go `ALTER_GROUP` to a transaction, each recorded
   * with them: should the batch then fail, they stand, empty, as columns a
   * full read leaves out.
   */
  async #addColumns(
    state: TableState,
    given: string,
    rows: readonly SyncedRow[],
    offered: readonly SyncedColumn[],
  ): Promise<void> {
    const name = state.table.name;
    const pull = state.pull;
    const targets = [
      ...(pull?.staged && pull.replaces.kind === "table" ? [] : [this.#mainTable(name)]),
      ...(pull?.staged ? [stageTable(name)] : []),
    ];
    // Each column once: one given twice takes a type that holds both.
    const byOffered = new Map<string, SyncedColumn>();
    for (const column of offered) {
      const before = byOffered.get(column.name);
      byOffered.set(
        column.name,
        before === undefined ? column : withType(column, widerType(before, column)),
      );
    }
    const list = [...state.table.columns];
    const byGiven = new Map(list.map((column, index) => [givenName(column), index]));
    const added = [...byOffered.keys()].filter((each) => !byGiven.has(each));
    if (list.length + added.length > MAX_COLUMNS) {
      throw tooManyColumns(given, list.length + added.length);
    }
    const fresh = copyNames(
      added,
      list.map((column) => column.name),
    );
    const heldOf = (raw: SyncedColumn) => {
      const index = byGiven.get(raw.name);
      return index === undefined ? undefined : (list[index] as SyncedColumn);
    };
    // A number column whose type changes: how many whole digits it holds, and these rows give.
    const renumbered = [...byOffered.values()].filter((raw) => {
      const had = heldOf(raw);
      return had !== undefined && !sameType(had, raw) && isNumeric(had) && isNumeric(raw);
    });
    const heldWhole = await this.#wholeDigits(
      targets,
      renumbered.map((raw) => heldOf(raw) as SyncedColumn).filter((had) => isWholeOrDecimal(had)),
    );
    const givenWhole = new Map<string, number>();
    for (const raw of renumbered) {
      let most = 0;
      for (const row of rows) most = Math.max(most, wholeDigitsOf(row[raw.name]) ?? 0);
      givenWhole.set(raw.name, most);
    }
    const steps: { column: SyncedColumn; had: SyncedColumn | undefined; raw: string }[] = [];
    for (const raw of byOffered.values()) {
      const had = heldOf(raw);
      const offeredHere = named(
        raw,
        had === undefined ? (fresh.get(raw.name) ?? raw.name) : had.name,
      );
      // A column it has stays as it is unless it cannot hold these rows; then it takes a type
      // that holds both, with what the batch says of it.
      const column =
        had === undefined
          ? offeredHere
          : withType(
              offeredHere,
              widerType(
                { ...had, whole: heldWhole.get(had.name) },
                { ...offeredHere, whole: givenWhole.get(raw.name) },
              ),
            );
      if (had !== undefined && sameType(had, column)) continue;
      steps.push({ column, had, raw: raw.name });
    }
    if (steps.length === 0) return;
    await this.#fit(list.length + added.length);
    for (let at = 0; at < steps.length; at += ALTER_GROUP) {
      await this.#transaction(name, async () => {
        for (const { column, had, raw } of steps.slice(at, at + ALTER_GROUP)) {
          for (const target of targets) {
            await this.#run(
              had === undefined
                ? `ALTER TABLE ${target} ADD COLUMN ${quote(column.name)} ${storedType(column)}`
                : `ALTER TABLE ${target} ALTER COLUMN ${quote(column.name)} SET DATA TYPE ${storedType(column)}${
                    column.type === "text" ? ` USING ${asText(had, quote(column.name))}` : ""
                  }`,
            ).catch((error: unknown) => {
              throw writingFailed(
                given,
                had === undefined
                  ? `add the column ${givenName(column)}`
                  : `make the column ${givenName(column)} hold ${typeWords(column)}`,
                error,
              );
            });
          }
          const index = byGiven.get(raw);
          if (index === undefined) {
            byGiven.set(raw, list.length);
            list.push(column);
          } else {
            list[index] = column;
          }
        }
        state.table = { ...state.table, columns: [...list] };
        await this.#save(name, state);
      });
      // Between groups, writes out the empty values of what was added, so the next group starts
      // from them: many columns at once onto a stage of many rows run out of memory without.
      if (at + ALTER_GROUP < steps.length) {
        await this.#run("CHECKPOINT").catch((error: unknown) => {
          throw writingFailed(given, "write the columns it added", error);
        });
      }
    }
    checkTable(state.table);
  }

  /**
   * The most whole digits each of `columns` (whole numbers or decimals)
   * holds in any of `targets`, by the copy's column names; 0 for none.
   */
  async #wholeDigits(
    targets: readonly string[],
    columns: readonly SyncedColumn[],
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const target of targets) {
      for (let at = 0; at < columns.length; at += PRESENCE_COLUMNS) {
        const some = columns.slice(at, at + PRESENCE_COLUMNS);
        // DuckDB writes a decimal or a BIGINT as plain digits: what comes before the point.
        const whole = (column: SyncedColumn) => {
          const digits = `split_part(ltrim(CAST(${quote(column.name)} AS VARCHAR), '-'), '.', 1)`;
          return `coalesce(max(CASE WHEN ${digits} = '0' THEN 0 ELSE length(${digits}) END), 0)`;
        };
        const [found] = await this.#read(`SELECT ${some.map(whole).join(", ")} FROM ${target}`);
        some.forEach((column, index) => {
          out.set(column.name, Math.max(out.get(column.name) ?? 0, Number(found?.[index] ?? 0)));
        });
      }
    }
    return out;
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
    const { DuckDBDataChunk, VARCHAR } = await import("@duckdb/node-api");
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
  async write(given: string, batch: PullBatch, progress?: (rows: number) => void): Promise<number> {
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
    if (pull.replaces.kind === "nothing" && !batch.file) {
      throw new NoviError("internal", `A pull of ${given} that adds rows gives them as files.`);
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
      .update(canonicalJson(batch.resume ?? null))
      .digest("hex")
      .slice(0, 32);
    // Its new columns first, in transactions of their own (`#addColumns`).
    if (batch.columns && batch.columns.length > 0) {
      await this.#addColumns(state, given, batch.rows, batch.columns);
    }
    let unfit = false;
    try {
      return await this.#writeBatch(name, given, state, pull, batch, place, progress, () => {
        unfit = true;
      });
    } catch (error) {
      if (unfit) throw await this.#unfitValue(given, state, batch.rows);
      throw isNoviError(error) ? error : writingFailed(given, "write a batch of its rows", error);
    }
  }

  /** Writes a batch whose columns the table has, in one transaction with where its pull goes on from. */
  async #writeBatch(
    name: string,
    given: string,
    state: TableState,
    pull: PullState,
    batch: PullBatch,
    place: string,
    progress: ((rows: number) => void) | undefined,
    unfit: () => void,
  ): Promise<number> {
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
      if (batch.file) {
        const file = this.#files.get(batch.file.id);
        if (
          !file ||
          !state.table.allRows ||
          batch.rows.length ||
          batch.columns ||
          batch.keys ||
          batch.deletes
        ) {
          throw new NoviError(
            "datasource-unavailable",
            "This file is not an input of this table.",
            { details: { discardWorking: true } },
          );
        }
        const { staged } = pull;
        const target = staged ? stageName(name) : name;
        const appender = await this.#connection.createAppender(target, "main", WORK);
        let read = 0;
        const before = this.rows;
        try {
          await loadFile(file, batch.file.reading, state.table.columns, staged, (chunk) => {
            appender.appendDataChunk(chunk);
            read += chunk.rowCount;
            if (read % 65536 === 0) progress?.(before + read);
          });
        } finally {
          appender.closeSync();
        }
        state.rows += read;
        pull.resume = batch.resume;
        await this.#save(name, state);
        return read;
      }
      const columns = pulledColumns(state.table);
      const keyColumns = keyColumnsOf(state.table);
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
              `DELETE FROM ${this.#mainTable(name)} t WHERE EXISTS (SELECT 1 FROM ${batchTable} WHERE ${sameKey(keyColumns, "b")})`,
            );
            await this.#run(
              `INSERT INTO ${this.#mainTable(name)} (${list}) SELECT ${converted} FROM ${batchTable} QUALIFY row_number() OVER (PARTITION BY ${keyOf("b")} ORDER BY CAST(b.${quote(SEQ)} AS BIGINT) DESC) = 1`,
            );
          }
        } catch (error) {
          // Which value, is found once the transaction has gone back (`#unfitValue`).
          if (conversionError(error)) unfit();
          throw error;
        } finally {
          await this.#run(`DROP TABLE IF EXISTS ${temporaryTable("batch")}`).catch(() => {});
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
            `DELETE FROM ${this.#mainTable(name)} t WHERE EXISTS (SELECT 1 FROM ${temporaryTable("gone")} g WHERE ${sameKey(keyColumns, "g")})`,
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
   * The words for a batch DuckDB would not convert: the first column whose
   * value does not fit it, found by staging the rows' text again. The next
   * pass would meet the same value, so the round ends (`writingFailed`).
   */
  async #unfitValue(
    given: string,
    state: TableState,
    rows: readonly SyncedRow[],
  ): Promise<NoviError> {
    const columns = pulledColumns(state.table).filter((column) => column.type !== "text");
    const discard = { details: { discardWorking: true } };
    try {
      await this.#stageText(
        "unfit",
        given,
        columns.map((column) => column.name),
        {
          count: rows.length,
          at: (index) =>
            columns.map((column) => {
              const value = (rows[index] as SyncedRow)[givenName(column)];
              return value === undefined || value === null
                ? null
                : typeof value === "object"
                  ? jsonText(value)
                  : String(value);
            }),
        },
      );
      for (let at = 0; at < columns.length; at += PRESENCE_COLUMNS) {
        const some = columns.slice(at, at + PRESENCE_COLUMNS);
        const [counts] = await this.#read(
          `SELECT ${some
            .map(
              (column) =>
                `count(*) FILTER (WHERE u.${quote(column.name)} IS NOT NULL AND TRY_CAST(u.${quote(column.name)} AS ${storedType(column)}) IS NULL)`,
            )
            .join(", ")} FROM ${temporaryTable("unfit")} u`,
        );
        const index = some.findIndex((_, each) => Number(counts?.[each] ?? 0) > 0);
        const column = some[index];
        if (column !== undefined) {
          return new NoviError(
            "datasource-unavailable",
            `A value of ${givenName(column)} in ${given} does not fit the column, which holds ${typeWords(column)}, so the sync stopped. The service sent something Novi did not expect. The copy before is kept.`,
            discard,
          );
        }
      }
    } catch (error) {
      if (isNoviError(error)) return error;
    } finally {
      await this.#run(`DROP TABLE IF EXISTS ${temporaryTable("unfit")}`).catch(() => {});
    }
    return new NoviError(
      "datasource-unavailable",
      `A value in ${given} does not fit its column, so the sync stopped. The service sent something Novi did not expect. The copy before is kept.`,
      discard,
    );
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
    if ((await this.#count(`SELECT count(*) FROM ${partsTable(name)}`)) > MAX_PARTS)
      throw tooManyParts(given, givenName(split));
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
    if (!table.allRows) await this.#keepLast(name, table);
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
        held.push(...((await this.#read(`SELECT ${some.join(", ")} FROM ${stage}`))[0] ?? []));
      }
      const kept = holding(held);
      const empty = columns.filter((each) => !kept.includes(each));
      if (empty.length < ALTER_GROUP) {
        // The stage becomes the table: copying it would hold a block of each column twice over.
        for (const column of [SEQ, ...empty.map((each) => each.name)]) {
          await this.#run(`ALTER TABLE ${stage} DROP COLUMN ${quote(column)}`);
        }
        await this.#run(`ALTER TABLE ${stage} RENAME TO ${quote(name)}`);
      } else {
        // Many columns found empty: one copy, since each of as many drops keeps a version of
        // the table until this transaction ends (`ALTER_GROUP`).
        await this.#fit(2 * kept.length);
        await this.#run(
          `CREATE TABLE ${this.#mainTable(name)} AS SELECT ${kept.map((each) => quote(each.name)).join(", ")} FROM ${stage}`,
        );
      }
      state.table = { ...table, columns: kept };
    } else {
      const split = columns.find((column) => givenName(column) === table.splitBy);
      if (split === undefined) {
        if ((await this.#count(`SELECT count(*) FROM ${stage}`)) > 0) {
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
   * last rows (its stage, once only the last row of each key is left),
   * saving each as read. A part is known by its value (`partValue`) from
   * one read to the next, keeping its name; its label is `<table> <value>`
   * (`<table> without <column>` for rows without one), trimmed, bounded,
   * and made distinct from every other part's. The parts' rows must add up
   * to the rows read, or the sync fails.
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
    const values = (
      await this.#read(
        `SELECT ${value} FROM ${stage} GROUP BY 1 ORDER BY 1 NULLS LAST LIMIT ${MAX_PARTS + 2}`,
      )
    ).map((row) => (row[0] === null || row[0] === undefined ? null : String(row[0])));
    if (values.filter((part) => part !== null).length > MAX_PARTS) {
      throw tooManyParts(given, givenName(split));
    }
    // Which columns each part's rows hold, counted a few dozen columns at a time: one count of
    // every column of a wide table at once needs more memory than the writer has.
    const counts = new Map(values.map((part) => [JSON.stringify(part), [] as unknown[]]));
    for (let at = 0; at < optional.length; at += PRESENCE_COLUMNS) {
      const some = optional.slice(at, at + PRESENCE_COLUMNS);
      for (const row of await this.#read(
        `SELECT ${value}, ${some.map((column) => `count(${quote(column.name)})`).join(", ")} FROM ${stage} GROUP BY 1`,
      )) {
        const part = row[0] === null || row[0] === undefined ? null : String(row[0]);
        counts.get(JSON.stringify(part))?.push(...row.slice(1));
      }
    }
    const source = table.label ?? table.name;
    const column = givenName(split);
    // The part of rows without a value has first claim to its plain label.
    const labels = partLabels(source, column, [
      ...values.filter((part) => part === null),
      ...values.filter((part) => part !== null),
    ]);
    // A part keeps its name in the copy from one read to the next, by its value; a new one takes
    // a free one.
    const reuse = new Map(
      before.map((each) => [
        JSON.stringify(partKeyOf(each.table, source, column)),
        each.table.name,
      ]),
    );
    const others = [...this.#states.keys()].filter(
      (each) => !before.some((part) => part.table.name === each),
    );
    const fresh = copyNames(
      values
        .filter((part) => !reuse.has(JSON.stringify(partKey(part))))
        .map((part) => labels.get(part) as string),
      [...others, ...this.#tables.values(), ...reuse.values()],
    );
    const made: TableState[] = [];
    for (const part of values) {
      const label = labels.get(part) as string;
      const partName = reuse.get(JSON.stringify(partKey(part))) ?? fresh.get(label) ?? label;
      const kept = holding(counts.get(JSON.stringify(part)) ?? [], split);
      const names = new Set(kept.map((each) => each.name));
      // A part is copied from the stage: a block of each of its columns read, and one written.
      await this.#fit(2 * kept.length);
      await this.#run(`DROP TABLE IF EXISTS ${this.#mainTable(partName)}`);
      await this.#run(
        `CREATE TABLE ${this.#mainTable(partName)} AS SELECT ${kept.map((each) => quote(each.name)).join(", ")} FROM ${stage} WHERE ${
          part === null ? `${quote(split.name)} IS NULL` : `${value} = $1`
        }`,
        part === null ? [] : [part],
      );
      const partTable: SyncedTable = {
        name: partName,
        ...(partName === label ? {} : { label }),
        description:
          part === null
            ? `The rows of ${source} without ${column}.`
            : shownValue(part, 120) === null
              ? `The rows of ${source} whose ${column} is blank.`
              : `The rows of ${source} whose ${column} is ${shownValue(part, 120)}.`,
        columns: kept,
        key: table.key,
        ...(table.relations
          ? { relations: table.relations.filter((relation) => names.has(relation.column)) }
          : {}),
        openColumns: true,
        partOf: name,
        partValue: partKey(part),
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
    // Every row read is in one part's table, as the parts stand once all are made: two parts
    // given one table, or a value its part's filter misses, leave rows out.
    let placed = 0;
    for (const partName of new Set(made.map((each) => each.table.name))) {
      placed += await this.#count(`SELECT count(*) FROM ${this.#mainTable(partName)}`);
    }
    const rows = await this.#count(`SELECT count(*) FROM ${stage}`);
    if (placed !== rows) {
      throw new NoviError(
        "datasource-unavailable",
        `Splitting ${given} by ${column} placed ${placed.toLocaleString("en-US")} of its ${rows.toLocaleString("en-US")} rows in its tables, so the sync stopped rather than leave rows out. The copy before is kept.`,
        { details: { discardWorking: true } },
      );
    }
    return made;
  }

  /**
   * Ends a table's pull: a staged one replaces the table, or its slice, with
   * the last row of each key; the table is then read for this working copy,
   * and its next pull starts from `end.mark`.
   */
  async end(given: string, end: PullEnd): Promise<void> {
    await this.#guard(given, "replace the table with what it read", () => this.#end(given, end));
  }

  async #end(given: string, end: PullEnd): Promise<void> {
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
   * tables, drops what only the sync used, and writes it to disk, saying in
   * the file that it is the copy `name` (`WorkingCopyOptions.base`). Returns
   * the declaration of its tables, for beside the file. The copy is then
   * closed, and ready to publish.
   */
  async finish(name = ""): Promise<CopyDeclaration> {
    return this.#guard(null, "finish the copy", () => this.#finish(name));
  }

  async #finish(name: string): Promise<CopyDeclaration> {
    // A split table is kept as its parts only.
    const tables = [...this.#states.values()]
      .map((state) => state.table)
      .filter((table) => table.splitBy === undefined);
    const byName = new Map(tables.map((table) => [table.name, table]));
    const matches = relationComparisons(tables);
    // Rows whose owner is gone go with it; a row that names no owner stays.
    for (const table of tables) {
      for (const relation of table.relations ?? []) {
        const match = matches.get(relation);
        if (!relation.owner || !match) continue;
        await this.#run(
          `DELETE FROM ${this.#mainTable(table.name)} t WHERE t.${quote(relation.column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${this.#mainTable(relation.table)} r WHERE ${match("t")})`,
        );
      }
    }
    for (const table of tables) {
      for (const column of table.columns) {
        if (!column.lookup) continue;
        const relation = (table.relations ?? []).find((each) => each.column === column.lookup?.via);
        const related = relation ? byName.get(relation.table) : undefined;
        const source = related?.columns.find((each) => each.name === column.lookup?.column);
        const match = relation && matches.get(relation);
        if (!match || !related || !source) {
          await this.#run(`UPDATE ${this.#mainTable(table.name)} SET ${quote(column.name)} = NULL`);
          continue;
        }
        await this.#run(
          `UPDATE ${this.#mainTable(table.name)} SET ${quote(column.name)} = (SELECT CAST(r.${quote(source.name)} AS ${storedType(column)}) FROM ${this.#mainTable(related.name)} r WHERE ${match(this.#mainTable(table.name))} LIMIT 1)`,
        );
      }
    }
    const stages = await this.#read(
      `SELECT table_name FROM duckdb_tables() WHERE database_name = '${WORK}' AND schema_name = 'main' AND starts_with(table_name, $1)`,
      [stageName("")],
    );
    for (const [stage] of stages)
      await this.#run(`DROP TABLE ${WORK}.main.${quote(String(stage))}`);
    await this.#run(`DROP SCHEMA ${PROGRESS} CASCADE`);
    await this.#run(
      `CREATE OR REPLACE MACRO ${WORK}.${IDENTITY}() AS '${name.replaceAll("'", "''")}'`,
    );
    await this.#run("CHECKPOINT");
    const said = await this.#count(
      `SELECT count(*) FROM duckdb_functions() WHERE database_name = '${WORK}' AND function_name = '${WHOLE_BYTES}'`,
    );
    if (said === 0) {
      const { size } = await stat(this.file);
      await this.#run(`CREATE MACRO ${WORK}.main.${WHOLE_BYTES}() AS ${size}`);
      await this.#run("CHECKPOINT");
    }
    this.close();
    return { version: COPY_VERSION, tables, ...(name === "" ? {} : { name }) };
  }

  /** Closes the working copy; what it has written stays for the next sync to go on with. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#connection.closeSync();
    this.#instance.closeSync();
  }
}

/**
 * Attaches the published copy as `PUBLISHED`, to be detached by the caller.
 * Refuses one that is not the copy `base.name` says, where it says one: its
 * name, and exactly the declared tables, as tables of `main`, and nothing else.
 */
async function attachPublished(
  connection: DuckDBConnection,
  { file, name, declaration }: NonNullable<WorkingCopyOptions["base"]>,
): Promise<void> {
  await connection.run(`ATTACH '${file.replaceAll("'", "''")}' AS ${PUBLISHED} (READ_ONLY)`);
  if (name === undefined) return;
  const { jsonRows } = await import("../drivers/duckdb/text.ts");
  const said = await jsonRows(connection, `SELECT ${PUBLISHED}.${IDENTITY}()`).catch(() => []);
  const held = await jsonRows(
    connection,
    `SELECT schema_name || '.' || table_name FROM duckdb_tables() WHERE database_name = '${PUBLISHED}'
     UNION ALL SELECT 'view' FROM duckdb_views() WHERE database_name = '${PUBLISHED}' AND NOT internal
     UNION ALL SELECT 'index' FROM duckdb_indexes() WHERE database_name = '${PUBLISHED}'`,
  );
  const names = (list: unknown[]) => JSON.stringify(list.map(String).sort());
  if (
    said[0]?.[0] === name &&
    declaration.name === name &&
    names(held.map((row) => row[0])) ===
      names(declaration.tables.map((table) => `main.${table.name}`))
  )
    return;
  await connection.run(`DETACH ${PUBLISHED}`);
  throw new NoviError("unavailable", "The copy's file is not the one that was published.");
}

/** Whether a published copy has grown past `GROWN`; never one without a name to check it by. */
async function isGrown(
  connection: DuckDBConnection,
  base: NonNullable<WorkingCopyOptions["base"]>,
): Promise<boolean> {
  if (base.name === undefined) return false;
  const { jsonRows } = await import("../drivers/duckdb/text.ts");
  await attachPublished(connection, base);
  const said = await jsonRows(connection, `SELECT ${PUBLISHED}.main.${WHOLE_BYTES}()`);
  await connection.run(`DETACH ${PUBLISHED}`);
  const { size } = await stat(base.file);
  return size > GROWN.bytes && size > GROWN.times * Number(said[0]?.[0]);
}

/** The error a table of more than `MAX_COLUMNS` columns is refused with. */
function tooManyColumns(table: string, columns: number): NoviError {
  return new NoviError(
    "datasource-unavailable",
    `The table ${table} has ${columns.toLocaleString("en-US")} columns, more than Novi keeps in one table of a copy (${MAX_COLUMNS.toLocaleString("en-US")}), so the sync stopped. The copy before is kept.`,
  );
}

/**
 * A failure of the store's own writing, naming the table and what it was
 * doing, with DuckDB's first line: the next pass would meet it again, so
 * the round ends and its working copy is discarded (`discardWorking`);
 * questions read the copy before.
 */
function writingFailed(table: string | null, doing: string, error: unknown): NoviError {
  const said = (messageOf(error).split("\n")[0] ?? "").slice(0, 200);
  return new NoviError(
    "datasource-unavailable",
    `Novi could not ${doing}${table === null ? "" : ` in its copy of ${table}`}, so the sync stopped${
      said === "" ? "" : ` (DuckDB: ${said})`
    }. The copy before is kept, and the next sync reads the service again from the start.`,
    { details: { discardWorking: true } },
  );
}

/** What a column's type holds, as a person reads it. */
function typeWords(column: Pick<SyncedColumn, "type" | "scale">): string {
  switch (column.type) {
    case "text":
      return "text";
    case "integer":
      return "whole numbers";
    case "number":
      return "numbers";
    case "decimal":
      return `decimals of ${column.scale ?? 0} places`;
    case "boolean":
      return "true or false";
    case "date":
      return "days";
    case "local":
    case "instant":
      return "times";
    case "json":
      return "JSON";
  }
}

/** Longest a part's value is kept as itself to know the part by; past it, its SHA-256. */
const PART_KEY_CHARACTERS = 200;

/** What a part of a split table is known by: its value, or its SHA-256 when long; null for none. */
function partKey(value: string | null): string | null {
  if (value === null || value.length <= PART_KEY_CHARACTERS) return value;
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/**
 * The key a part of an earlier read is known by: as recorded, or, for one
 * recorded without it, read back from its label.
 */
function partKeyOf(table: SyncedTable, source: string, column: string): string | null {
  if (table.partValue !== undefined) return table.partValue;
  const label = table.label ?? table.name;
  if (label === `${source} without ${column}`) return null;
  return partKey(label.startsWith(`${source} `) ? label.slice(source.length + 1) : label);
}

/**
 * A value as a label shows it: spaces and control characters run together
 * as one space, trimmed, at most `most` characters; null when nothing is
 * left.
 */
function shownValue(value: string, most: number): string | null {
  const spaced = value.replace(/[\p{Cc}\p{Z}\s]+/gu, " ").trim();
  if (spaced === "") return null;
  const characters = Array.from(spaced);
  return characters.length > most ? `${characters.slice(0, most - 1).join("")}…` : spaced;
}

/**
 * The label of each part, by its value: `<table> <value>`, `<table> (blank)`
 * for a value of spaces alone, `<table> without <column>` for none; one
 * that meets an earlier part's, ignoring case, is numbered (`(2)`), in the
 * order given, so two parts never share one.
 */
function partLabels(
  source: string,
  column: string,
  values: readonly (string | null)[],
): Map<string | null, string> {
  const used = new Set<string>();
  const out = new Map<string | null, string>();
  for (const value of values) {
    const plain =
      value === null
        ? `${source} without ${column}`
        : `${source} ${shownValue(value, 60) ?? "(blank)"}`;
    let label = plain;
    for (let count = 2; used.has(label.toLowerCase()); count++) label = `${plain} (${count})`;
    used.add(label.toLowerCase());
    out.set(value, label);
  }
  return out;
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
