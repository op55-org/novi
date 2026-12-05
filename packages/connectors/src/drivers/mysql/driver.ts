import type { EventEmitter } from "node:events";
import { NoviError } from "@novi/core";
import mysql from "mysql2";
import { ByteMeter, READ_SLACK, valueBytes } from "../../batch-bytes.ts";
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
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  RunControl,
  runLabel,
  unconfirmed,
  untilStopped,
  waitedOut,
} from "../../run-control.ts";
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
  StopOutcome,
} from "../../types.ts";
import {
  readServerSettings,
  type ServerFormOptions,
  type ServerSettings,
  serverForm,
} from "../server-settings.ts";
import { type MysqlField, mysqlColumnType, mysqlFieldType, mysqlValue } from "./types.ts";

const FORM_OPTIONS: ServerFormOptions = { port: 3306 };
const BATCH_SIZE = 2000;
const PAGE_SIZE = 100;
/** How long the server has to say a statement it was asked to stop has ended. */
const KILL_GRACE_MS = 5000;
/** How often the process list is read while a stopped statement ends. */
const KILL_POLL_MS = 50;
/**
 * The connections that carry `KILL QUERY`, besides the pool's: a stop
 * never waits for a place among the statements it stops.
 */
const KILL_CONNECTIONS = 1;
const SYSTEM_SCHEMAS = ["mysql", "information_schema", "performance_schema", "sys"];

const READS = new Set(["SELECT", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"]);
const REFUSED_WORDS = new Map([
  [
    "INTO",
    "Novi does not run SELECT ... INTO: it writes to files or variables. Remove the INTO clause.",
  ],
]);

/**
 * The session's SQL mode, set before every statement. The statement gate's
 * lexer reads a backslash in a string as an escape and double quotes as a
 * string, so `NO_BACKSLASH_ESCAPES` and `ANSI_QUOTES` must be off, or a
 * string could end where the lexer thinks it goes on and hide a second
 * statement. The dialect's SQL reads `||` as "or" (`PIPES_AS_CONCAT` off).
 * The modes kept are MySQL 8.0's defaults that MariaDB also has.
 */
export const MYSQL_SQL_MODE =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

/**
 * What a run sets on its session before its statement (the reset on release
 * undoes it): UTC, the SQL mode above, and the engine's own time limit for
 * the statement, in milliseconds (MariaDB counts in seconds).
 */
export function sessionSettings(mariadb: boolean, limitMs: number): string {
  const base = `SET time_zone = '+00:00', sql_mode = '${MYSQL_SQL_MODE}'`;
  const limit = Math.max(1, Math.floor(limitMs));
  return mariadb
    ? `${base}, max_statement_time = ${(limit / 1000).toFixed(3)}`
    : `${base}, max_execution_time = ${limit}`;
}

/** The oldest MySQL the dialect's SQL runs on: `CAST(... AS DOUBLE)` arrived in 8.0.17. */
export const MYSQL_MINIMUM_VERSION = [8, 0, 17] as const;

/** A probe of the named time zone tables: without them it returns missing. */
const ZONE_PROBE = "CONVERT_TZ('2026-01-01 00:00:00', 'UTC', 'America/New_York')";

/**
 * Refuses a server the dialect cannot run on: MySQL older than
 * `MYSQL_MINIMUM_VERSION`, or any server whose named time zones are not
 * loaded (`zoneProbe` is what `ZONE_PROBE` returned). MariaDB's versions are
 * not checked. Returns the version as shown to the person.
 */
export function checkServer(version: string, zoneProbe: unknown): string {
  const mariadb = /mariadb/i.test(version);
  if (!mariadb) {
    const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number) ?? [];
    const [major = 0, minor = 0, patch = 0] = parts;
    const [needMajor, needMinor, needPatch] = MYSQL_MINIMUM_VERSION;
    const older =
      major !== needMajor
        ? major < needMajor
        : minor !== needMinor
          ? minor < needMinor
          : patch < needPatch;
    if (parts.length === 3 && older) {
      throw new NoviError(
        "unsupported",
        `This server runs MySQL ${version}. Novi needs MySQL ${MYSQL_MINIMUM_VERSION.join(".")} or later.`,
      );
    }
  }
  if (zoneProbe === null || zoneProbe === undefined) {
    throw new NoviError(
      "unsupported",
      "This server does not know named time zones such as America/New_York, which Novi needs to read times in a report's time zone. An administrator of the server can load them with mysql_tzinfo_to_sql (for example: mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql -u root -p mysql), then restart it.",
    );
  }
  return mariadb ? `MariaDB ${version}` : `MySQL ${version}`;
}

/**
 * MySQL and MariaDB, through `mysql2`. Experimental: it is written against
 * the library's documented API and has not yet run against a server.
 */
export function mysqlDriver(): Driver {
  return {
    id: "mysql",
    displayName: "MySQL / MariaDB (experimental)",
    form: serverForm(FORM_OPTIONS),
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      // `KILL QUERY` from a connection of its own; the process list then says the statement ended.
      cancellation: "confirmed",
      readOnly: "transaction",
      binds: true,
      limits: { time: true, rows: false, bytes: false, read: false },
      billsByRead: false,
    },
    async connect(config, context) {
      return new MysqlConnection(readServerSettings(config, FORM_OPTIONS), context);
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
  /** The connections that stop statements (`KILL_CONNECTIONS`), opened on first use. */
  #killers: mysql.Pool | null = null;
  /** Stops still waiting for the server to say how they ended. */
  readonly #kills = new Set<Promise<StopOutcome>>();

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

  /** The options of one connection: the pool's, and those that send `KILL QUERY`. */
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
   * Stops the statement on `connection`, which the server ends by `deadline`
   * (epoch milliseconds) at the latest. The connection is destroyed at once:
   * its result is cut off midway, so it cannot be reused. The server is
   * asked to stop the statement from a connection of the driver's own
   * (`stopThread`), and how that ended goes to `lingering`; a stop the
   * server did not confirm counts until `deadline`.
   */
  #kill(connection: PoolConnection, deadline: number, lingering: RunOptions["lingering"]): void {
    const threadId = connection.threadId;
    connection.destroy();
    const attempt = this.#stopThread(threadId);
    this.#kills.add(attempt);
    void attempt.then(() => this.#kills.delete(attempt));
    lingering?.(
      attempt.then((outcome) => (outcome.confirmed ? outcome : waitedOut(deadline, outcome))),
    );
  }

  /** `stopThread` on one of the connections that stop statements; never rejects. */
  async #stopThread(threadId: unknown): Promise<StopOutcome> {
    if (typeof threadId !== "number" || !Number.isInteger(threadId)) {
      return unconfirmed(
        "Novi did not know which connection ran the statement, so it could not ask the database to stop it. Novi waited out the statement's own time limit.",
      );
    }
    this.#killers ??= mysql.createPool({
      ...this.#options(),
      connectionLimit: KILL_CONNECTIONS,
      maxIdle: KILL_CONNECTIONS,
      idleTimeout: 30_000,
      waitForConnections: true,
    });
    const killers = this.#killers;
    let held: Promise<PoolConnection> | null = null;
    const ask: Ask = async (sql, values) => {
      held ??= new Promise((resolve, reject) =>
        killers.getConnection((error, connection) => (error ? reject(error) : resolve(connection))),
      );
      return query(await held, sql, values);
    };
    const describe = (error: unknown) => messageOf(this.#translate(error));
    const outcome = await stopThread(ask, threadId, { describe });
    // A connection with a request still unanswered is not reused.
    void (held as Promise<PoolConnection> | null)?.then(
      (connection) => (outcome.confirmed ? connection.release() : connection.destroy()),
      ignore,
    );
    return outcome;
  }

  async test(): Promise<{ version: string }> {
    const connection = await this.#acquire();
    try {
      const rows = await query(connection, `SELECT VERSION(), ${ZONE_PROBE}`);
      return { version: checkServer(String(rows[0]?.[0] ?? ""), rows[0]?.[1] ?? null) };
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
    checkStatement(request.text, {
      lexer: MYSQL_LEXER,
      reads: READS,
      refusedWords: REFUSED_WORDS,
    });
    // The run's id as a comment, which the server's process list and logs show.
    const label = runLabel(options.runId);
    const text = `/* ${label} */ ${request.text}`;
    const params = request.params as SqlParam[];
    const startedAt = Date.now();
    const control = new RunControl(options);
    let connection: PoolConnection;
    try {
      connection = await this.#acquire(control);
    } catch (error) {
      control.dispose();
      throw control.settle(error);
    }
    // The server's own time limit ends the statement by this time at the latest.
    const limit = RunControl.engineLimit(options, startedAt);
    const deadline = startedAt + limit;
    let destroyed = false;
    control.onStop(() => {
      destroyed = true;
      this.#kill(connection, deadline, options.lingering);
    });
    let rows: RowQueue;
    let fields: MysqlField[];
    let first: DriverValue[][];
    let done: boolean;
    let instants: boolean[] = [];
    const meter = new ByteMeter(options.maxBytes);
    try {
      const mariadb = await untilStopped(this.#isMariadb(connection), control);
      // Set on the session (the reset on release undoes it).
      await untilStopped(query(connection, sessionSettings(mariadb, limit)), control);
      await untilStopped(query(connection, "START TRANSACTION READ ONLY"), control);
      const command = connection.execute({ sql: text, values: [...params], rowsAsArray: true });
      // Fields arrive before the first row (or the statement's error), maybe
      // in the same read, so what converting a row needs is set as they do.
      const fieldsReady = new Promise<MysqlField[]>((resolve, reject) => {
        command.on("fields", (received: MysqlField[]) => {
          instants = (received ?? []).map((field) => mysqlFieldType(field).instant);
          resolve(received ?? []);
        });
        command.on("end", () => resolve([]));
        command.on("error", reject);
      });
      rows = new RowQueue(command, connection, (row) => convert(row, instants));
      fields = await untilStopped(fieldsReady, control);
      const batch = await untilStopped(readRows(rows, BATCH_SIZE, meter), control);
      first = batch.rows;
      done = batch.done;
    } catch (error) {
      control.dispose();
      if (!destroyed) {
        if (control.reason === null) await finish(connection);
        else this.#kill(connection, deadline, options.lingering);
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
    const kill = (target: PoolConnection) => this.#kill(target, deadline, options.lingering);
    const source: BatchSource = {
      read: async () => {
        // The result's stream ends at the server's end-of-rows packet.
        if (done) return COMPLETE;
        const batch = await untilStopped(readRows(rows, BATCH_SIZE, meter), control);
        done = batch.done;
        if (batch.rows.length === 0) return COMPLETE;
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
    return { columns, batches: new BatchStream(source, control, first), engineId: label };
  }

  async close(): Promise<void> {
    // Stops on their way are answered (or time out) before their connections close.
    await Promise.all(this.#kills);
    await new Promise<void>((resolve) => this.#pool.end(() => resolve()));
    const killers = this.#killers;
    if (killers !== null) await new Promise<void>((resolve) => killers.end(() => resolve()));
  }
}

/** Runs a statement of Novi's own on the connection that stops statements, and returns its rows. */
export type Ask = (sql: string, values: unknown[]) => Promise<unknown[][]>;

const TIMED_OUT = Symbol("timed out");

/** `work`, or `TIMED_OUT` once `until` (epoch milliseconds) has passed. */
function within<T>(work: Promise<T>, until: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, until - Date.now()));
    timer.unref();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Stops the statement on the server thread `threadId` and says how that
 * ended. `KILL QUERY` sets the thread's kill flag and is answered at once;
 * the statement fails at its next check of the flag, so the process list
 * is read until the thread is idle or gone. A thread the server does not
 * know has ended. A request that fails or goes unanswered, or a statement
 * still running after `graceMs`, is not confirmed; `describe` words a
 * failure for an administrator.
 */
export async function stopThread(
  ask: Ask,
  threadId: number,
  options: { graceMs?: number; pollMs?: number; describe?: (error: unknown) => string } = {},
): Promise<StopOutcome> {
  const graceMs = options.graceMs ?? KILL_GRACE_MS;
  const pollMs = options.pollMs ?? KILL_POLL_MS;
  const describe = (error: unknown) =>
    (options.describe ?? messageOf)(error).replace(/[.\s]*$/, ".");
  const until = Date.now() + graceMs;
  const waited = "Novi waited out the statement's own time limit.";
  const late = unconfirmed(
    `The database did not say the statement stopped within ${graceMs / 1000} seconds. ${waited}`,
  );
  try {
    // The id is the driver's own integer, which `KILL` takes only as a literal.
    if ((await within(ask(`KILL QUERY ${threadId}`, []), until)) === TIMED_OUT) return late;
  } catch (error) {
    if (errorField(error, "code") === "ER_NO_SUCH_THREAD") return CONFIRMED;
    return unconfirmed(
      `The database refused the request to stop the statement: ${describe(error)} ${waited}`,
    );
  }
  for (;;) {
    let rows: unknown[][] | typeof TIMED_OUT;
    try {
      rows = await within(
        ask("SELECT COMMAND FROM information_schema.PROCESSLIST WHERE ID = ?", [threadId]),
        until,
      );
    } catch (error) {
      return unconfirmed(
        `Novi could not read whether the statement stopped: ${describe(error)} ${waited}`,
      );
    }
    if (rows === TIMED_OUT) return late;
    // Gone, or idle: the statement has ended.
    if (rows.length === 0 || rows[0]?.[0] === "Sleep") return CONFIRMED;
    if (Date.now() + pollMs > until) return late;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

function convert(row: unknown, instants: readonly boolean[]): DriverValue[] {
  const values = Array.isArray(row) ? row : [];
  return values.map((value, index) => mysqlValue(value, instants[index] === true));
}

/** What `RowQueue` pauses and resumes: the connection a statement's rows arrive on. */
export interface Pausable {
  pause(): void;
  resume(): void;
}

/**
 * A statement's rows as they arrive, converted and measured (`valueBytes`),
 * read ahead of the driver by at most `READ_SLACK` bytes: past that the
 * connection is paused until the driver takes rows. `mysql2` reads a whole
 * protocol packet before it decodes a row, so one row (up to the server's
 * `max_allowed_packet`) is held before the driver can measure it; the
 * driver holds no more than that, the read-ahead, and the batch it builds.
 */
export class RowQueue {
  readonly #rows: { row: DriverValue[]; bytes: number }[] = [];
  #bytes = 0;
  #ended = false;
  #error: unknown = null;
  #wake: (() => void) | null = null;
  readonly #connection: Pausable;
  #paused = false;

  constructor(
    command: EventEmitter,
    connection: Pausable,
    convert: (row: unknown) => DriverValue[],
  ) {
    this.#connection = connection;
    command.on("result", (raw: unknown) => {
      const row = convert(raw);
      let bytes = 0;
      for (const value of row) bytes += valueBytes(value);
      this.#rows.push({ row, bytes });
      this.#bytes += bytes;
      if (this.#bytes > READ_SLACK && !this.#paused) {
        this.#paused = true;
        connection.pause();
      }
      this.#notify();
    });
    command.on("end", () => {
      this.#ended = true;
      this.#notify();
    });
    command.on("error", (error: unknown) => {
      this.#error = error;
      this.#notify();
    });
  }

  /** The next row; null once the statement's rows have ended. */
  async next(): Promise<DriverValue[] | null> {
    for (;;) {
      const first = this.#rows.shift();
      if (first !== undefined) {
        this.#bytes -= first.bytes;
        if (this.#paused && this.#bytes <= READ_SLACK) {
          this.#paused = false;
          this.#connection.resume();
        }
        return first.row;
      }
      if (this.#error !== null) throw this.#error;
      if (this.#ended) return null;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }

  /** Bytes of rows read ahead and not yet taken. */
  get bytes(): number {
    return this.#bytes;
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }
}

/**
 * Up to `size` rows from the queue, and whether they ended. The batch also
 * ends at about `BATCH_BYTES`, or after a value too large for what the run
 * may still read (`ByteMeter`).
 */
export async function readRows(
  rows: RowQueue,
  size: number,
  meter: ByteMeter,
): Promise<{ rows: DriverValue[][]; done: boolean }> {
  const batch: DriverValue[][] = [];
  meter.begin();
  while (batch.length < size) {
    const row = await rows.next();
    if (row === null) return { rows: batch, done: true };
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
      partitionKey: [],
      sortKey: [],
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
      declaredPrimaryKey: false,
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
      // InnoDB checks the keys it lists; engines that ignore keys list none.
      enforced: true,
    });
  }
  return [...tables.values()];
}
