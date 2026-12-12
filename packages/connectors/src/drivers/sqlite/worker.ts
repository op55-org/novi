import { type SqliteFunctions, sqliteFunctionsSource } from "@novi/core";
import { BATCH_BYTES, valueBytes } from "../../batch-bytes.ts";

/**
 * The SQLite worker thread. `node:sqlite` is synchronous, so each connection
 * reads in a thread of its own and a long query never blocks the server.
 *
 * The thread's code is `sqliteWorkerMain`, sent as source text
 * (`sqliteWorkerSource`) so that it works the same from source, under the
 * test runner, and in the bundled server. It must therefore use nothing from
 * outside its own body except Node's built-in modules, which it loads with
 * `process.getBuiltinModule`, and what it is called with: the functions a
 * dialect may need on every connection (`SQLITE_FUNCTIONS` of `@novi/core`),
 * also sent as source text, of which it registers exactly those the open
 * request names (`ConnectContext.session.functions`); and `valueBytes`,
 * which measures what it hands over.
 *
 * The thread serves one request at a time and holds at most one open cursor.
 * Rows leave it in batches that end at a row count, at `BATCH_BYTES`, or at
 * the room the run had left when it asked (the row that passes it
 * included: SQLite hands a row over whole, so it is measured once read); a
 * binary value leaves as its length only, and a value larger than the bytes
 * the run may still read leaves as `{ oversize }`, so the server's thread
 * never holds either.
 */

/** A value as the thread hands it over: binary as its length, an oversized value as its size. */
export type WorkerValue =
  | null
  | number
  | bigint
  | string
  | { byteLength: number }
  | { oversize: number };

/** A column of a statement, as SQLite describes it. */
export interface WorkerColumn {
  name: string;
  /** The declared type of the table column it comes from; null for an expression. */
  declaredType: string | null;
}

/** What the thread describes of one table or view. */
export interface WorkerTable {
  name: string;
  kind: "table" | "view" | "virtual";
  rowEstimate: number | null;
  columns: {
    name: string;
    declaredType: string;
    notNull: boolean;
    /** Its place in the primary key from 1, or 0. */
    primaryKey: number;
  }[];
  foreignKeys: { column: string; table: string; references: string | null }[];
}

export type WorkerRequest =
  | {
      type: "open";
      path: string;
      busyTimeoutMs: number;
      /** The functions to register, by name; one the thread does not have is an error. */
      functions: readonly string[];
    }
  | {
      type: "run";
      sql: string;
      params: (string | number | bigint | null)[];
      batchSize: number;
      /** Bytes the run may read in all (`valueBytes`); Infinity for no limit. */
      maxBytes: number;
      /** Bytes the batch may take: the run's room left (`RunRoom`); Infinity for no limit. */
      room: number;
      /** Bytes one row may hold (`valueBytes`); Infinity for no limit. */
      maxRowBytes: number;
    }
  | { type: "next"; batchSize: number; room: number }
  | { type: "close" }
  /** The tables and views with their kinds, in order of name, after `after` when given. */
  | { type: "tables"; after?: string }
  | { type: "describe"; tables: { name: string; kind: string }[] };

export interface WorkerFailure {
  ok: false;
  message: string;
  /** SQLite's result code, when the error came from SQLite. */
  errcode: number | null;
}

export type WorkerReply =
  | WorkerFailure
  | { ok: true; type: "opened"; version: string }
  | {
      ok: true;
      type: "rows";
      columns: WorkerColumn[];
      rows: WorkerValue[][];
      /** Each row's bytes as `rowBytes` counts them, measured here so they are not measured again. */
      sizes: number[];
      done: boolean;
    }
  | { ok: true; type: "closed" }
  | { ok: true; type: "tables"; tables: { name: string; kind: string }[] }
  | { ok: true; type: "described"; tables: WorkerTable[] };

/** The thread's code. Self-contained: see the module comment. */
export function sqliteWorkerMain(
  functions: SqliteFunctions,
  measure: (value: WorkerValue) => number,
  batchBytes: number,
): void {
  const threads = process.getBuiltinModule("node:worker_threads");
  const sqlite = process.getBuiltinModule("node:sqlite");
  const port = threads.parentPort;
  if (port === null) return;

  type Database = InstanceType<typeof sqlite.DatabaseSync>;
  let db: Database | null = null;
  let cursor: Iterator<unknown> | null = null;
  let columns: WorkerColumn[] = [];
  /** Bytes the open cursor's run may still hand over. */
  let remaining = Number.POSITIVE_INFINITY;
  /** Bytes one row of the open cursor's run may hold. */
  let rowLimit = Number.POSITIVE_INFINITY;

  const database = (): Database => {
    if (db === null) throw new Error("The database is not open.");
    return db;
  };

  const closeCursor = (): void => {
    if (cursor !== null) {
      const open = cursor;
      cursor = null;
      open.return?.();
    }
  };

  const readBatch = (
    batchSize: number,
    room: number,
  ): { rows: WorkerValue[][]; sizes: number[]; done: boolean } => {
    const rows: WorkerValue[][] = [];
    const sizes: number[] = [];
    if (cursor === null) return { rows, sizes, done: true };
    let bytes = 0;
    const most = Math.min(batchBytes, room);
    while (rows.length < batchSize && (rows.length === 0 || bytes < most)) {
      const step = cursor.next();
      if (step.done) {
        cursor = null;
        return { rows, sizes, done: true };
      }
      const row = step.value as (WorkerValue | Uint8Array)[];
      let over = false;
      let rowBytes = 0;
      // What this row may still hold.
      let left = Math.min(remaining, rowLimit);
      for (let c = 0; c < row.length; c++) {
        const raw = row[c] ?? null;
        const value: WorkerValue = raw instanceof Uint8Array ? { byteLength: raw.byteLength } : raw;
        const size = measure(value);
        if (size > left) {
          row[c] = { oversize: size };
          over = true;
          continue;
        }
        row[c] = value;
        left -= size;
        remaining -= size;
        rowBytes += size;
      }
      bytes += rowBytes;
      rows.push(row as WorkerValue[]);
      sizes.push(rowBytes);
      // The reader stops at an oversized value: nothing after it is needed.
      if (over) return { rows, sizes, done: false };
    }
    return { rows, sizes, done: false };
  };

  const all = (sql: string, ...params: (string | number)[]): unknown[][] =>
    database()
      .prepare(sql)
      .all(...params) as unknown as unknown[][];

  /**
   * A table or view the listing gave, with its kind: looked up by name alone,
   * so describing one costs the same however many the file holds. Null when
   * it is gone since it was listed.
   */
  const describeTable = (
    name: string,
    type: string,
    estimates: Map<string, number>,
  ): WorkerTable | null => {
    if (type !== "table" && type !== "view" && type !== "virtual") return null;
    const columnsOf = all(
      'SELECT name, type, "notnull", pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid',
      name,
    );
    if (columnsOf.length === 0) return null;
    const keys = all(
      'SELECT id, seq, "table", "from", "to" FROM pragma_foreign_key_list(?) ORDER BY id, seq',
      name,
    );
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(String(key[0]), (counts.get(String(key[0])) ?? 0) + 1);
    const foreignKeys: WorkerTable["foreignKeys"] = [];
    for (const key of keys) {
      // A key over several columns does not fit the one-column shape; leave it out.
      if (counts.get(String(key[0])) !== 1) continue;
      const target = String(key[2]);
      let references = key[4] === null ? null : String(key[4]);
      if (references === null) {
        const primary = all("SELECT name FROM pragma_table_info(?) WHERE pk > 0", target);
        references = primary.length === 1 ? String(primary[0]?.[0]) : null;
      }
      foreignKeys.push({ column: String(key[3]), table: target, references });
    }
    return {
      name,
      kind: type,
      rowEstimate: estimates.get(name) ?? null,
      columns: columnsOf
        // Hidden columns of virtual tables are not part of what people read.
        .filter((column) => Number(column[4]) !== 1)
        .map((column) => ({
          name: String(column[0]),
          declaredType: String(column[1] ?? ""),
          notNull: Number(column[2]) === 1,
          primaryKey: Number(column[3]),
        })),
      foreignKeys,
    };
  };

  /** Row counts from `sqlite_stat1`, which ANALYZE writes; none without it. Never a scan. */
  const rowEstimates = (): Map<string, number> => {
    const estimates = new Map<string, number>();
    const hasStats = all("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").length > 0;
    if (!hasStats) return estimates;
    for (const [table, stat] of all("SELECT tbl, stat FROM sqlite_stat1")) {
      const count = Number.parseInt(String(stat ?? ""), 10);
      if (Number.isFinite(count)) {
        estimates.set(String(table), Math.max(count, estimates.get(String(table)) ?? 0));
      }
    }
    return estimates;
  };

  const handle = (request: WorkerRequest): WorkerReply => {
    switch (request.type) {
      case "open": {
        db = new sqlite.DatabaseSync(request.path, {
          readOnly: true,
          allowExtension: false,
          enableForeignKeyConstraints: false,
          timeout: request.busyTimeoutMs,
          readBigInts: true,
          returnArrays: true,
        });
        // Belt and braces with the read-only open: no writes even to the
        // temporary schema, and no functions with side effects from the
        // file's own views and triggers.
        db.exec("PRAGMA query_only = ON");
        db.exec("PRAGMA trusted_schema = OFF");
        // Called by statements only, never from the file's own views or
        // triggers. Integers arrive as BigInts, so none loses digits.
        const options = { deterministic: true, directOnly: true, useBigIntArguments: true };
        for (const name of request.functions) {
          const scalar = Object.hasOwn(functions.scalar, name) ? functions.scalar[name] : undefined;
          const aggregate = Object.hasOwn(functions.aggregate, name)
            ? functions.aggregate[name]
            : undefined;
          if (scalar !== undefined) db.function(name, options, scalar as never);
          else if (aggregate !== undefined) {
            db.aggregate(name, { ...options, ...aggregate } as never);
          } else throw new Error(`Novi has no SQLite function named ${name}.`);
        }
        // Reading the schema fails at once for a file that is not a database.
        all("SELECT count(*) FROM sqlite_schema");
        const version = String(all("SELECT sqlite_version()")[0]?.[0] ?? "");
        return { ok: true, type: "opened", version };
      }
      case "run": {
        closeCursor();
        const statement = database().prepare(request.sql);
        cursor = statement.iterate(...request.params) as Iterator<unknown>;
        remaining = request.maxBytes;
        rowLimit = request.maxRowBytes;
        const batch = readBatch(request.batchSize, request.room);
        // Its columns once it has stepped: a statement prepared on a schema another connection has
        // since changed (a view replaced) is prepared again at its first step, and only then names
        // and types its columns as it reads them.
        columns = statement.columns().map((column) => ({
          name: column.name,
          declaredType: column.type ?? null,
        }));
        return { ok: true, type: "rows", columns, ...batch };
      }
      case "next":
        return {
          ok: true,
          type: "rows",
          columns: [],
          ...readBatch(request.batchSize, request.room),
        };
      case "close":
        closeCursor();
        return { ok: true, type: "closed" };
      case "tables": {
        const listed =
          "SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'view', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";
        const tables = (
          request.after === undefined
            ? all(`${listed} ORDER BY name`)
            : all(`${listed} AND name > ? ORDER BY name`, request.after)
        ).map((row) => ({ name: String(row[0]), kind: String(row[1]) }));
        return { ok: true, type: "tables", tables };
      }
      case "describe": {
        const estimates = rowEstimates();
        const tables: WorkerTable[] = [];
        for (const { name, kind } of request.tables) {
          const table = describeTable(name, kind, estimates);
          if (table !== null) tables.push(table);
        }
        return { ok: true, type: "described", tables };
      }
    }
  };

  port.on("message", (request: WorkerRequest) => {
    let reply: WorkerReply;
    try {
      reply = handle(request);
    } catch (error) {
      const errcode = (error as { errcode?: unknown } | null)?.errcode;
      reply = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        errcode: typeof errcode === "number" ? errcode : null,
      };
    }
    port.postMessage(reply);
  });
}

/**
 * The thread's source. The first line stands in for a helper some compilers
 * wrap named functions in (`__name`), which would not exist in the thread.
 */
export const sqliteWorkerSource = `var __name = (target) => target;\n(${sqliteWorkerMain.toString()})(${sqliteFunctionsSource()}, ${valueBytes.toString()}, ${BATCH_BYTES});\n`;
