import { type FormSpec, NoviError, SQL_LANGUAGE, SQLITE_FUNCTIONS } from "@novi/core";
import { droppedRow, rowBytes } from "../../batch-bytes.ts";
import { integerSetting, requiredText } from "../../config.ts";
import { notReadOnly, queryFailed, unavailable } from "../../errors.ts";
import { ResourcePool } from "../../pool.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  RunControl,
} from "../../run-control.ts";
import {
  type ConnectContext,
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type DriverValue,
  type IntrospectedTable,
  type IntrospectOptions,
  type RunColumn,
  type RunHandle,
  type RunOptions,
  type RunRequest,
  type SqlParam,
} from "../../types.ts";
import { SqliteFailure, SqliteWorker, WorkerStopped } from "./pool.ts";
import { checkSqliteStatement } from "./statement.ts";
import { inferredType, sqliteColumnType } from "./types.ts";
import type { WorkerTable } from "./worker.ts";

const BATCH_SIZE = 2000;
const BUSY_TIMEOUT_MS = 5000;
/** Tables described per page of `introspect`. */
const PAGE_SIZE = 100;

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const form: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "path",
          kind: "text",
          label: "File on the server that runs Novi",
          help: "The path of a SQLite file in one of the folders below.",
          serverPath: true,
          required: true,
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
      ],
    },
  ],
};

/**
 * SQLite files, through Node's built-in `node:sqlite`. Each connection reads
 * in a worker thread, opened read-only with extensions off.
 */
export function sqliteDriver(): Driver {
  return {
    id: "sqlite",
    displayName: "SQLite",
    form,
    // A file each server opens, which may be on storage they share.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: false,
      foreignKeys: true,
      // A stopped run ends at once and its thread is replaced, but SQLite
      // cannot be interrupted from outside: a step already running finishes
      // in the old thread before it exits.
      cancellation: "disconnect",
      readOnly: "connection",
      binds: true,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
      resumesListing: true,
    },
    async connect(config, context) {
      const path = requiredText(config, "path", "Enter the path of the SQLite file.");
      const size = integerSetting(config, "maxConnections", 2, {
        min: 1,
        max: 16,
        label: "Queries at once",
      });
      const missing = (context.session.functions ?? []).filter(
        (name) =>
          !Object.hasOwn(SQLITE_FUNCTIONS.scalar, name) &&
          !Object.hasOwn(SQLITE_FUNCTIONS.aggregate, name),
      );
      if (missing.length > 0) {
        throw new NoviError(
          "unsupported",
          `The SQLite driver cannot register the functions its dialect needs: ${missing.join(", ")}.`,
        );
      }
      return new SqliteConnection(path, size, context);
    },
  };
}

/** Maps what the thread reported to a `NoviError`. */
function translate(error: unknown): unknown {
  if (error instanceof NoviError) return error;
  if (error instanceof WorkerStopped) {
    return new NoviError(
      "query-cancelled",
      "The query stopped because its data source was closed.",
    );
  }
  if (error instanceof SqliteFailure) {
    // https://www.sqlite.org/rescode.html, primary codes.
    switch ((error.errcode ?? 0) & 0xff) {
      case 8:
        return notReadOnly();
      case 5:
      case 6:
        return unavailable(
          "The SQLite file is locked by a program that is writing to it. Try again in a moment.",
        );
      case 11:
        return unavailable(
          "The SQLite file is damaged. Check the file, or restore it from a backup.",
        );
      case 26:
        return unavailable("The file is not a SQLite database. Check the path.");
      case 14:
        return unavailable(
          "Novi could not open the SQLite file. Check the path and the file's permissions.",
        );
      default:
        return queryFailed(error.message, { code: error.errcode ?? undefined });
    }
  }
  return queryFailed(error instanceof Error ? error.message : String(error));
}

/**
 * Parameters as SQLite binds them: booleans as 1 and 0, and whole numbers
 * (`kinds[i]` of `integer`) as BigInts, which SQLite holds as integers; a
 * JavaScript number is bound as a double, and arithmetic with a double
 * leaves whole numbers.
 */
export function bindable(
  params: readonly SqlParam[],
  kinds: readonly unknown[] = [],
): (string | number | bigint | null)[] {
  return params.map((param, index) => {
    if (typeof param === "boolean") return param ? 1 : 0;
    if (kinds[index] === "integer" && typeof param === "number" && Number.isSafeInteger(param)) {
      return BigInt(param);
    }
    return param;
  });
}

class SqliteConnection implements Connection {
  readonly #pool: ResourcePool<SqliteWorker>;
  readonly #context: ConnectContext;

  constructor(path: string, size: number, context: ConnectContext) {
    this.#context = context;
    this.#pool = new ResourcePool(size, {
      usable: (worker) => !worker.stopped,
      destroy: (worker) => worker.stop(),
      stop: (worker) => worker.stop(),
      create: async () => {
        // Checked again for every thread, so a file moved outside the allowed
        // folders, or swapped for a link, is caught.
        const real = await context.resolveFile(path);
        const worker = new SqliteWorker();
        try {
          const opened = await worker.request({
            type: "open",
            path: real,
            busyTimeoutMs: BUSY_TIMEOUT_MS,
            functions: context.session.functions ?? [],
          });
          if (opened.type === "opened") worker.version = opened.version;
          return worker;
        } catch (error) {
          void worker.stop();
          const translated = translate(error);
          if (translated instanceof NoviError && translated.code === "query-failed") {
            throw unavailable(
              "Novi could not open the SQLite file. Check that it is a SQLite database.",
            );
          }
          throw translated;
        }
      },
    });
  }

  async test(): Promise<{ version: string }> {
    const worker = await this.#pool.acquire();
    this.#pool.release(worker, true);
    return { version: `SQLite ${worker.version}` };
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const worker = await this.#pool.acquire();
    let healthy = true;
    const onAbort = () => {
      healthy = false;
      void worker.stop();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // Names in SQLite's own order (bytes), so a listing goes on after `after`.
      const listed = await worker.request({
        type: "tables",
        ...(options.after ? { after: options.after.name } : {}),
      });
      const names = listed.type === "tables" ? listed.tables : [];
      for (let start = 0; start < names.length; start += PAGE_SIZE) {
        if (options.signal?.aborted)
          throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
        const reply = await worker.request({
          type: "describe",
          tables: names.slice(start, start + PAGE_SIZE),
        });
        if (reply.type === "described") yield reply.tables.map(introspected);
      }
    } catch (error) {
      if (options.signal?.aborted)
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      healthy = false;
      throw translate(error);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.#pool.release(worker, healthy);
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "SQLite runs SQL statements only.");
    }
    const text = request.text;
    const params = bindable(
      request.params as SqlParam[],
      Array.isArray(request.kinds) ? request.kinds : [],
    );
    checkSqliteStatement(text, this.#context.syntax(SQL_LANGUAGE));
    const control = new RunControl(options);
    let worker: SqliteWorker;
    try {
      // A thread with the run's first room, or neither.
      worker = await control.leased(
        () => this.#pool.acquire(control),
        (unused) => this.#pool.release(unused, true),
      );
    } catch (error) {
      control.dispose();
      throw control.settle(error);
    }
    // The caller is answered at once; the thread finishes the step it is in
    // and still counts, in the pool and for the caller, until it exits. The
    // thread is stopped whether or not the caller asked to be told.
    control.onStop(() => {
      const exited = worker.stop();
      // The thread's exit is the end of its work.
      options.lingering?.(exited.then(() => CONFIRMED));
    });
    const { room } = control;
    /** What the next batch may take: the room left, the thread's batch ending past it. */
    const left = () => Math.max(0, room.held - room.taken);
    /**
     * Counts a batch's rows in the room as they arrive, in hand, by the
     * sizes the thread measured them at: the thread ends a batch at the room
     * it was given, past it by one row at most. A row the room cannot take
     * at once is dropped, and the rows end there.
     */
    const counted = (rows: DriverValue[][], sizes: readonly number[]): DriverValue[][] => {
      let taken = 0;
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r] as DriverValue[];
        const bytes = sizes[r] ?? rowBytes(row);
        if (!room.take(bytes)) {
          droppedRow(row, bytes);
          return control.counted(rows.slice(0, r + 1), taken);
        }
        taken += bytes;
      }
      return control.counted(rows, taken);
    };
    let reply: Awaited<ReturnType<SqliteWorker["request"]>>;
    try {
      reply = await worker.request({
        type: "run",
        sql: text,
        params,
        batchSize: BATCH_SIZE,
        maxBytes: options.maxBytes ?? Number.POSITIVE_INFINITY,
        room: left(),
        maxRowBytes: options.maxRowBytes ?? Number.POSITIVE_INFINITY,
      });
    } catch (error) {
      control.dispose();
      this.#pool.release(worker, !worker.stopped);
      throw control.settle(translate(error));
    }
    if (reply.type !== "rows") {
      control.dispose();
      this.#pool.release(worker, false);
      throw new NoviError("internal", "The SQLite worker answered out of turn.");
    }
    const first = counted(reply.rows as DriverValue[][], reply.sizes);
    const columns: RunColumn[] = reply.columns.map((column, index) => {
      if (column.declaredType === null) {
        const baseType = inferredType(first.map((row) => row[index] ?? null));
        return { name: column.name, databaseType: "", baseType };
      }
      return {
        name: column.name,
        databaseType: column.declaredType,
        baseType: sqliteColumnType(column.declaredType).baseType,
      };
    });
    let done = reply.done;
    const pool = this.#pool;
    const source: BatchSource = {
      async read() {
        // The worker says `done` once its statement has no more rows.
        if (done) return COMPLETE;
        const next = await worker.request({ type: "next", batchSize: BATCH_SIZE, room: left() });
        if (next.type !== "rows")
          throw new NoviError("internal", "The SQLite worker answered out of turn.");
        done = next.done;
        return next.rows.length === 0 && done
          ? COMPLETE
          : counted(next.rows as DriverValue[][], next.sizes);
      },
      async release(complete) {
        if (worker.stopped) {
          pool.release(worker, false);
          return;
        }
        if (complete || done) {
          pool.release(worker, true);
          return;
        }
        try {
          await worker.request({ type: "close" });
          pool.release(worker, true);
        } catch {
          pool.release(worker, false);
        }
      },
      translate,
    };
    return {
      columns,
      batches: new BatchStream(source, control, first),
      engineId: null,
      // The thread keeps nothing between batches; a batch is counted as it arrives.
      readAhead: () => ({ rows: 0, bytes: 0 }),
    };
  }

  async close(): Promise<void> {
    this.#pool.close();
  }
}

function introspected(table: WorkerTable): IntrospectedTable {
  // SQLite lets a table's primary key hold missing values, several of them, unless each of
  // its columns is declared NOT NULL (as a table without row ids has them); one column
  // declared INTEGER is the row's id itself, which is never missing.
  const key = table.columns.filter((column) => column.primaryKey > 0);
  const rowId = key.length === 1 && /^integer$/i.test(key[0]?.declaredType.trim() ?? "");
  const enforced = key.length > 0 && (rowId || key.every((column) => column.notNull));
  return {
    schema: null,
    name: table.name,
    kind: table.kind === "view" ? "view" : table.kind === "virtual" ? "external" : "table",
    description: null,
    rowEstimate: table.rowEstimate,
    columns: table.columns.map((column, position) => {
      const type = sqliteColumnType(column.declaredType);
      return {
        name: column.name,
        databaseType: column.declaredType,
        baseType: type.baseType,
        temporalStorage: type.temporalStorage,
        nullable: !column.notNull && !(rowId && column.primaryKey > 0),
        primaryKey: column.primaryKey > 0 && enforced,
        declaredPrimaryKey: column.primaryKey > 0 && !enforced,
        position,
        description: null,
      };
    }),
    foreignKeys: table.foreignKeys.flatMap((key) =>
      key.references === null
        ? []
        : [
            {
              column: key.column,
              references: { schema: null, table: key.table, column: key.references },
              // SQLite checks keys only on connections that turn the check on.
              enforced: false,
            },
          ],
    ),
    partitionKey: [],
    sortKey: [],
  };
}
