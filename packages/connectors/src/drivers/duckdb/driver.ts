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
import { type FormSpec, type FormValue, NoviError, SQL_LANGUAGE } from "@novi/core";
import { ByteMeter } from "../../batch-bytes.ts";
import { integerSetting, textSetting } from "../../config.ts";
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
import { ResourcePool } from "../../pool.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  RunControl,
  untilStopped,
} from "../../run-control.ts";
import { lex } from "../../sql-lexer.ts";
import {
  type ConnectContext,
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type DriverValue,
  type IntrospectedTable,
  type IntrospectOptions,
  type RunHandle,
  type RunOptions,
  type RunRequest,
  type SqlParam,
  type StopOutcome,
} from "../../types.ts";
import { chunkRows, duckdbColumnType } from "./types.ts";

/** Tables per page of `introspect`. */
const PAGE_SIZE = 100;

/**
 * DuckDB's home directory (what `~` stands for) and the folder of its
 * stored secrets, which it would otherwise take from the server user's
 * home: a path that names nothing, since external access is off and no
 * secret is stored.
 */
export const NO_HOME = "/nonexistent";

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const form: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "path",
          kind: "text",
          label: "File on the server that runs Novi",
          help: "The path of a DuckDB file in one of the folders below. Leave it empty to read data files alone.",
          serverPath: true,
        },
        {
          key: "dataFiles",
          kind: "text",
          multiline: true,
          label: "Data files on the server that runs Novi",
          help: "CSV, Parquet, or JSON files in those folders, one path a line.",
          serverPath: true,
        },
        {
          key: "maxConnections",
          kind: "number",
          label: "Queries at once",
          min: 1,
          max: 16,
          integer: true,
          default: 2,
          advanced: true,
        },
        {
          key: "memoryLimitMb",
          kind: "number",
          label: "Memory limit (MB)",
          min: 64,
          max: 1_048_576,
          integer: true,
          default: 2048,
          advanced: true,
        },
        {
          key: "spill",
          kind: "toggle",
          label: "Use disk when memory runs out",
          help: "Writes data from this source to the server's disk.",
          default: false,
          advanced: true,
        },
        {
          key: "spillLimitGb",
          kind: "number",
          label: "Disk at most (GB)",
          min: 1,
          max: 10_000,
          integer: true,
          default: 10,
          advanced: true,
          visibleWhen: { key: "spill", in: [true] },
        },
      ],
    },
  ],
};

/**
 * DuckDB database files, and CSV, Parquet, and JSON files read through
 * DuckDB, with `@duckdb/node-api`. Queries run on DuckDB's own threads, so
 * they do not block the server.
 */
/** Why a database file could not be opened. */
export type DuckdbOpenFailure = "locked" | "not-duckdb" | "version" | "other";

export interface DuckdbDriverOptions {
  /**
   * What a person reads when the database file cannot be opened, by why:
   * a driver built on this one for files of its own (a synced source's
   * copy) says what to do about those. The words about a file someone
   * chose (check the path) when absent.
   */
  openWords?: Readonly<Record<DuckdbOpenFailure, string>> | undefined;
}

const FILE_OPEN_WORDS: Readonly<Record<DuckdbOpenFailure, string>> = {
  locked:
    "Another program has the DuckDB file open for writing. Close it, or give Novi a copy of the file.",
  "not-duckdb": "The file is not a DuckDB database. Check the path.",
  version:
    "The DuckDB file was written by a different version of DuckDB than Novi's. Export it with that version, or upgrade Novi.",
  other: "Novi could not open the DuckDB file. Check that it is a DuckDB database.",
};

export function duckdbDriver(options: DuckdbDriverOptions = {}): Driver {
  const openWords = options.openWords ?? FILE_OPEN_WORDS;
  return {
    id: "duckdb",
    displayName: "DuckDB",
    form,
    // A file each server opens, which may be on storage they share.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      // DuckDB interrupts the connection's query in-process; it then fails as interrupted.
      cancellation: "confirmed",
      readOnly: "connection",
      binds: true,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
      resumesListing: true,
    },
    async connect(config, context) {
      return new DuckdbSource(readSettings(config), context, openWords);
    },
  };
}

interface Settings {
  path: string | undefined;
  dataFiles: string[];
  size: number;
  memoryLimitMb: number;
  /** The most disk queries may use when memory runs out, in gigabytes; null to use none. */
  spillLimitGb: number | null;
}

function readSettings(config: FormValue): Settings {
  const path = textSetting(config, "path");
  const dataFiles = (textSetting(config, "dataFiles") ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (path === undefined && dataFiles.length === 0) {
    throw invalidSetting("Enter a DuckDB database file, data files, or both.");
  }
  return {
    path,
    dataFiles,
    size: integerSetting(config, "maxConnections", 2, {
      min: 1,
      max: 16,
      label: "Queries at once",
    }),
    memoryLimitMb: integerSetting(config, "memoryLimitMb", 2048, {
      min: 64,
      max: 1_048_576,
      label: "Memory limit",
    }),
    spillLimitGb:
      config.spill === true
        ? integerSetting(config, "spillLimitGb", 10, {
            min: 1,
            max: 10_000,
            label: "Disk at most",
          })
        : null,
  };
}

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
        const existing = await setup.runAndReadAll(
          "SELECT lower(table_name) FROM duckdb_tables() WHERE database_name = current_database() UNION ALL SELECT lower(view_name) FROM duckdb_views() WHERE database_name = current_database() AND NOT internal",
        );
        const names = new Set(existing.getRowsJson().map((row) => String(row[0])));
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
      const reader = await connection.runAndReadAll("SELECT version()");
      return { version: `DuckDB ${String(reader.getRowsJson()[0]?.[0] ?? "")}` };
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
    if (lex(text, this.#context.syntax(SQL_LANGUAGE)).statements.length === 0)
      throw emptyStatement();
    const control = new RunControl(options);
    let connection: DuckDBConnection;
    try {
      // A connection with the run's first room, or neither.
      connection = await control.leased(
        () => this.#pool.acquire(control),
        (unused) => this.#pool.release(unused, true),
      );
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
 * Runs one read-only statement on a connection and streams its rows. The
 * caller took the connection with the run's first room
 * (`RunControl.leased`).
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
  const release = () => {
    giveConnection();
    giveBack();
  };
  control.onStop(() => {
    connection.interrupt();
    options.lingering?.(given);
  });
  let prepared: DuckDBPreparedStatement | null = null;
  let result: DuckDBResult | null = null;
  const cleanUp = () => {
    result?.closeSync();
    prepared?.destroySync();
  };
  let first: Awaited<ReturnType<DuckDBResult["fetchChunk"]>>;
  let types: DuckDBType[];
  const { room } = control;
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
    first = await result.fetchChunk();
  } catch (error) {
    control.dispose();
    cleanUp();
    release();
    throw control.settle(words(error));
  }
  const columns = result.columnNames().map((name, index) => {
    const type = types[index];
    const typeName = type?.toString() ?? "";
    return { name, databaseType: typeName, baseType: duckdbColumnType(typeName).baseType };
  });
  // A chunk's rows are converted a batch at a time; what a batch leaves of
  // the chunk stays in DuckDB's memory and is converted for the next. Each
  // is counted in the room as it is converted.
  const meter = new ByteMeter(options.maxBytes, options.maxRowBytes, room);
  let chunk = first === null || first.rowCount === 0 ? null : first;
  let next = 0;
  let done = chunk === null;
  /** The next rows of `current`; a row the room has no space for waits there while the run asks. */
  const fromChunk = async (current: DuckDBDataChunk): Promise<DriverValue[][]> => {
    let granted = false;
    for (;;) {
      const taken = chunkRows(current, types, next, meter, room, granted);
      next = taken.next;
      if (next >= current.rowCount) chunk = null;
      if (taken.wants === undefined) return control.counted(taken.rows, meter.batchBytes);
      await untilStopped(room.ask(taken.wants), control);
      granted = true;
    }
  };
  let firstRows: DriverValue[][];
  try {
    firstRows = chunk === null ? [] : await fromChunk(chunk);
  } catch (error) {
    control.dispose();
    cleanUp();
    release();
    throw control.settle(words(error));
  }
  const open = result;
  const source: BatchSource = {
    async read() {
      if (chunk !== null) return fromChunk(chunk);
      if (done) return COMPLETE;
      const fetched = await open.fetchChunk();
      // An empty chunk is DuckDB's end of the result.
      if (fetched === null || fetched.rowCount === 0) {
        done = true;
        return COMPLETE;
      }
      chunk = fetched;
      next = 0;
      return fromChunk(fetched);
    },
    async release() {
      cleanUp();
      release();
    },
    translate: words,
  };
  return {
    columns,
    batches: new BatchStream(source, control, firstRows),
    engineId: null,
    // What a batch leaves of a chunk stays in DuckDB's memory, unconverted and uncounted.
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
  const rows = async (sql: string, values: string[] = []) =>
    (await connection.runAndReadAll(sql, values)).getRowsJson();
  const where = "database_name IN (current_database(), 'temp') AND NOT internal";
  const only = schemas === undefined || schemas.length === 0 ? [] : [...schemas];
  const chosen = only.length === 0 ? "" : `AND schema_name IN (${only.map(() => "?").join(", ")})`;
  const from =
    after === null ? "" : "AND (schema_name > ? OR (schema_name = ? AND table_name > ?))";
  const fromValues = after === null ? [] : [after[0], after[0], after[1]];
  const relations = await rows(
    `SELECT schema_name, table_name, kind, comment, estimated_size FROM (
       SELECT schema_name, table_name, 'table' AS kind, comment, estimated_size FROM duckdb_tables() WHERE ${where}
       UNION ALL
       SELECT schema_name, view_name, 'view', comment, NULL FROM duckdb_views() WHERE ${where}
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
  const tables = relations.map(([schema, table, kind, comment, estimate]): IntrospectedTable => {
    const id = key(schema, table);
    const rowEstimate = estimate === null || estimate === undefined ? null : Number(estimate);
    return {
      schema: String(schema),
      name: String(table),
      kind: kind === "view" ? "view" : "table",
      description: typeof comment === "string" && comment !== "" ? comment : null,
      rowEstimate: rowEstimate !== null && Number.isFinite(rowEstimate) ? rowEstimate : null,
      columns: columnsOf.get(id) ?? [],
      foreignKeys: foreign.get(id) ?? [],
      partitionKey: [],
      sortKey: [],
    };
  });
  return tables;
}
