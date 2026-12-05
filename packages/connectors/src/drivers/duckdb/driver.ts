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
import { type FormSpec, type FormValue, NoviError } from "@novi/core";
import { ByteMeter } from "../../batch-bytes.ts";
import { integerSetting, textSetting } from "../../config.ts";
import {
  emptyStatement,
  invalidSetting,
  messageOf,
  multipleStatements,
  notReadOnly,
  queryFailed,
  unavailable,
} from "../../errors.ts";
import { ResourcePool } from "../../pool.ts";
import { type BatchSource, BatchStream, RunControl } from "../../run-control.ts";
import { lex, SQLITE_LEXER } from "../../sql-lexer.ts";
import type {
  ConnectContext,
  Connection,
  Driver,
  IntrospectedTable,
  IntrospectOptions,
  RunHandle,
  RunOptions,
  RunRequest,
  SqlParam,
} from "../../types.ts";
import { chunkRows, duckdbColumnType } from "./types.ts";

/** Tables per page of `introspect`. */
const PAGE_SIZE = 100;

const form: FormSpec = {
  sections: [
    {
      description:
        "Give a DuckDB database file, data files, or both. Novi opens everything read-only, and queries cannot read any other file.",
      controls: [
        {
          key: "path",
          kind: "text",
          label: "Database file",
          help: "The full path of a DuckDB database file on Novi's server, such as /data/analytics.duckdb. Leave it empty to query only the data files below.",
          placeholder: "/data/analytics.duckdb",
        },
        {
          key: "dataFiles",
          kind: "text",
          multiline: true,
          label: "Data files",
          help: "CSV, Parquet, or JSON files to query as tables, one full path per line. Each becomes a table named after its file: /data/sales.csv becomes sales.",
          placeholder: "/data/sales.csv\n/data/events.parquet",
        },
        {
          key: "maxConnections",
          kind: "number",
          label: "Queries at once",
          help: "How many queries may run at the same time.",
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
          help: "The most memory this data source's queries may use together. A query that needs more fails instead of slowing the server.",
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
          help: "Lets a query that needs more memory than the limit (a top 10 by a column with many values, an exact count of distinct values over a very large table) finish by writing its work to a folder Novi makes for this data source in its data directory. The data source's data is then written to the server's disk while the query runs. The folder is emptied when the data source is opened and closed.",
          default: false,
          advanced: true,
        },
        {
          key: "spillLimitGb",
          kind: "number",
          label: "Disk at most (GB)",
          help: "The most disk the data source's queries may use together; a query that needs more fails.",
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
export function duckdbDriver(): Driver {
  return {
    id: "duckdb",
    displayName: "DuckDB",
    form,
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
    },
    async connect(config, context) {
      return new DuckdbSource(readSettings(config), context);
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

const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const quoteText = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** What DuckDB's message for a failure means to a person. */
function translate(error: unknown): unknown {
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
    return new NoviError(
      "query-failed",
      "The query needed more memory than this data source may use. Narrow it with filters, or raise the data source's memory limit.",
    );
  }
  return queryFailed(message.replace(/^Failed to extract statements: /, ""));
}

/** Maps a failure to open the database to a message about the file. */
function openError(error: unknown): NoviError {
  if (error instanceof NoviError) return error;
  const message = messageOf(error);
  if (/lock/i.test(message)) {
    return unavailable(
      "Another program has the DuckDB file open for writing. Close it, or give Novi a copy of the file.",
    );
  }
  if (
    /not a valid DuckDB database|not a DuckDB|invalid.*magic|unable to open database/i.test(message)
  ) {
    return unavailable("The file is not a DuckDB database. Check the path.");
  }
  if (/version/i.test(message)) {
    return unavailable(
      "The DuckDB file was written by a different version of DuckDB than Novi's. Export it with that version, or upgrade Novi.",
    );
  }
  return unavailable("Novi could not open the DuckDB file. Check that it is a DuckDB database.");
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
  #opened: Promise<Opened> | null = null;
  #closed = false;

  constructor(settings: Settings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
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
      });
    } catch (error) {
      throw openError(error);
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
      const tables = await readCatalog(connection, options.schemas);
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
    if (lex(text, SQLITE_LEXER).statements.length === 0) throw emptyStatement();
    const control = new RunControl(options);
    let connection: DuckDBConnection;
    try {
      connection = await this.#pool.acquire(control);
    } catch (error) {
      control.dispose();
      throw control.settle(error);
    }
    control.onStop(() => connection.interrupt());
    let prepared: DuckDBPreparedStatement | null = null;
    let result: DuckDBResult | null = null;
    const cleanUp = () => {
      result?.closeSync();
      prepared?.destroySync();
    };
    let first: Awaited<ReturnType<DuckDBResult["fetchChunk"]>>;
    let types: DuckDBType[];
    try {
      const extracted = await connection.extractStatements(text);
      if (extracted.count > 1) throw multipleStatements();
      if (extracted.count === 0) throw emptyStatement();
      prepared = await extracted.prepare(0);
      // DuckDB's own parser says what the statement is: only queries run.
      if (prepared.statementType !== StatementType.SELECT) throw notReadOnly();
      if (params.length > 0 || prepared.parameterCount > 0) prepared.bind([...params]);
      control.throwIfStopped();
      result = await prepared.stream();
      types = result.columnTypes();
      first = await result.fetchChunk();
    } catch (error) {
      control.dispose();
      cleanUp();
      this.#pool.release(connection, true);
      throw control.settle(translate(error));
    }
    const columns = result.columnNames().map((name, index) => {
      const type = types[index];
      const typeName = type?.toString() ?? "";
      return { name, databaseType: typeName, baseType: duckdbColumnType(typeName).baseType };
    });
    // A chunk's rows are converted a batch at a time; what a batch leaves of
    // the chunk is converted for the next.
    const meter = new ByteMeter(options.maxBytes);
    let chunk = first === null || first.rowCount === 0 ? null : first;
    let next = 0;
    let done = chunk === null;
    const fromChunk = (current: DuckDBDataChunk) => {
      const taken = chunkRows(current, types, next, meter);
      next = taken.next;
      if (next >= current.rowCount) chunk = null;
      return taken.rows;
    };
    const firstRows = chunk === null ? [] : fromChunk(chunk);
    const open = result;
    const pool = this.#pool;
    const source: BatchSource = {
      async read() {
        if (chunk !== null) return fromChunk(chunk);
        if (done) return null;
        const fetched = await open.fetchChunk();
        if (fetched === null || fetched.rowCount === 0) {
          done = true;
          return null;
        }
        chunk = fetched;
        next = 0;
        return fromChunk(fetched);
      },
      async release() {
        cleanUp();
        pool.release(connection, true);
      },
      translate,
    };
    return { columns, batches: new BatchStream(source, control, firstRows), engineId: null };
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

/** Every table and view people can read, with columns and keys; system catalogs left out. */
async function readCatalog(
  connection: DuckDBConnection,
  schemas: readonly string[] | undefined,
): Promise<IntrospectedTable[]> {
  const rows = async (sql: string) => (await connection.runAndReadAll(sql)).getRowsJson();
  const where = "database_name IN (current_database(), 'temp') AND NOT internal";
  const relations = await rows(
    `SELECT schema_name, table_name, 'table', comment, estimated_size FROM duckdb_tables() WHERE ${where}
     UNION ALL
     SELECT schema_name, view_name, 'view', comment, NULL FROM duckdb_views() WHERE ${where}
     ORDER BY 1, 2`,
  );
  const columns = await rows(
    `SELECT schema_name, table_name, column_name, data_type, is_nullable, comment
     FROM duckdb_columns() WHERE ${where} ORDER BY schema_name, table_name, column_index`,
  );
  const constraints = await rows(
    `SELECT schema_name, table_name, constraint_type, constraint_column_names, referenced_table, referenced_column_names
     FROM duckdb_constraints()
     WHERE database_name = current_database() AND constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY')`,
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
  const wanted = schemas === undefined || schemas.length === 0 ? null : new Set(schemas);
  return relations
    .filter(([schema]) => wanted === null || wanted.has(String(schema)))
    .map(([schema, table, kind, comment, estimate]) => {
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
}
