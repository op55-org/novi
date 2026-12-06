import { isIP } from "node:net";
import { type Json, NoviError, type SessionNeeds } from "@novi/core";
import mysql from "mysql2";
import { ByteMeter } from "../../batch-bytes.ts";
import {
  errorField,
  invalidSetting,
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
import { readCatalog } from "./catalog.ts";
import { type Pausable, RowQueue, readRows } from "./rows.ts";
import { type Ask, stopThread } from "./stop.ts";
import { type MysqlField, mysqlFieldType, mysqlValue, type Reading } from "./types.ts";

/**
 * A driver for MySQL and for MariaDB, which speak the same protocol through
 * `mysql2`. What differs between them is a `MysqlFamilyServer`, which each
 * product's driver gives; everything else is here.
 */

const FORM_OPTIONS: ServerFormOptions = { port: 3306 };
const BATCH_SIZE = 2000;
/**
 * The connections that carry `KILL QUERY`, besides the pool's: a stop
 * never waits for a place among the statements it stops.
 */
const KILL_CONNECTIONS = 1;
/** How long a statement of the catalog's may take before the server stops it. */
const CATALOG_LIMIT_MS = 60_000;

const READS = new Set(["SELECT", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"]);
const REFUSED_WORDS = new Map([
  [
    "INTO",
    "Novi does not run SELECT ... INTO: it writes to files or variables. Remove the INTO clause.",
  ],
]);

/** What tells MySQL and MariaDB apart, for the driver of each. */
export interface MysqlFamilyServer {
  /** The driver's registry id. */
  id: string;
  /** Its name in the list of engines. */
  displayName: string;
  /** The product's name, as messages say it. */
  product: string;
  /**
   * Why a server whose `VERSION()` is this is the other product's, with
   * which engine to choose instead; null for one of this product's.
   */
  otherProduct(version: string): string | null;
  /** The oldest version the dialect's SQL runs on, and what arrived in it. */
  minimum: { version: readonly [number, number, number]; because: string };
  /** The session setting that limits a statement's time, and its value for `ms` milliseconds. */
  timeLimit(ms: number): [name: string, value: number];
  /** The error numbers of a statement its time limit stopped. */
  timeoutErrors: readonly number[];
  /** The command an administrator runs to load the named time zones. */
  loadZones: string;
}

/**
 * The SQL mode a run's session has where the dialect asks for none. The
 * statement gate's lexer reads a backslash in a string as an escape and
 * double quotes as a string, so a mode that changes either
 * (`NO_BACKSLASH_ESCAPES`, `ANSI_QUOTES`, and the modes that include it)
 * is refused: a string could end where the lexer thinks it goes on and
 * hide a second statement.
 */
export const GATE_SQL_MODE =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

/** The SQL modes a dialect may ask for: none of them changes how text is read. */
const SAFE_MODES = new Set([
  "ONLY_FULL_GROUP_BY",
  "STRICT_TRANS_TABLES",
  "STRICT_ALL_TABLES",
  "ERROR_FOR_DIVISION_BY_ZERO",
  "NO_ENGINE_SUBSTITUTION",
  "NO_ZERO_DATE",
  "NO_ZERO_IN_DATE",
]);

/** The settings a dialect may ask a session for, which the driver knows how to send. */
const SETTABLE = new Set(["time_zone", "sql_mode", "collation_connection"]);

/** A setting's value written as SQL text: plain words, numbers, and zone names only. */
const PLAIN_VALUE = /^[A-Za-z0-9_+\-:,./]*$/;

/**
 * The `SET` that starts each run's session (the reset on release undoes
 * it): the dialect's settings, the character set every value travels in,
 * and the statement's time limit where one is given. Refuses a setting or a
 * function the driver cannot apply, and an SQL mode the statement gate
 * cannot read under.
 */
export function sessionStatement(
  session: SessionNeeds,
  limit: [name: string, value: number] | null,
): string {
  const functions = session.functions ?? [];
  if (functions.length > 0) {
    throw new NoviError(
      "unsupported",
      `This engine has no functions to register for its dialect (${functions.join(", ")}).`,
    );
  }
  const settings = new Map<string, string | number>([
    // Values and results travel as UTF-8, whatever the server's defaults.
    ["character_set_client", "utf8mb4"],
    ["character_set_results", "utf8mb4"],
    ["sql_mode", GATE_SQL_MODE],
  ]);
  for (const [name, value] of Object.entries(session.settings ?? {})) {
    if (!SETTABLE.has(name)) {
      throw new NoviError(
        "unsupported",
        `The driver cannot set ${name}, which its dialect asks for.`,
      );
    }
    const written = typeof value === "boolean" ? (value ? 1 : 0) : value;
    if (typeof written === "string" && !PLAIN_VALUE.test(written)) {
      throw new NoviError(
        "unsupported",
        `The driver cannot set ${name} to the value its dialect asks for.`,
      );
    }
    if (name === "sql_mode") {
      const unsafe = String(written)
        .split(",")
        .filter((mode) => mode !== "" && !SAFE_MODES.has(mode.toUpperCase()));
      if (unsafe.length > 0) {
        throw new NoviError(
          "unsupported",
          `The driver cannot run statements in the SQL mode ${unsafe.join(", ")}: it changes how text is read.`,
        );
      }
    }
    settings.set(name, written);
  }
  if (limit !== null) settings.set(limit[0], limit[1]);
  const assignments = [...settings].map(([name, value]) =>
    typeof value === "number" ? `${name} = ${value}` : `${name} = '${value}'`,
  );
  return `SET ${assignments.join(", ")}`;
}

/** A probe of the named time zones: without them it returns missing. */
const ZONE_PROBE = "CONVERT_TZ('2026-01-01 00:00:00', 'UTC', 'America/New_York')";

/** A version's first three numbers; a MariaDB server may put `5.5.5-` before its own. */
function versionParts(version: string): number[] {
  return /^(?:5\.5\.5-)?(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number) ?? [];
}

/**
 * Refuses a server the driver's dialect cannot run on: the other product's,
 * one older than `server.minimum`, or one whose named time zones are not
 * loaded (`zoneProbe` is what `ZONE_PROBE` returned). Returns the version
 * as shown to the person.
 */
export function checkServer(
  server: MysqlFamilyServer,
  version: string,
  zoneProbe: unknown,
): string {
  const other = server.otherProduct(version);
  if (other !== null) throw new NoviError("unsupported", other);
  const parts = versionParts(version);
  const need = server.minimum.version;
  for (let index = 0; parts.length === 3 && index < 3; index++) {
    const has = parts[index] ?? 0;
    const wanted = need[index] ?? 0;
    if (has > wanted) break;
    if (has < wanted) {
      throw new NoviError(
        "unsupported",
        `This server runs ${server.product} ${version}. Novi needs ${server.product} ${need.join(".")} or later (${server.minimum.because}).`,
      );
    }
  }
  if (zoneProbe === null || zoneProbe === undefined) {
    throw new NoviError(
      "unsupported",
      `This server does not know named time zones such as America/New_York, which Novi needs to read times in a report's time zone. An administrator of the server can load them (for example: ${server.loadZones}), then restart it.`,
    );
  }
  return `${server.product} ${version}`;
}

/** The driver of one product of the family. */
export function mysqlFamilyDriver(server: MysqlFamilyServer): Driver {
  return {
    id: server.id,
    displayName: server.displayName,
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
      return new MysqlFamilyConnection(server, readServerSettings(config, FORM_OPTIONS), context);
    },
  };
}

type PoolConnection = mysql.PoolConnection;

const ignore = () => undefined;

/** The message for a number past what the server holds, as the dialect words it. */
const NUMBER_OVERFLOW =
  "A number this question computes is past the largest the database holds. Leave out the largest values, or compute with smaller ones.";

class MysqlFamilyConnection implements Connection {
  readonly #server: MysqlFamilyServer;
  readonly #settings: ServerSettings;
  readonly #context: ConnectContext;
  readonly #pool: mysql.Pool;
  readonly #where: string;
  /** The server's version as shown, once a run has checked it (`checkServer`). */
  #checked: string | null = null;
  /** The connections that stop statements (`KILL_CONNECTIONS`), opened on first use. */
  #killers: mysql.Pool | null = null;
  /** Stops still waiting for the server to say how they ended. */
  readonly #kills = new Set<Promise<StopOutcome>>();
  /** The runs in flight, which closing stops. */
  readonly #runs = new Set<RunControl>();

  constructor(server: MysqlFamilyServer, settings: ServerSettings, context: ConnectContext) {
    // `mysql2` names no server to TLS for an address, and so checks the
    // certificate against "localhost" rather than the address.
    if (settings.tls === "verify" && isIP(settings.host) !== 0) {
      throw invalidSetting(
        "To verify the server's certificate, give its host name as the certificate names it, not an IP address. Or choose encryption without checking the certificate.",
      );
    }
    this.#server = server;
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
      // named locks, prepared statements, and session settings do not
      // outlive a run.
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
      charset: "UTF8MB4_GENERAL_CI",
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
    const tls = tlsMessage(error) ?? handshakeMessage(error);
    if (tls !== undefined) return unavailable(tls);
    const code = errorField(error, "code");
    const errno = errorField(error, "errno");
    const message = String(errorField(error, "sqlMessage") ?? messageOf(error));
    if (typeof errno === "number" && this.#server.timeoutErrors.includes(errno)) {
      return new NoviError(
        "query-timeout",
        "The query took longer than allowed and was stopped. Narrow it with filters, or ask an administrator to raise the time limit.",
      );
    }
    switch (errno) {
      // ER_DATA_OUT_OF_RANGE: a whole number or a double past its range.
      case 1690: {
        const details: Record<string, Json> = {
          databaseMessage: redact(message, secrets),
          databaseCode: String(code ?? errno),
        };
        return new NoviError("query-failed", NUMBER_OVERFLOW, { details });
      }
      // ER_QUERY_INTERRUPTED: KILL QUERY.
      case 1317:
        return new NoviError("query-cancelled", "The query was cancelled.");
      // ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION.
      case 1792:
        return notReadOnly();
    }
    switch (code) {
      case "ER_ACCESS_DENIED_ERROR":
      case "ER_ACCESS_DENIED_NO_PASSWORD_ERROR":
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
      case "ER_TOO_MANY_USER_CONNECTIONS":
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
      case "ER_PARSE_ERROR":
        if (/multi/i.test(message)) return multipleStatements();
        break;
    }
    if (errorField(error, "sqlState") !== undefined || typeof code === "string") {
      return queryFailed(redact(message, secrets), { code });
    }
    return unavailable(redact(`Novi could not use the database: ${message}`, secrets));
  };

  /**
   * A connection of the pool, waited for as long as `wait` waits (a run's
   * stop or a listing's cancel ends it); one that arrives after the wait
   * ended is given back.
   */
  async #acquire(
    wait: (connecting: Promise<PoolConnection>) => Promise<PoolConnection> = (connecting) =>
      connecting,
  ): Promise<PoolConnection> {
    const connecting = new Promise<PoolConnection>((resolve, reject) => {
      this.#pool.getConnection((error, connection) =>
        error ? reject(error) : resolve(connection),
      );
    });
    try {
      return await wait(connecting);
    } catch (error) {
      connecting.then((late) => late.release(), ignore);
      throw this.#translate(error);
    }
  }

  /**
   * The server's version as shown, after `checkServer` on `connection`;
   * checked once for the pool, and again after a refusal (an administrator
   * may have loaded the time zones since).
   */
  async #check(connection: PoolConnection): Promise<string> {
    if (this.#checked !== null) return this.#checked;
    const rows = await ask(connection, `SELECT VERSION(), ${ZONE_PROBE}`);
    this.#checked = checkServer(this.#server, String(rows[0]?.[0] ?? ""), rows[0]?.[1] ?? null);
    return this.#checked;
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
    const asking: Ask = async (sql, values) => {
      held ??= new Promise((resolve, reject) =>
        killers.getConnection((error, connection) => (error ? reject(error) : resolve(connection))),
      );
      return ask(await held, sql, values);
    };
    const describe = (error: unknown) => messageOf(this.#translate(error));
    const outcome = await stopThread(asking, threadId, { describe });
    // A connection with a request still unanswered is not reused.
    void (held as Promise<PoolConnection> | null)?.then(
      (connection) => (outcome.confirmed ? connection.release() : connection.destroy()),
      ignore,
    );
    return outcome;
  }

  async test(): Promise<{ version: string }> {
    // Refused before reaching the server: what the dialect asks for that the driver cannot send.
    const session = sessionStatement(this.#context.session, null);
    const connection = await this.#acquire();
    try {
      this.#checked = null;
      const version = await this.#check(connection);
      // The account may set what the dialect needs.
      await ask(connection, session);
      return { version };
    } catch (error) {
      throw this.#translate(error);
    } finally {
      connection.release();
    }
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const signal = options.signal;
    const session = sessionStatement({}, this.#server.timeLimit(CATALOG_LIMIT_MS));
    const cancelled = () => new NoviError("query-cancelled", "Reading the tables was cancelled.");
    yield* readCatalog(
      async (sql, values) => {
        // Waiting for a place in the pool ends with the cancel too.
        const connection = await this.#acquire((connecting) =>
          untilAborted(connecting, signal, cancelled),
        );
        if (signal?.aborted) {
          connection.release();
          throw cancelled();
        }
        let stopped = false;
        let stop = ignore;
        const aborted = new Promise<never>((_, reject) => {
          stop = () => {
            stopped = true;
            this.#kill(connection, Date.now() + CATALOG_LIMIT_MS, undefined);
            reject(cancelled());
          };
        });
        aborted.catch(ignore);
        signal?.addEventListener("abort", stop, { once: true });
        try {
          await Promise.race([aborted, ask(connection, session)]);
          return await Promise.race([aborted, ask(connection, sql, values)]);
        } catch (error) {
          // A statement stopped by the cancel fails as it ends; the cancel is what happened.
          throw stopped ? cancelled() : this.#translate(error);
        } finally {
          signal?.removeEventListener("abort", stop);
          if (!stopped) connection.release();
        }
      },
      options.schemas,
      signal,
    );
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", `${this.#server.product} runs SQL statements only.`);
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
    // The server's own time limit ends the statement by this time at the latest.
    const limit = RunControl.engineLimit(options, startedAt);
    const session = sessionStatement(this.#context.session, this.#server.timeLimit(limit));
    const control = new RunControl(options);
    this.#runs.add(control);
    const ended = () => this.#runs.delete(control);
    let connection: PoolConnection;
    try {
      connection = await this.#acquire((connecting) => untilStopped(connecting, control));
    } catch (error) {
      ended();
      control.dispose();
      throw control.settle(error);
    }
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
    let readings: Reading[] = [];
    const meter = new ByteMeter(options.maxBytes);
    try {
      await untilStopped(this.#check(connection), control);
      // Set on the session (the reset on release undoes it).
      await untilStopped(ask(connection, session), control);
      await untilStopped(ask(connection, "START TRANSACTION READ ONLY"), control);
      const command = connection.execute({ sql: text, values: [...params], rowsAsArray: true });
      // Fields arrive before the first row (or the statement's error), maybe
      // in the same read, so what converting a row needs is set as they do.
      const fieldsReady = new Promise<MysqlField[]>((resolve, reject) => {
        command.on("fields", (received: MysqlField[]) => {
          readings = (received ?? []).map((field) => mysqlFieldType(field).reading);
          resolve(received ?? []);
        });
        command.on("end", () => resolve([]));
        command.on("error", reject);
      });
      rows = new RowQueue(command, connection as Pausable, (row) => convert(row, readings));
      fields = await untilStopped(fieldsReady, control);
      const batch = await untilStopped(readRows(rows, BATCH_SIZE, meter), control);
      first = batch.rows;
      done = batch.done;
    } catch (error) {
      ended();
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
        ended();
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
    // Runs in flight end at once, cancelled, and their statements are
    // stopped; the stops are answered (or time out) before their
    // connections close.
    for (const run of this.#runs) run.stop("cancelled");
    this.#runs.clear();
    await Promise.all(this.#kills);
    await new Promise<void>((resolve) => this.#pool.end(() => resolve()));
    const killers = this.#killers;
    if (killers !== null) await new Promise<void>((resolve) => killers.end(() => resolve()));
  }
}

/**
 * The message for a failed TLS handshake: `mysql2` puts its own code on
 * Node's certificate error, so Node's code is read back from its words.
 */
function handshakeMessage(error: unknown): string | undefined {
  if (errorField(error, "code") !== "HANDSHAKE_SSL_ERROR") return undefined;
  const words = messageOf(error);
  const code = /self[- ]signed|unable to (verify|get)/i.test(words)
    ? "SELF_SIGNED_CERT_IN_CHAIN"
    : /altnames|does not match/i.test(words)
      ? "ERR_TLS_CERT_ALTNAME_INVALID"
      : /expired/i.test(words)
        ? "CERT_HAS_EXPIRED"
        : "ERR_SSL_HANDSHAKE";
  return tlsMessage({ code });
}

/**
 * `work`, unless `signal` aborts first: then `error()` at once. The work
 * goes on and settles by itself; its outcome is then ignored.
 */
function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  error: () => unknown,
): Promise<T> {
  if (signal === undefined) return work;
  work.catch(ignore);
  if (signal.aborted) return Promise.reject(error());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(error());
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (failure: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(failure);
      },
    );
  });
}

function convert(row: unknown, readings: readonly Reading[]): DriverValue[] {
  const values = Array.isArray(row) ? row : [];
  return values.map((value, index) => mysqlValue(value, readings[index] ?? "as-is"));
}

/**
 * Runs a statement of Novi's own and returns its rows as arrays: with its
 * values bound by the server (a prepared statement) where it has any.
 */
function ask(
  connection: PoolConnection,
  sql: string,
  values: readonly unknown[] = [],
): Promise<unknown[][]> {
  return new Promise((resolve, reject) => {
    const done = (error: unknown, result: unknown) => {
      if (error) reject(error);
      else resolve(Array.isArray(result) ? (result as unknown[][]) : []);
    };
    if (values.length === 0) connection.query({ sql, rowsAsArray: true }, done);
    else connection.execute({ sql, values: [...values], rowsAsArray: true }, done);
  });
}

/** Rolls back and gives the connection back; one that cannot roll back is destroyed. */
async function finish(connection: PoolConnection): Promise<void> {
  try {
    await ask(connection, "ROLLBACK");
    connection.release();
  } catch {
    connection.destroy();
  }
}
