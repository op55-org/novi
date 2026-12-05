import type { Readable } from "node:stream";
import { NoviError } from "@novi/core";
import mysql from "mysql2";
import { ByteMeter } from "../../batch-bytes.ts";
import {
  errorField,
  messageOf,
  multipleStatements,
  networkMessage,
  notReadOnly,
  queryFailed,
  redact,
  tlsMessage,
  unavailable,
} from "../../errors.ts";
import { connectChecked } from "../../net.ts";
import { type BatchSource, BatchStream, RunControl, untilStopped } from "../../run-control.ts";
import { MYSQL_LEXER } from "../../sql-lexer.ts";
import { checkStatement } from "../../statement-gate.ts";
import type {
  ConnectContext,
  Connection,
  Driver,
  DriverValue,
  IntrospectedTable,
  IntrospectOptions,
  RunColumn,
  RunHandle,
  RunOptions,
  RunRequest,
  SqlParam,
} from "../../types.ts";
import { readServerSettings, type ServerSettings, serverForm } from "../postgres/driver.ts";
import { type MysqlField, mysqlColumnType, mysqlFieldType, mysqlValue } from "./types.ts";

const BATCH_SIZE = 2000;
/** Rows the result stream reads ahead of the batch being made. */
const READ_AHEAD = 64;
const PAGE_SIZE = 100;
const SYSTEM_SCHEMAS = ["mysql", "information_schema", "performance_schema", "sys"];

const READS = new Set(["SELECT", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"]);
const REFUSED_WORDS = new Map([
  [
    "INTO",
    "Novi does not run SELECT ... INTO: it writes to files or variables. Remove the INTO clause.",
  ],
]);

/**
 * MySQL and MariaDB, through `mysql2`. Experimental: it is written against
 * the library's documented API and has not yet run against a server.
 */
export function mysqlDriver(): Driver {
  return {
    id: "mysql",
    displayName: "MySQL / MariaDB",
    dialect: "mysql",
    form: serverForm(
      3306,
      "Experimental: this connection has not yet been tested against a MySQL or MariaDB server. It needs MySQL 5.7.8 or MariaDB 10.2.4, or later.",
    ),
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      cancellation: true,
      readOnly: "transaction",
    },
    async connect(config, context) {
      return new MysqlConnection(readServerSettings(config, 3306), context);
    },
  };
}

type PoolConnection = mysql.PoolConnection;

const ignore = () => undefined;

class MysqlConnection implements Connection {
  readonly #settings: ServerSettings;
  readonly #context: ConnectContext;
  readonly #pool: mysql.Pool;
  readonly #where: string;
  #mariadb: boolean | null = null;

  constructor(settings: ServerSettings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
    this.#where = `${settings.host}:${settings.port}`;
    this.#pool = mysql.createPool({
      ...this.#options(),
      connectionLimit: settings.size,
      maxIdle: settings.size,
      idleTimeout: 30_000,
      waitForConnections: true,
      // COM_RESET_CONNECTION on release: user variables, temporary tables,
      // named locks, and session settings do not outlive a run.
      resetOnRelease: true,
    });
  }

  /** The options of one connection: the pool's, and the one-off connection that sends `KILL QUERY`. */
  #options(): mysql.ConnectionOptions {
    const settings = this.#settings;
    const ssl: mysql.SslOptions | undefined =
      settings.tls === "disable"
        ? undefined
        : settings.tls === "require"
          ? { rejectUnauthorized: false }
          : {
              rejectUnauthorized: true,
              verifyIdentity: true,
              ...(settings.ca === undefined ? {} : { ca: settings.ca }),
            };
    return {
      host: settings.host,
      port: settings.port,
      user: settings.user,
      ...(settings.password === undefined ? {} : { password: settings.password }),
      database: settings.database,
      ...(ssl === undefined ? {} : { ssl }),
      connectTimeout: 15_000,
      // One statement per run, values never interpolated client-side.
      multipleStatements: false,
      // The server may ask the client for a local file at any time; never.
      flags: ["-LOCAL_FILES", "-MULTI_STATEMENTS"],
      infileStreamFactory: () => {
        throw new NoviError("invalid-query", "Novi does not send files to the database.");
      },
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      jsonStrings: true,
      timezone: "Z",
      rowsAsArray: true,
      // Few cached statements per connection: native queries vary, and the
      // server's limit on prepared statements is shared with other programs.
      maxPreparedStatements: 16,
      enableKeepAlive: true,
      trace: false,
      // Every new connection resolves and checks the host again.
      stream: () => connectChecked(this.#context, settings.host, settings.port),
    };
  }

  #translate = (error: unknown): unknown => {
    if (error instanceof NoviError) return error;
    const secrets = [this.#settings.password];
    const network = networkMessage(error, this.#where);
    if (network !== undefined) return unavailable(network);
    const tls = tlsMessage(error);
    if (tls !== undefined) return unavailable(tls);
    const code = errorField(error, "code");
    const message = String(errorField(error, "sqlMessage") ?? messageOf(error));
    switch (code) {
      case "ER_ACCESS_DENIED_ERROR":
      case "ER_NOT_SUPPORTED_AUTH_MODE":
        return unavailable(
          "The database refused the user name or password. Check them, and that this user may connect from Novi's server.",
        );
      case "ER_BAD_DB_ERROR":
        return unavailable(
          `There is no database named "${this.#settings.database}" on the server. Check the database name.`,
        );
      case "ER_DBACCESS_DENIED_ERROR":
        return unavailable(
          `The user may not use the database "${this.#settings.database}". Grant it access, or check the database name.`,
        );
      case "ER_CON_COUNT_ERROR":
        return unavailable(
          "The database server has too many connections open. Try again later, or lower the connections other programs use.",
        );
      case "HANDSHAKE_NO_SSL_SUPPORT":
        return unavailable(
          "The server does not accept encrypted connections. Turn encryption off for this data source, or enable TLS on the server.",
        );
      case "PROTOCOL_CONNECTION_LOST":
      case "PROTOCOL_SEQUENCE_TIMEOUT":
        return unavailable(
          "The connection to the database closed unexpectedly. Try again; if it keeps happening, check the server's logs.",
        );
      case "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION":
        return notReadOnly();
      case "ER_QUERY_INTERRUPTED":
        return new NoviError("query-cancelled", "The query was cancelled.");
      case "ER_QUERY_TIMEOUT":
      case "ER_STATEMENT_TIMEOUT":
        return new NoviError(
          "query-timeout",
          "The query took longer than allowed and was stopped. Narrow it with filters, or ask an administrator to raise the time limit.",
        );
      case "ER_PARSE_ERROR":
        if (/multi/i.test(message)) return multipleStatements();
        break;
    }
    if (errorField(error, "sqlState") !== undefined || typeof code === "string") {
      return queryFailed(redact(message, secrets), { code });
    }
    return unavailable(redact(`Novi could not use the database: ${message}`, secrets));
  };

  async #acquire(control?: RunControl): Promise<PoolConnection> {
    const connecting = new Promise<PoolConnection>((resolve, reject) => {
      this.#pool.getConnection((error, connection) =>
        error ? reject(error) : resolve(connection),
      );
    });
    try {
      return control === undefined ? await connecting : await untilStopped(connecting, control);
    } catch (error) {
      connecting.then((late) => late.release(), ignore);
      throw this.#translate(error);
    }
  }

  /** Whether the server is MariaDB, which names the statement time limit differently. */
  async #isMariadb(connection: PoolConnection): Promise<boolean> {
    if (this.#mariadb === null) {
      const rows = await query(connection, "SELECT VERSION()");
      this.#mariadb = /mariadb/i.test(String(rows[0]?.[0] ?? ""));
    }
    return this.#mariadb;
  }

  /**
   * Stops the statement on `connection` with `KILL QUERY` from a connection of
   * its own, then destroys `connection`: its result is cut off midway, so it
   * cannot be reused.
   */
  #kill(connection: PoolConnection): void {
    const threadId = connection.threadId;
    const killer = mysql.createConnection(this.#options());
    killer.on("error", ignore);
    if (Number.isInteger(threadId)) {
      killer.query(`KILL QUERY ${Number(threadId)}`, () => killer.destroy());
    } else {
      killer.destroy();
    }
    connection.destroy();
  }

  async test(): Promise<{ version: string }> {
    const connection = await this.#acquire();
    try {
      const rows = await query(connection, "SELECT VERSION()");
      const version = String(rows[0]?.[0] ?? "");
      return { version: /mariadb/i.test(version) ? `MariaDB ${version}` : `MySQL ${version}` };
    } catch (error) {
      throw this.#translate(error);
    } finally {
      connection.release();
    }
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const connection = await this.#acquire();
    let tables: IntrospectedTable[];
    try {
      tables = await readCatalog(connection, options.schemas);
    } catch (error) {
      throw this.#translate(error);
    } finally {
      connection.release();
    }
    for (let start = 0; start < tables.length; start += PAGE_SIZE) {
      if (options.signal?.aborted)
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      yield tables.slice(start, start + PAGE_SIZE);
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "MySQL runs SQL statements only.");
    }
    const text = request.text;
    const params = request.params as SqlParam[];
    checkStatement(text, { lexer: MYSQL_LEXER, reads: READS, refusedWords: REFUSED_WORDS });
    const startedAt = Date.now();
    const control = new RunControl(options);
    let connection: PoolConnection;
    try {
      connection = await this.#acquire(control);
    } catch (error) {
      control.dispose();
      throw control.settle(error);
    }
    let destroyed = false;
    control.onStop(() => {
      destroyed = true;
      this.#kill(connection);
    });
    let rows: AsyncIterator<unknown>;
    let fields: MysqlField[];
    let first: DriverValue[][];
    let done: boolean;
    let instants: boolean[] = [];
    const meter = new ByteMeter(options.maxBytes);
    try {
      const limit = RunControl.engineLimit(options, startedAt);
      const mariadb = await untilStopped(this.#isMariadb(connection), control);
      await untilStopped(query(connection, sessionSettings(limit, mariadb)), control);
      await untilStopped(query(connection, "START TRANSACTION READ ONLY"), control);
      const command = connection.execute({ sql: text, values: [...params], rowsAsArray: true });
      const fieldsReady = new Promise<MysqlField[]>((resolve, reject) => {
        command.on("fields", (received: MysqlField[]) => resolve(received ?? []));
        command.on("end", () => resolve([]));
        command.on("error", reject);
      });
      const stream: Readable = command.stream({ highWaterMark: READ_AHEAD });
      rows = stream[Symbol.asyncIterator]();
      // Fields arrive before the first row (or the statement's error), so
      // rows are converted, and measured, as they are read.
      fields = await untilStopped(fieldsReady, control);
      instants = fields.map((field) => mysqlFieldType(field).instant);
      const batch = await untilStopped(
        readRows(rows, BATCH_SIZE, meter, (row) => convert(row, instants)),
        control,
      );
      first = batch.rows;
      done = batch.done;
    } catch (error) {
      control.dispose();
      if (!destroyed) {
        if (control.reason === null) await finish(connection);
        else this.#kill(connection);
      }
      throw control.settle(this.#translate(error));
    }
    const columns: RunColumn[] = fields.map((field, index) => {
      const type = mysqlFieldType(field);
      const name = (field as { name?: unknown }).name;
      return {
        name: typeof name === "string" ? name : `column ${index + 1}`,
        databaseType: type.name,
        baseType: type.baseType,
      };
    });
    const kill = (target: PoolConnection) => this.#kill(target);
    const source: BatchSource = {
      read: async () => {
        if (done) return null;
        const batch = await untilStopped(
          readRows(rows, BATCH_SIZE, meter, (row) => convert(row, instants)),
          control,
        );
        done = batch.done;
        if (batch.rows.length === 0) return null;
        return batch.rows;
      },
      release: async (complete) => {
        if (destroyed) return;
        if (complete || done) {
          await finish(connection);
        } else {
          // A result read only partly cannot be left on the connection.
          destroyed = true;
          kill(connection);
        }
      },
      translate: this.#translate,
    };
    return { columns, batches: new BatchStream(source, control, first) };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.#pool.end(() => resolve()));
  }
}

/**
 * What a run sets on its session before its statement (the reset on release
 * undoes it): UTC, and the engine's own time limit for the statement in
 * milliseconds (MariaDB takes seconds).
 */
export function sessionSettings(limitMs: number, mariadb: boolean): string {
  const limit = Math.max(1, Math.floor(limitMs));
  return mariadb
    ? `SET time_zone = '+00:00', max_statement_time = ${(limit / 1000).toFixed(3)}`
    : `SET time_zone = '+00:00', max_execution_time = ${limit}`;
}

function convert(row: unknown, instants: readonly boolean[]): DriverValue[] {
  const values = Array.isArray(row) ? row : [];
  return values.map((value, index) => mysqlValue(value, instants[index] === true));
}

/**
 * Up to `size` rows from the stream, converted, and whether it ended. The
 * batch also ends at about `BATCH_BYTES`, or after a value too large for
 * what the run may still read (`ByteMeter`).
 */
export async function readRows(
  rows: AsyncIterator<unknown>,
  size: number,
  meter: ByteMeter,
  convertRow: (row: unknown) => DriverValue[],
): Promise<{ rows: DriverValue[][]; done: boolean }> {
  const batch: DriverValue[][] = [];
  meter.begin();
  while (batch.length < size) {
    const next = await rows.next();
    if (next.done) return { rows: batch, done: true };
    const row = convertRow(next.value);
    batch.push(row);
    if (!meter.add(row)) break;
  }
  return { rows: batch, done: false };
}

/** Runs a statement of Novi's own on the text protocol and returns its rows as arrays. */
function query(
  connection: PoolConnection,
  sql: string,
  values: unknown[] = [],
): Promise<unknown[][]> {
  return new Promise((resolve, reject) => {
    connection.query({ sql, values, rowsAsArray: true }, (error, result) => {
      if (error) reject(error);
      else resolve(Array.isArray(result) ? (result as unknown[][]) : []);
    });
  });
}

/** Rolls back and gives the connection back; one that cannot roll back is destroyed. */
async function finish(connection: PoolConnection): Promise<void> {
  try {
    await query(connection, "ROLLBACK");
    connection.release();
  } catch {
    connection.destroy();
  }
}

/** Every table and view of the schemas people may read, with columns and keys. */
async function readCatalog(
  connection: PoolConnection,
  schemas: readonly string[] | undefined,
): Promise<IntrospectedTable[]> {
  let wanted: string[];
  if (schemas === undefined || schemas.length === 0) {
    // The database the source names; MySQL's schemas are its databases.
    const current = (await query(connection, "SELECT DATABASE()"))[0]?.[0];
    wanted = typeof current === "string" ? [current] : [];
  } else {
    wanted = schemas.filter((schema) => !SYSTEM_SCHEMAS.includes(schema.toLowerCase()));
  }
  if (wanted.length === 0) return [];
  const relations = await query(
    connection,
    `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_COMMENT, TABLE_ROWS
     FROM information_schema.TABLES WHERE TABLE_SCHEMA IN (?) ORDER BY TABLE_SCHEMA, TABLE_NAME`,
    [wanted],
  );
  const columns = await query(
    connection,
    `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_COMMENT
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA IN (?) ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
    [wanted],
  );
  const keys = await query(
    connection,
    `SELECT TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME,
            REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
     FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA IN (?) AND REFERENCED_TABLE_NAME IS NOT NULL`,
    [wanted],
  );
  const id = (schema: unknown, table: unknown) => `${String(schema)}\u0000${String(table)}`;
  const tables = new Map<string, IntrospectedTable>();
  for (const [schema, name, type, comment, rows] of relations) {
    const estimate = rows === null || rows === undefined ? null : Number(rows);
    tables.set(id(schema, name), {
      schema: String(schema),
      name: String(name),
      kind: String(type) === "VIEW" || String(type) === "SYSTEM VIEW" ? "view" : "table",
      description: typeof comment === "string" && comment !== "" ? comment : null,
      rowEstimate: estimate !== null && Number.isFinite(estimate) ? estimate : null,
      columns: [],
      foreignKeys: [],
    });
  }
  for (const [schema, table, name, dataType, columnType, nullable, key, comment] of columns) {
    const target = tables.get(id(schema, table));
    if (target === undefined) continue;
    const type = mysqlColumnType(String(dataType), String(columnType));
    target.columns.push({
      name: String(name),
      databaseType: String(columnType),
      baseType: type.baseType,
      temporalStorage: type.temporalStorage,
      nullable: nullable === "YES",
      primaryKey: key === "PRI",
      position: target.columns.length,
      description: typeof comment === "string" && comment !== "" ? comment : null,
    });
  }
  const perConstraint = new Map<string, unknown[][]>();
  for (const row of keys) {
    const constraint = `${id(row[0], row[1])}\u0000${String(row[2])}`;
    perConstraint.set(constraint, [...(perConstraint.get(constraint) ?? []), row]);
  }
  for (const rows of perConstraint.values()) {
    const [row] = rows;
    // A key over several columns does not fit the one-column shape; leave it out.
    if (rows.length !== 1 || row === undefined) continue;
    tables.get(id(row[0], row[1]))?.foreignKeys.push({
      column: String(row[3]),
      references: { schema: String(row[4]), table: String(row[5]), column: String(row[6]) },
    });
  }
  return [...tables.values()];
}
