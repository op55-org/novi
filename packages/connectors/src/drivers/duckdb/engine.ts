import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type DuckDBConnection,
  type DuckDBDataChunk,
  DuckDBInstance,
  type DuckDBPreparedStatement,
  type DuckDBResult,
  type DuckDBType,
  StatementType,
} from "@duckdb/node-api";
import bindings from "@duckdb/node-bindings";
import { NoviError, SQL_LANGUAGE } from "@novi/core/engine";
import { ByteMeter } from "../../batch-bytes.ts";
import {
  emptyStatement,
  invalidSetting,
  messageOf,
  multipleStatements,
  notReadOnly,
  queryFailed,
  resourcesExhausted,
  unavailable,
} from "../../errors.ts";
import { serveDriver } from "../../host/serve.ts";
import { ResourcePool } from "../../pool.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  RunControl,
} from "../../run-control.ts";
import { lex } from "../../sql-lexer.ts";
import { checkWholeText } from "../../statement-gate.ts";
import type {
  ConnectContext,
  Connection,
  DriverValue,
  IntrospectedTable,
  IntrospectOptions,
  RunColumn,
  RunHandle,
  RunOptions,
  RunRequest,
  SqlParam,
  StopOutcome,
} from "../../types.ts";
import { columnCollations } from "../column-collations.ts";
import { duckdbColumnType } from "./column-type.ts";
import { type DuckdbOpenFailure, readSettings } from "./driver.ts";
import { jsonRows } from "./text.ts";
import { chunkRows, clearChunk } from "./types.ts";

/** Tables per page of `introspect`. */
const PAGE_SIZE = 100;

/**
 * DuckDB's home directory (what `~` stands for) and the folder of its
 * stored secrets, which it would otherwise take from the server user's
 * home: a path that names nothing, since external access is off and no
 * secret is stored.
 */
export const NO_HOME = "/nonexistent";

type Settings = ReturnType<typeof readSettings>;

/** The pool in the child. The extra words name the file as its owner knows it. */
export function openDuckdb(
  config: Parameters<typeof readSettings>[0],
  context: ConnectContext,
  openWords: Readonly<Record<DuckdbOpenFailure, string>>,
): Connection {
  return new DuckdbSource(readSettings(config), context, openWords);
}

export default serveDriver((words) => ({
  async connect(config, context) {
    return openDuckdb(config, context, words as Readonly<Record<DuckdbOpenFailure, string>>);
  },
}));

/** Removes everything inside `directory`, keeping the folder. */
async function empty(directory: string): Promise<void> {
  const entries = await readdir(directory).catch(() => []);
  await Promise.all(
    entries.map((entry) => rm(join(directory, entry), { recursive: true, force: true })),
  );
}

/** A data file and the table it becomes. */
interface DataFile {
  path: string;
  table: string;
  reader: "read_csv" | "read_parquet" | "read_json";
}

/** The reader for a file, from its extension; a compression extension is looked past. */
function readerFor(path: string): DataFile["reader"] {
  const name = basename(path)
    .toLowerCase()
    .replace(/\.(gz|zst)$/, "");
  if (/\.(csv|tsv|txt)$/.test(name)) return "read_csv";
  if (/\.(parquet|pq)$/.test(name)) return "read_parquet";
  if (/\.(json|jsonl|ndjson)$/.test(name)) return "read_json";
  throw invalidSetting(
    `Novi reads CSV, Parquet, and JSON data files; "${basename(path)}" is none of these. Use a .csv, .parquet, or .json file.`,
  );
}

/** The table a data file becomes: its name without extensions, made unique among `taken`. */
function tableFor(path: string, taken: Set<string>): string {
  const stem =
    basename(path)
      .replace(/(\.(gz|zst))?$/i, "")
      .replace(/\.[^.]*$/, "") || "data";
  let name = stem;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem}_${n}`;
  taken.add(name.toLowerCase());
  return name;
}

/**
 * Binds a statement's values. The client binds a whole JavaScript number as
 * a 64-bit integer and refuses one past that range, so such a number (a
 * double, like 1e300) is bound as the double it is.
 */
function bindParams(prepared: DuckDBPreparedStatement, params: readonly SqlParam[]): void {
  params.forEach((value, index) => {
    if (typeof value === "number" && (value >= 2 ** 63 || value < -(2 ** 63))) {
      prepared.bindDouble(index + 1, value);
    } else {
      prepared.bindValue(index + 1, value);
    }
  });
}

const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const quoteText = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** What DuckDB's message for a failure means to a person. */
export function translate(error: unknown): unknown {
  if (error instanceof NoviError) return error;
  const message = messageOf(error);
  if (/^Permission Error/i.test(message)) {
    return new NoviError(
      "invalid-query",
      "Queries on this data source may read only its own files and tables. Remove the reference to other files, extensions, or databases.",
    );
  }
  if (/read-only mode|read only mode|attached in read-only/i.test(message)) return notReadOnly();
  if (/^INTERRUPT/i.test(message))
    return new NoviError("query-cancelled", "The query was cancelled.");
  if (/^Out of Memory Error/i.test(message)) {
    return resourcesExhausted(
      "The query needed more memory than this data source may use. Narrow it with filters, or raise the data source's memory limit.",
      message,
    );
  }
  return queryFailed(message.replace(/^Failed to extract statements: /, ""));
}

/** Maps a failure to open the database to the words for why (`DuckdbDriverOptions.openWords`). */
function openError(error: unknown, words: Readonly<Record<DuckdbOpenFailure, string>>): NoviError {
  if (error instanceof NoviError) return error;
  const message = messageOf(error);
  if (/lock/i.test(message)) return unavailable(words.locked);
  if (
    /not a valid DuckDB database|not a DuckDB|invalid.*magic|unable to open database/i.test(message)
  ) {
    return unavailable(words["not-duckdb"]);
  }
  if (/version/i.test(message)) return unavailable(words.version);
  return unavailable(words.other);
}

/** The instance, opened and locked down once, and what each new connection needs. */
interface Opened {
  instance: DuckDBInstance;
  dataFiles: DataFile[];
  /** The folder queries spill to, emptied when the instance opens and closes; null for none. */
  spill: string | null;
}

class DuckdbSource implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #pool: ResourcePool<DuckDBConnection>;
  readonly #openWords: Readonly<Record<DuckdbOpenFailure, string>>;
  #opened: Promise<Opened> | null = null;
  #closed = false;

  constructor(
    settings: Settings,
    context: ConnectContext,
    openWords: Readonly<Record<DuckdbOpenFailure, string>>,
  ) {
    this.#settings = settings;
    this.#context = context;
    this.#openWords = openWords;
    this.#pool = new ResourcePool(settings.size, {
      create: async () => {
        const opened = await this.#open();
        const connection = await opened.instance.connect();
        try {
          // Data files are views of each connection: DuckDB keeps temporary
          // views per connection, and the database itself may be read-only.
          for (const file of opened.dataFiles) {
            await connection.run(
              `CREATE OR REPLACE TEMP VIEW ${quoteName(file.table)} AS SELECT * FROM ${file.reader}(${quoteText(file.path)})`,
            );
          }
        } catch (error) {
          connection.closeSync();
          throw unavailable(`Novi could not read a data file: ${messageOf(error).split("\n")[0]}`);
        }
        return connection;
      },
      destroy: (connection) => connection.closeSync(),
      // A connection is closed only once its query has ended: closing one
      // mid-query leaves the query's work hanging.
      stop: (connection) => connection.interrupt(),
    });
  }

  /** Opens the instance once, checks the files, and locks it down. */
  #open(): Promise<Opened> {
    if (this.#opened === null) {
      this.#opened = this.#openOnce();
      // A failure is not kept: the next call tries again (the file may be back).
      this.#opened.catch(() => {
        this.#opened = null;
      });
    }
    return this.#opened;
  }

  async #openOnce(): Promise<Opened> {
    if (this.#closed) throw unavailable("This data source was closed.");
    const settings = this.#settings;
    const database =
      settings.path === undefined ? null : await this.#context.resolveFile(settings.path);
    const taken = new Set<string>();
    const dataFiles: DataFile[] = [];
    for (const path of settings.dataFiles) {
      const reader = readerFor(path);
      const real = await this.#context.resolveFile(path);
      dataFiles.push({ path: real, reader, table: tableFor(path, taken) });
    }
    // Spilling only to the folder Novi gives this data source, and only when
    // asked: otherwise a query that outgrows the limit fails rather than
    // writing beside the database or in the server's folder.
    const workDirectory = this.#context.workDirectory;
    const spill =
      settings.spillLimitGb !== null && workDirectory !== undefined ? await workDirectory() : null;
    if (spill !== null) await empty(spill);
    let instance: DuckDBInstance;
    try {
      instance = await DuckDBInstance.create(database ?? ":memory:", {
        ...(database === null ? {} : { access_mode: "READ_ONLY" }),
        autoinstall_known_extensions: "false",
        autoload_known_extensions: "false",
        allow_community_extensions: "false",
        allow_unsigned_extensions: "false",
        temp_directory: spill ?? "",
        ...(spill === null ? {} : { max_temp_directory_size: `${settings.spillLimitGb}GB` }),
        memory_limit: `${settings.memoryLimitMb}MB`,
        // The allocator of DuckDB's own, which its builds for Linux with glibc have, otherwise
        // keeps what a query freed until the same thread works again, and a process at rest holds
        // the memory of each large answer it gave. Nothing in other builds.
        allocator_background_threads: "true",
        // Settings anyone with SQL can read (`current_setting`): none names the server's home,
        // and no secret is ever kept in a file.
        home_directory: NO_HOME,
        secret_directory: `${NO_HOME}/secrets`,
        allow_persistent_secrets: "false",
      });
    } catch (error) {
      throw openError(error, this.#openWords);
    }
    const setup = await instance.connect();
    try {
      if (dataFiles.length > 0) {
        const existing = await jsonRows(
          setup,
          "SELECT lower(table_name) FROM duckdb_tables() WHERE database_name = current_database() UNION ALL SELECT lower(view_name) FROM duckdb_views() WHERE database_name = current_database() AND NOT internal",
        );
        const names = new Set(existing.map((row) => String(row[0])));
        const clash = dataFiles.find((file) => names.has(file.table.toLowerCase()));
        if (clash !== undefined) {
          throw invalidSetting(
            `The data file ${basename(clash.path)} would be named ${clash.table}, like a table already in the database. Rename the file.`,
          );
        }
        const allowed = dataFiles.map((file) => quoteText(file.path)).join(", ");
        await setup.run(`SET GLOBAL allowed_paths = [${allowed}]`);
      }
      await setup.run("SET GLOBAL TimeZone = 'UTC'");
      await setup.run("SET GLOBAL enable_external_access = false");
      await setup.run("SET GLOBAL lock_configuration = true");
    } catch (error) {
      setup.closeSync();
      instance.closeSync();
      if (error instanceof NoviError) throw error;
      throw unavailable(
        `Novi could not prepare the DuckDB data source: ${messageOf(error).split("\n")[0]}`,
      );
    }
    setup.closeSync();
    if (this.#closed) {
      instance.closeSync();
      throw unavailable("This data source was closed.");
    }
    return { instance, dataFiles, spill };
  }

  async test(): Promise<{ version: string }> {
    const connection = await this.#pool.acquire();
    try {
      const [row] = await jsonRows(connection, "SELECT version()");
      return { version: `DuckDB ${String(row?.[0] ?? "")}` };
    } finally {
      this.#pool.release(connection, true);
    }
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const connection = await this.#pool.acquire();
    try {
      // DuckDB's catalog functions read the whole catalog at each call, so it is read once
      // per listing, from `after` on, and handed over a page at a time.
      const tables = await readCatalog(
        connection,
        options.schemas,
        options.after ? [options.after.schema ?? "", options.after.name] : null,
      );
      for (let start = 0; start < tables.length; start += PAGE_SIZE) {
        if (options.signal?.aborted) {
          throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
        }
        yield tables.slice(start, start + PAGE_SIZE);
      }
    } catch (error) {
      throw translate(error);
    } finally {
      this.#pool.release(connection, true);
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "DuckDB runs SQL statements only.");
    }
    const text = request.text;
    const params = request.params as SqlParam[];
    checkWholeText(text);
    if (lex(text, this.#context.syntax(SQL_LANGUAGE)).statements.length === 0)
      throw emptyStatement();
    const control = new RunControl(options);
    let connection: DuckDBConnection;
    try {
      connection = await this.#pool.acquire(control);
    } catch (error) {
      control.dispose();
      throw control.settle(error);
    }
    return streamStatement(connection, text, params, control, options, () =>
      this.#pool.release(connection, true),
    );
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#pool.close();
    const opened = this.#opened;
    this.#opened = null;
    if (opened === null) return;
    let instance: DuckDBInstance;
    let spill: string | null;
    try {
      ({ instance, spill } = await opened);
    } catch {
      return; // It never opened; nothing to close.
    }
    // Runs that were stopped give their connections back as their queries
    // end. One whose caller never lets go keeps the instance open until it
    // is collected, rather than closing it under a running query.
    if (await this.#pool.drained(5000)) {
      instance.closeSync();
      if (spill !== null) await empty(spill);
    }
  }
}

/**
 * Closes a result, whatever its columns are. The library reads their types
 * first, throws for one it does not know (a TYPE, also within a list), and
 * leaves the result open, which keeps its rows in memory and its connection
 * from another query. Such a type cannot be refused before the statement
 * runs: a column whose type hangs on a parameter reads the same until then.
 */
function closeResult(result: DuckDBResult): void {
  try {
    result.closeSync();
  } catch {
    // biome-ignore lint/complexity/useLiteralKeys: TypeScript lets a protected property be read only so.
    bindings.destroy_result_sync(result["result"]);
  }
}

/**
 * Runs one read-only statement on a connection and streams its rows.
 * `giveConnection` is called once the statement's query has ended, which
 * is a stop's confirmation; a statement that is not a query is refused.
 * `words` says what a failure means to a person.
 */
export async function streamStatement(
  connection: DuckDBConnection,
  text: string,
  params: readonly SqlParam[],
  control: RunControl,
  options: RunOptions,
  giveConnection: () => void,
  words: (error: unknown) => unknown = translate,
): Promise<RunHandle> {
  // The connection goes back once its query has ended: that is the stop's confirmation.
  let giveBack: () => void = () => undefined;
  const given = new Promise<StopOutcome>((resolve) => {
    giveBack = () => resolve(CONFIRMED);
  });
  control.onStop(() => {
    connection.interrupt();
    options.lingering?.(given);
  });
  let prepared: DuckDBPreparedStatement | null = null;
  let result: DuckDBResult | null = null;
  /** Lets go of all the statement holds. The connection goes back whatever else fails. */
  const end = () => {
    try {
      if (chunk !== null) clearChunk(chunk);
      chunk = null;
      if (result !== null) closeResult(result);
      prepared?.destroySync();
    } finally {
      giveConnection();
      giveBack();
    }
  };
  let chunk: DuckDBDataChunk | null = null;
  let types: DuckDBType[] = [];
  // A chunk's rows are converted a batch at a time; what a batch leaves of
  // the chunk is converted for the next.
  const meter = new ByteMeter(options.maxBytes, options.maxRowBytes);
  let next = 0;
  const fromChunk = (current: DuckDBDataChunk) => {
    const taken = chunkRows(current, types, next, meter);
    next = taken.next;
    if (next >= current.rowCount) {
      clearChunk(current);
      chunk = null;
    }
    return taken.rows;
  };
  let columns: RunColumn[];
  let first: DriverValue[][] | null = null;
  try {
    const extracted = await connection.extractStatements(text);
    if (extracted.count > 1) throw multipleStatements();
    if (extracted.count === 0) throw emptyStatement();
    prepared = await extracted.prepare(0);
    // DuckDB's own parser says what the statement is: only queries run.
    if (prepared.statementType !== StatementType.SELECT) throw notReadOnly();
    if (params.length > 0 || prepared.parameterCount > 0) bindParams(prepared, params);
    control.throwIfStopped();
    result = await prepared.stream();
    types = result.columnTypes();
    columns = result.columnNames().map((name, index) => {
      const type = types[index];
      const typeName = type?.toString() ?? "";
      return { name, databaseType: typeName, baseType: duckdbColumnType(typeName).baseType };
    });
    chunk = await result.fetchChunk();
    if (chunk?.rowCount === 0) chunk = null;
    if (chunk !== null) first = fromChunk(chunk);
  } catch (error) {
    control.dispose();
    end();
    throw control.settle(words(error));
  }
  let done = first === null;
  const open = result;
  const source: BatchSource = {
    async read() {
      if (chunk !== null) return control.counted(fromChunk(chunk), meter.batchBytes);
      if (done) return COMPLETE;
      const fetched = await open.fetchChunk();
      // An empty chunk is DuckDB's end of the result.
      if (fetched === null || fetched.rowCount === 0) {
        done = true;
        return COMPLETE;
      }
      chunk = fetched;
      next = 0;
      return control.counted(fromChunk(fetched), meter.batchBytes);
    },
    async release() {
      end();
    },
    translate: words,
  };
  return {
    columns,
    batches: new BatchStream(source, control, first),
    engineId: null,
    // What a batch leaves of a chunk stays in DuckDB's memory, unconverted.
    readAhead: () => ({ rows: 0, bytes: 0 }),
  };
}

/**
 * The tables and views people can read after `after` (schema, name), in
 * that order, with their columns and keys; system catalogs left out.
 */
async function readCatalog(
  connection: DuckDBConnection,
  schemas: readonly string[] | undefined,
  after: [string, string] | null,
): Promise<IntrospectedTable[]> {
  const rows = (sql: string, values: string[] = []) => jsonRows(connection, sql, values);
  const where = "database_name IN (current_database(), 'temp') AND NOT internal";
  const only = schemas === undefined || schemas.length === 0 ? [] : [...schemas];
  const chosen = only.length === 0 ? "" : `AND schema_name IN (${only.map(() => "?").join(", ")})`;
  const from =
    after === null ? "" : "AND (schema_name > ? OR (schema_name = ? AND table_name > ?))";
  const fromValues = after === null ? [] : [after[0], after[0], after[1]];
  const relations = await rows(
    `SELECT schema_name, table_name, kind, comment, estimated_size, ddl, current_setting('default_collation') FROM (
       SELECT schema_name, table_name, 'table' AS kind, comment, estimated_size, sql AS ddl FROM duckdb_tables() WHERE ${where}
       UNION ALL
       SELECT schema_name, view_name, 'view', comment, NULL, NULL FROM duckdb_views() WHERE ${where}
     ) WHERE true ${chosen} ${from}
     ORDER BY 1, 2`,
    [...only, ...fromValues],
  );
  if (relations.length === 0) return [];
  const columns = await rows(
    `SELECT schema_name, table_name, column_name, data_type, is_nullable, comment
     FROM duckdb_columns() WHERE ${where} ${from} ORDER BY schema_name, table_name, column_index`,
    fromValues,
  );
  const constraints = await rows(
    `SELECT schema_name, table_name, constraint_type, constraint_column_names, referenced_table, referenced_column_names
     FROM duckdb_constraints()
     WHERE database_name = current_database() AND constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY') ${from}`,
    fromValues,
  );
  const key = (schema: unknown, table: unknown) => `${String(schema)}\u0000${String(table)}`;
  const primary = new Map<string, Set<string>>();
  const foreign = new Map<string, IntrospectedTable["foreignKeys"]>();
  for (const [schema, table, type, names, referencedTable, referencedNames] of constraints) {
    const columnNames = Array.isArray(names) ? names.map(String) : [];
    const id = key(schema, table);
    if (type === "PRIMARY KEY") {
      primary.set(id, new Set(columnNames));
    } else if (
      columnNames.length === 1 &&
      Array.isArray(referencedNames) &&
      referencedNames.length === 1
    ) {
      const list = foreign.get(id) ?? [];
      list.push({
        column: columnNames[0] ?? "",
        // DuckDB keeps a key's target in the same schema as the table.
        references: {
          schema: String(schema),
          table: String(referencedTable),
          column: String(referencedNames[0]),
        },
        enforced: true,
      });
      foreign.set(id, list);
    }
  }
  const columnsOf = new Map<string, IntrospectedTable["columns"]>();
  for (const [schema, table, name, dataType, nullable, comment] of columns) {
    const id = key(schema, table);
    const list = columnsOf.get(id) ?? [];
    const type = duckdbColumnType(String(dataType));
    list.push({
      name: String(name),
      databaseType: String(dataType),
      baseType: type.baseType,
      temporalStorage: type.temporalStorage,
      nullable: nullable === true,
      primaryKey: primary.get(id)?.has(String(name)) ?? false,
      declaredPrimaryKey: false,
      position: list.length,
      description: typeof comment === "string" && comment !== "" ? comment : null,
    });
    columnsOf.set(id, list);
  }
  const tables = relations.map(
    ([schema, table, kind, comment, estimate, ddl, defaultOrder]): IntrospectedTable => {
      const id = key(schema, table);
      // The column catalog leaves collation_name empty even on columns
      // with an explicit order. The table definition retains it.
      const collations = columnCollations(ddl);
      const columns = columnsOf.get(id) ?? [];
      for (const column of columns) {
        if (column.baseType !== "string") continue;
        const order = collations.get(column.name);
        const actual = order === null ? defaultOrder : order;
        if (typeof actual === "string" && /^(?:binary|c|posix)?$/i.test(actual))
          column.exactGrouping = true;
      }
      const rowEstimate = estimate === null || estimate === undefined ? null : Number(estimate);
      return {
        schema: String(schema),
        name: String(table),
        kind: kind === "view" ? "view" : "table",
        description: typeof comment === "string" && comment !== "" ? comment : null,
        rowEstimate: rowEstimate !== null && Number.isFinite(rowEstimate) ? rowEstimate : null,
        columns,
        foreignKeys: foreign.get(id) ?? [],
        partitionKey: [],
        sortKey: [],
        // A DuckDB file keeps rows in the order they were written, by no key it could name.
        mainTime: null,
      };
    },
  );
  return tables;
}
