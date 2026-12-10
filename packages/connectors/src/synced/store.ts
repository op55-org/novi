import { constants, copyFile, stat } from "node:fs/promises";
import {
  type DuckDBConnection,
  DuckDBDataChunk,
  DuckDBInstance,
  type DuckDBValue,
  VARCHAR,
} from "@duckdb/node-api";
import { type Json, NoviError } from "@novi/core";
import { messageOf } from "../errors.ts";
import type {
  PullBatch,
  PullEnd,
  Replaces,
  SyncedColumn,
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
 * A sync that fails leaves the published copy as it was.
 *
 * - **Progress is written with the rows.** Each batch is one transaction
 *   of the working copy that holds its rows and where the pull goes on from
 *   (in the schema `novi_sync`, dropped when the copy is finished), so a
 *   sync that stopped, on this server or a stopped one, goes on from
 *   exactly the last batch written.
 * - **One row per key.** Changes replace rows of the same key; a full read
 *   or a slice is written to a stage first, and replaces the table (or its
 *   slice) when it ends, keeping the last row given for each key.
 * - **Columns follow the declaration.** A column a table no longer
 *   declares is dropped; a new or retyped one makes the table be read in
 *   full (the rows already there have no value for it), except in an open
 *   table, which keeps the columns it found and adds or widens them as
 *   batches bring them.
 * - **Values are converted by DuckDB from text**, after Novi has checked
 *   each one's form, so numbers and times keep every digit: a whole number
 *   is never rounded through a double, an instant needs its offset.
 */

/** The version of a copy's declaration beside its file; another is refused. */
export const COPY_VERSION = 1;

/** What the store declares of a copy's tables, kept beside its file (`copy-….json`). */
export interface CopyDeclaration {
  version: typeof COPY_VERSION;
  /** The tables as the copy holds them: open tables with the columns they found. */
  tables: SyncedTable[];
}

/** Reads a copy's declaration from its JSON text; refuses another version. */
export function parseDeclaration(text: string): CopyDeclaration {
  const value: unknown = JSON.parse(text);
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { version?: unknown }).version !== COPY_VERSION ||
    !Array.isArray((value as { tables?: unknown }).tables)
  ) {
    throw new NoviError(
      "unsupported",
      "This data source's copy was written by another version of Novi. Sync it again.",
    );
  }
  return value as CopyDeclaration;
}

/** A pull in hand: what it replaces, where it goes on from, and whether its rows are staged. */
interface PullState {
  replaces: Replaces;
  resume: Json | null;
  staged: boolean;
}

/** One table's state in a working copy. */
interface TableState {
  /** The table as the working copy holds it. */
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
  /** The working file: gone on with when it exists, else made from `base`. */
  file: string;
  /**
   * The published copy to start from: its file, declaration, and the marks
   * its pulls ended with. Null to start from nothing (a first sync, or one
   * that starts the copy over).
   */
  base: { file: string; declaration: CopyDeclaration; marks: Record<string, Json> } | null;
  /** A folder of the data source's own for DuckDB's temporary files. */
  tempDirectory: string;
  /** The most memory the writer uses, in megabytes; `WRITER_MEMORY_MB` when absent. */
  memoryLimitMb?: number | undefined;
}

const PROGRESS = "novi_sync";
const SEQ = "__novi_seq";
/** Rows a DuckDB data chunk holds at most. */
const CHUNK_ROWS = 2048;

/**
 * The memory a working copy's writer may use, in megabytes. Past it DuckDB
 * spills to the copy's temporary folder: a full read of a large table
 * (finding the last row of each key) then takes longer, not more memory,
 * beside a server whose questions need it more.
 */
export const WRITER_MEMORY_MB = 64;

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const mainTable = (name: string) => `main.${quote(name)}`;
const stageTable = (name: string) => `${PROGRESS}.${quote(`stage ${name}`)}`;
const keysTable = (name: string) => `${PROGRESS}.${quote(`keys ${name}`)}`;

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

/** A value as JSON text; whole numbers past a double's range keep every digit. */
function jsonText(value: SyncedValue): string {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(jsonText).join(",")}]`;
  return `{${Object.entries(value as Record<string, SyncedValue>)
    .map(([key, item]) => `${JSON.stringify(key)}:${jsonText(item)}`)
    .join(",")}}`;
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
      `A value of ${column.name} in ${table} is not ${why}, so the sync stopped. The service sent something Novi did not expect.`,
    );
  switch (column.type) {
    case "text":
      if (typeof value === "object") throw wrong("text");
      return String(value);
    case "integer":
      if (typeof value === "bigint") return value.toString();
      if (typeof value === "number" && Number.isInteger(value)) return String(value);
      if (typeof value === "string" && WHOLE.test(value)) return value;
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
        return new Date(value).toISOString();
      }
      // A time without its offset could be read in any zone: it is refused, never guessed.
      if (typeof value === "string" && INSTANT.test(value)) return value;
      throw wrong("a time with its offset from UTC");
    case "json":
      return typeof value === "string" ? value : jsonText(value);
  }
}

/** Refuses a declaration the store cannot keep: a kind's mistake, said as such. */
function checkTable(table: SyncedTable): void {
  const fail = (why: string) =>
    new NoviError("internal", `The synced table "${table.name}" is declared wrongly: ${why}.`);
  const nameOk = (name: string) =>
    name.length >= 1 &&
    name.length <= 63 &&
    !/\p{Cc}/u.test(name) &&
    !name.toLowerCase().startsWith("__novi");
  if (!nameOk(table.name)) throw fail("its name is empty, too long, or reserved");
  const seen = new Set<string>();
  for (const column of table.columns) {
    if (!nameOk(column.name)) throw fail(`the column name "${column.name}" cannot be used`);
    const folded = column.name.toLowerCase();
    if (seen.has(folded)) throw fail(`two columns are named "${column.name}"`);
    seen.add(folded);
  }
  const byName = new Map(table.columns.map((column) => [column.name, column]));
  if (table.key.length === 0) throw fail("it has no key");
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

/**
 * A working copy: the file a sync writes, the next generation of a data
 * source's copy. Open it with `WorkingCopy.open`, read each table with
 * `start`, `begin`, `write`, and `end`, then `finish` it, or `close` it to
 * go on later.
 */
export class WorkingCopy {
  readonly file: string;
  readonly #instance: DuckDBInstance;
  readonly #connection: DuckDBConnection;
  readonly #states: Map<string, TableState>;
  #closed = false;

  private constructor(
    file: string,
    instance: DuckDBInstance,
    connection: DuckDBConnection,
    states: Map<string, TableState>,
  ) {
    this.file = file;
    this.#instance = instance;
    this.#connection = connection;
    this.#states = states;
  }

  /** Opens the working file, going on with it when it exists, or making it from `base`. */
  static async open(options: WorkingCopyOptions): Promise<WorkingCopy> {
    const exists = await stat(options.file).then(
      () => true,
      () => false,
    );
    if (!exists && options.base !== null) {
      // A clone where the file system makes one (APFS, Btrfs, XFS); a copy elsewhere.
      await copyFile(options.base.file, options.file, constants.COPYFILE_FICLONE);
    }
    let instance: DuckDBInstance;
    try {
      instance = await DuckDBInstance.create(options.file, {
        autoinstall_known_extensions: "false",
        autoload_known_extensions: "false",
        allow_community_extensions: "false",
        allow_unsigned_extensions: "false",
        memory_limit: `${options.memoryLimitMb ?? WRITER_MEMORY_MB}MB`,
        temp_directory: options.tempDirectory,
        threads: "2",
      });
    } catch (error) {
      throw new NoviError(
        "unavailable",
        /lock/i.test(messageOf(error))
          ? "Another sync is still writing this data source's next copy. Try again in a minute."
          : `Novi could not open the data source's next copy: ${messageOf(error).split("\n")[0]}`,
      );
    }
    const connection = await instance.connect();
    try {
      await connection.run("SET TimeZone = 'UTC'");
      await connection.run(`CREATE SCHEMA IF NOT EXISTS ${PROGRESS}`);
      await connection.run(
        `CREATE TABLE IF NOT EXISTS ${PROGRESS}.progress (name VARCHAR PRIMARY KEY, state VARCHAR NOT NULL)`,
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
      return new WorkingCopy(options.file, instance, connection, states);
    } catch (error) {
      connection.closeSync();
      instance.closeSync();
      throw error;
    }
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

  /** Where each table's next pull starts, for the copy once published. */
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

  /** Drops the tables the service no longer has. */
  async keepOnly(names: readonly string[]): Promise<void> {
    const keep = new Set(names);
    for (const name of [...this.#states.keys()]) {
      if (keep.has(name)) continue;
      await this.#transaction(null, async () => {
        await this.#run(`DROP TABLE IF EXISTS ${mainTable(name)}`);
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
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
  async start(declared: SyncedTable): Promise<TableStart> {
    checkTable(declared);
    const name = declared.name;
    const state = this.#states.get(name);
    if (state === undefined) {
      const fresh: TableState = {
        table: declared,
        mark: null,
        done: false,
        pull: null,
        rows: 0,
        seq: 0,
      };
      await this.#transaction(null, async () => {
        await this.#run(`DROP TABLE IF EXISTS ${mainTable(name)}`);
        await this.#run(
          `CREATE TABLE ${mainTable(name)} (${declared.columns
            .map((column) => `${quote(column.name)} ${storedType(column)}`)
            .join(", ")})`,
        );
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
      statements.push(`DROP TABLE IF EXISTS ${mainTable(name)}`);
      statements.push(
        `CREATE TABLE ${mainTable(name)} (${declared.columns
          .map((column) => `${quote(column.name)} ${storedType(column)}`)
          .join(", ")})`,
      );
      columns.push(...declared.columns);
    } else {
      for (const column of declared.columns) {
        const had = held.get(column.name);
        if (had === undefined) {
          statements.push(
            `ALTER TABLE ${mainTable(name)} ADD COLUMN ${quote(column.name)} ${storedType(column)}`,
          );
          if (!open && !column.lookup) readAgain = true;
        } else if (!sameType(had, column)) {
          statements.push(
            `ALTER TABLE ${mainTable(name)} ALTER COLUMN ${quote(column.name)} SET DATA TYPE ${storedType(column)}`,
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
        statements.push(`ALTER TABLE ${mainTable(name)} DROP COLUMN ${quote(column.name)}`);
      }
    }
    const next: TableState = {
      ...state,
      table: { ...declared, columns },
      ...(readAgain ? { mark: null, pull: null, seq: 0 } : {}),
    };
    await this.#transaction(name, async () => {
      // A pull that was under way when the shape changed starts over in full.
      if (readAgain) {
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
        await this.#run(`DROP TABLE IF EXISTS ${keysTable(name)}`);
      }
      for (const statement of statements) await this.#run(statement);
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
        `SELECT column_name, data_type FROM duckdb_columns() WHERE schema_name = '${PROGRESS}' AND table_name = $1`,
        [`stage ${name}`],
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
  async begin(name: string, replaces: Replaces): Promise<void> {
    const state = this.#need(name);
    if (state.pull !== null) {
      if (JSON.stringify(state.pull.replaces) !== JSON.stringify(replaces)) {
        throw new NoviError(
          "internal",
          `The pull of ${name} that went on replaces other rows than the pull it went on with.`,
        );
      }
      return;
    }
    if (replaces.kind === "from" && !state.table.columns.some((c) => c.name === replaces.column)) {
      throw new NoviError(
        "internal",
        `The pull of ${name} replaces rows by "${replaces.column}", which is not one of its columns.`,
      );
    }
    const staged = replaces.kind !== "rows";
    const sweeps = replaces.kind === "rows" && replaces.sweep === true;
    const next: TableState = { ...state, pull: { replaces, resume: null, staged }, seq: 0 };
    await this.#transaction(name, async () => {
      if (sweeps) {
        await this.#run(`DROP TABLE IF EXISTS ${keysTable(name)}`);
        await this.#run(
          `CREATE TABLE ${keysTable(name)} (${state.table.key
            .map((key) => {
              const column = state.table.columns.find((each) => each.name === key) as SyncedColumn;
              return `${quote(key)} ${storedType(column)}`;
            })
            .join(", ")})`,
        );
      }
      if (staged) {
        await this.#run(`DROP TABLE IF EXISTS ${stageTable(name)}`);
        await this.#run(
          `CREATE TABLE ${stageTable(name)} (${quote(SEQ)} BIGINT, ${state.table.columns
            .map((column) => `${quote(column.name)} ${storedType(column)}`)
            .join(", ")})`,
        );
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

  /** Adds or widens the columns a batch brings, on the table and on its stage. */
  async #addColumns(state: TableState, columns: readonly SyncedColumn[]): Promise<void> {
    const name = state.table.name;
    const targets = [mainTable(name), ...(state.pull?.staged ? [stageTable(name)] : [])];
    const list = [...state.table.columns];
    for (const column of columns) {
      const index = list.findIndex((each) => each.name === column.name);
      if (index >= 0 && sameType(list[index] as SyncedColumn, column)) continue;
      if (index < 0 && list.some((each) => each.name.toLowerCase() === column.name.toLowerCase())) {
        throw new NoviError(
          "internal",
          `The synced table "${name}" was given a column "${column.name}" that differs from another only in case.`,
        );
      }
      for (const target of targets) {
        await this.#run(
          index < 0
            ? `ALTER TABLE ${target} ADD COLUMN ${quote(column.name)} ${storedType(column)}`
            : `ALTER TABLE ${target} ALTER COLUMN ${quote(column.name)} SET DATA TYPE ${storedType(column)}`,
        );
      }
      if (index < 0) list.push(column);
      else list[index] = column;
    }
    state.table = { ...state.table, columns: list };
    checkTable(state.table);
  }

  /** Appends rows of text to a temporary table of text columns, in chunks. */
  async #stageText(
    temporary: string,
    columns: readonly string[],
    rows:
      | readonly (readonly (string | null)[])[]
      | { count: number; at(index: number): (string | null)[] },
  ): Promise<void> {
    await this.#run(
      `CREATE TEMP TABLE ${quote(temporary)} (${columns
        .map((column) => `${quote(column)} VARCHAR`)
        .join(", ")})`,
    );
    // Rows are made into text a chunk at a time, so a large batch is never held as text whole.
    const made = "count" in rows ? rows : null;
    const listed = "count" in rows ? null : rows;
    const count = made?.count ?? listed?.length ?? 0;
    const at = (index: number): readonly (string | null)[] =>
      made ? made.at(index) : (listed?.[index] ?? []);
    const appender = await this.#connection.createAppender(temporary, "main", "temp");
    try {
      for (let start = 0; start < count; start += CHUNK_ROWS) {
        const slice: (readonly (string | null)[])[] = [];
        for (let index = start; index < Math.min(count, start + CHUNK_ROWS); index++) {
          slice.push(at(index));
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
  async write(name: string, batch: PullBatch): Promise<number> {
    const state = this.#need(name);
    const pull = state.pull;
    if (pull === null) throw new NoviError("internal", `No pull of ${name} was begun.`);
    if ((batch.deletes?.length ?? 0) > 0 && pull.replaces.kind !== "rows") {
      throw new NoviError(
        "internal",
        `A pull of ${name} that replaces a whole table or a slice of it cannot delete rows by key.`,
      );
    }
    return this.#transaction(name, async () => {
      if (batch.columns && batch.columns.length > 0) await this.#addColumns(state, batch.columns);
      const columns = pulledColumns(state.table);
      const keyColumns = state.table.key.map(
        (key) => state.table.columns.find((column) => column.name === key) as SyncedColumn,
      );
      if (batch.rows.length > 0) {
        const rows = batch.rows;
        const text = {
          count: rows.length,
          at: (index: number) => {
            const row = rows[index] as (typeof rows)[number];
            for (const key of keyColumns) {
              const value = row[key.name];
              if (value === undefined || value === null) {
                throw new NoviError(
                  "datasource-unavailable",
                  `A row of ${name} has no ${key.name}, which identifies its rows, so the sync stopped. The service sent something Novi did not expect.`,
                );
              }
            }
            return [
              String(state.seq + index),
              ...columns.map((column) => textOf(name, column, row[column.name])),
            ];
          },
        };
        await this.#stageText("novi_batch", [SEQ, ...columns.map((c) => c.name)], text);
        const list = columns.map((column) => quote(column.name)).join(", ");
        const converted = casts(columns, "b").join(", ");
        const keyOf = (source: string) => casts(keyColumns, source).join(", ");
        try {
          if (pull.staged) {
            await this.#run(
              `INSERT INTO ${stageTable(name)} (${quote(SEQ)}, ${list}) SELECT CAST(b.${quote(SEQ)} AS BIGINT), ${converted} FROM novi_batch b`,
            );
          } else {
            await this.#run(
              `DELETE FROM ${mainTable(name)} t WHERE EXISTS (SELECT 1 FROM novi_batch b WHERE ${keyColumns
                .map(
                  (key) =>
                    `t.${quote(key.name)} = CAST(b.${quote(key.name)} AS ${storedType(key)})`,
                )
                .join(" AND ")})`,
            );
            await this.#run(
              `INSERT INTO ${mainTable(name)} (${list}) SELECT ${converted} FROM novi_batch b QUALIFY row_number() OVER (PARTITION BY ${keyOf("b")} ORDER BY CAST(b.${quote(SEQ)} AS BIGINT) DESC) = 1`,
            );
          }
        } catch (error) {
          if (!conversionError(error)) throw error;
          throw new NoviError(
            "datasource-unavailable",
            `A value in ${name} does not fit its column, so the sync stopped. The service sent something Novi did not expect.`,
          );
        } finally {
          await this.#run("DROP TABLE IF EXISTS novi_batch");
        }
      }
      const deletes = batch.deletes ?? [];
      if (deletes.length > 0) {
        const text = deletes.map((key) =>
          keyColumns.map((column) => textOf(name, column, key[column.name])),
        );
        await this.#stageText(
          "novi_gone",
          keyColumns.map((column) => column.name),
          text,
        );
        try {
          await this.#run(
            `DELETE FROM ${mainTable(name)} t WHERE EXISTS (SELECT 1 FROM novi_gone g WHERE ${keyColumns
              .map(
                (key) => `t.${quote(key.name)} = CAST(g.${quote(key.name)} AS ${storedType(key)})`,
              )
              .join(" AND ")})`,
          );
        } finally {
          await this.#run("DROP TABLE IF EXISTS novi_gone");
        }
      }
      const keys = batch.keys ?? [];
      if (keys.length > 0) {
        if (!(pull.replaces.kind === "rows" && pull.replaces.sweep === true)) {
          throw new NoviError(
            "internal",
            `A pull of ${name} that does not sweep listed the keys the service has.`,
          );
        }
        const text = keys.map((key) =>
          keyColumns.map((column) => textOf(name, column, key[column.name])),
        );
        await this.#stageText(
          "novi_keys",
          keyColumns.map((column) => column.name),
          text,
        );
        try {
          await this.#run(
            `INSERT INTO ${keysTable(name)} SELECT ${casts(keyColumns, "k").join(", ")} FROM novi_keys k`,
          );
        } finally {
          await this.#run("DROP TABLE IF EXISTS novi_keys");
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
   * Ends a table's pull: a staged one replaces the table, or its slice, with
   * the last row of each key; the table is then read for this working copy,
   * and its next pull starts from `end.mark`.
   */
  async end(name: string, end: PullEnd): Promise<void> {
    const state = this.#need(name);
    const pull = state.pull;
    await this.#transaction(name, async () => {
      if (pull?.staged) {
        const columns = state.table.columns;
        const list = columns.map((column) => quote(column.name)).join(", ");
        const key = state.table.key.map(quote).join(", ");
        const latest = `SELECT ${list} FROM ${stageTable(name)} QUALIFY row_number() OVER (PARTITION BY ${key} ORDER BY ${quote(SEQ)} DESC) = 1`;
        if (pull.replaces.kind === "table") {
          await this.#run(`DROP TABLE ${mainTable(name)}`);
          await this.#run(`CREATE TABLE ${mainTable(name)} AS ${latest}`);
        } else if (pull.replaces.kind === "from") {
          const from = pull.replaces;
          const column = columns.find((each) => each.name === from.column) as SyncedColumn;
          await this.#run(
            `DELETE FROM ${mainTable(name)} t WHERE t.${quote(column.name)} >= CAST($1 AS ${storedType(column)}) OR EXISTS (SELECT 1 FROM ${stageTable(name)} s WHERE ${state.table.key
              .map((each) => `s.${quote(each)} = t.${quote(each)}`)
              .join(" AND ")})`,
            [textOf(name, column, from.value)],
          );
          await this.#run(`INSERT INTO ${mainTable(name)} (${list}) ${latest}`);
        }
        await this.#run(`DROP TABLE ${stageTable(name)}`);
      }
      if (pull?.replaces.kind === "rows" && pull.replaces.sweep === true) {
        // Rows whose key the service no longer listed are gone.
        await this.#run(
          `DELETE FROM ${mainTable(name)} t WHERE NOT EXISTS (SELECT 1 FROM ${keysTable(name)} k WHERE ${state.table.key
            .map((key) => `k.${quote(key)} = t.${quote(key)}`)
            .join(" AND ")})`,
        );
        await this.#run(`DROP TABLE ${keysTable(name)}`);
      }
      state.pull = null;
      state.done = true;
      state.mark = end.mark;
      state.seq = 0;
      await this.#save(name, state);
    });
  }

  /**
   * Finishes the working copy: fills the columns looked up from related
   * tables, drops what only the sync used, and writes it to disk. Returns
   * the declaration of its tables, for beside the file. The copy is then
   * closed, and ready to publish.
   */
  async finish(): Promise<CopyDeclaration> {
    const tables = [...this.#states.values()].map((state) => state.table);
    const byName = new Map(tables.map((table) => [table.name, table]));
    // Rows whose owner is gone go with it; a row that names no owner stays.
    for (const table of tables) {
      for (const relation of table.relations ?? []) {
        if (!relation.owner || !byName.has(relation.table)) continue;
        await this.#run(
          `DELETE FROM ${mainTable(table.name)} t WHERE t.${quote(relation.column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${mainTable(relation.table)} r WHERE r.${quote(relation.references)} = t.${quote(relation.column)})`,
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
          await this.#run(`UPDATE ${mainTable(table.name)} SET ${quote(column.name)} = NULL`);
          continue;
        }
        await this.#run(
          `UPDATE ${mainTable(table.name)} SET ${quote(column.name)} = (SELECT CAST(r.${quote(source.name)} AS ${storedType(column)}) FROM ${mainTable(related.name)} r WHERE r.${quote(relation.references)} = ${mainTable(table.name)}.${quote(relation.column)} LIMIT 1)`,
        );
      }
    }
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
