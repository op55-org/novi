import { isIP } from "node:net";
import { NoviError, type SessionNeeds, SQL_LANGUAGE } from "@novi/core";
import type mysql from "mysql2";
import { ByteMeter } from "../../batch-bytes.ts";
import {
  errorField,
  invalidSetting,
  listingCancelled,
  messageOf,
  multipleStatements,
  networkMessage,
  notReadOnly,
  numberOverflow,
  queryFailed,
  resourcesExhausted,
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
  stoppedError,
  unconfirmed,
  untilStopped,
  waitedOut,
} from "../../run-control.ts";
import { checkStatement, sqlRequest } from "../../statement-gate.ts";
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
  type StopOutcome,
} from "../../types.ts";
import {
  readServerSettings,
  type ServerFormOptions,
  type ServerSettings,
  serverForm,
} from "../server-settings.ts";
import { readCatalog } from "./catalog.ts";
import { packetGate } from "./packet-gate.ts";
import { RowQueue, readRows } from "./rows.ts";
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
  /** Whether it has never run against a server of the product (`Driver.experimental`). */
  experimental: boolean;
  /** The product, as messages name it and as the connection test tells it (`PROBES`). */
  product: Product;
  /**
   * The oldest version the dialect's SQL runs on, and what arrived in it,
   * where the product's probe does not already ask the server for it.
   */
  minimum: { version: readonly [number, number, number]; because: string } | null;
  /** The session setting that limits a statement's time, and its value for `ms` milliseconds. */
  timeLimit(ms: number): [name: string, value: number];
  /**
   * Whether the catalog keeps the one digit of an unsigned `TINYINT(1)`, and so
   * names its column true or false: MySQL calls it `tinyint unsigned`.
   */
  unsignedFlags: boolean;
  /** The error numbers of a statement its time limit stopped. */
  timeoutErrors: readonly number[];
  /** The command an administrator runs to load the named time zones. */
  loadZones: string;
}

/**
 * The SQL mode a run's session has where the dialect asks for none. The
 * family's syntax, which the statement gate reads (`ConnectContext.syntax`),
 * says a backslash in a string escapes and double quotes hold a string, so
 * a mode that changes either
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

/** The products of the family. */
export type Product = "MySQL" | "MariaDB";

/** What a server answered to one product's probe. */
export type ProbeAnswer = "no" | "yes" | "too old";

/**
 * Probes that only one product answers, each asking for what that
 * product's dialect writes, so the connection test decides by what a
 * server can do rather than by what its version calls it. A probe that
 * fails (an unknown function or collation) is "no".
 */
export const PROBES: Record<
  Product,
  { sql: string; answer(row: readonly unknown[]): ProbeAnswer }
> = {
  // Only MySQL has ICU_VERSION() (its regular expressions are ICU's), and
  // REGEXP_LIKE with `c`, which its dialect writes. CONVERT_TZ past 2038
  // arrived in 8.0.28 on 64-bit servers, the minimum its dialect's range of
  // times needs: asked of the server, not of its version.
  MySQL: {
    sql: "SELECT ICU_VERSION(), REGEXP_LIKE('a', 'A', 'c'), CONVERT_TZ('2999-01-01 00:00:00', '+00:00', '+01:00')",
    answer: (row) =>
      typeof row[0] !== "string" || Number(row[1]) !== 0
        ? "no"
        : String(row[2]).startsWith("2999-01-01 01:00:00")
          ? "yes"
          : "too old",
  },
  // Only MariaDB has dynamic columns (COLUMN_CREATE, COLUMN_JSON) and the
  // `_nopad_bin` collations; its dialect writes utf8mb4_nopad_bin, and
  // PCRE's `(?-i)` to keep case.
  MariaDB: {
    sql: "SELECT COLUMN_JSON(COLUMN_CREATE('a', 1)), _utf8mb4'A' COLLATE utf8mb4_nopad_bin REGEXP '(?-i)a'",
    answer: (row) => (String(row[0]) === '{"a":1}' && Number(row[1]) === 0 ? "yes" : "no"),
  },
};

/** What the connection test found of a server: its version as it reports it, and its answers to `PROBES`. */
export interface ServerFound {
  version: string;
  answers: Record<Product, ProbeAnswer>;
}

/** A version's first three numbers; a MariaDB server may put `5.5.5-` before its own. */
function versionParts(version: string): number[] {
  return /^(?:5\.5\.5-)?(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number) ?? [];
}

/** The minimums the family's dialects need, as a person reads them. */
const NEEDS = "MySQL 8.0.28 or later on a 64-bit server, or MariaDB 10.6 or later";

/**
 * The product a version names: MariaDB's say so, or start with the `5.5.5-`
 * it puts before its own for old clients; others name none (MySQL's, a
 * fork's, or a proxy's look alike).
 */
const namedIn = (version: string): Product | null =>
  /mariadb/i.test(version) || /^5\.5\.5-/.test(version) ? "MariaDB" : null;

/**
 * The product a server is, from its answers to `PROBES`, with its version
 * as a second opinion (`namedIn`): one product's probe answered and the
 * other's not decides it, unless the version names the other product;
 * where both answered, only a version that names one decides. Null where
 * neither product can vouch for the server.
 */
function productOf(found: ServerFound): Product | null {
  const named = namedIn(found.version);
  const mysql = found.answers.MySQL !== "no";
  const mariadb = found.answers.MariaDB !== "no";
  if (mysql && !mariadb) return named === null ? "MySQL" : null;
  if (mariadb && !mysql) return "MariaDB";
  return mysql && mariadb ? named : null;
}

/**
 * Refuses a server the driver's dialect cannot run on: one neither product
 * vouches for (saying what it found), the other product's (naming the
 * engine to choose), one older than the product needs, or one whose named
 * time zones are not loaded (`zoneProbe` is what `ZONE_PROBE` returned).
 * Returns the version as shown to the person.
 */
export function checkServer(
  server: MysqlFamilyServer,
  found: ServerFound,
  zoneProbe: unknown,
): string {
  const version = found.version.trim();
  const reported = version === "" ? "reports no version" : `reports its version as "${version}"`;
  const product = productOf(found);
  if (product === null) {
    throw new NoviError(
      "unsupported",
      `Novi cannot tell this server for MySQL or MariaDB: it ${reported}, and does not answer as ${NEEDS} does. Novi reads only those.`,
    );
  }
  const shown = version === "" ? product : `${product} ${version}`;
  if (product !== server.product) {
    throw new NoviError(
      "unsupported",
      `This server runs ${shown}, not ${server.product}, which Novi reads as an engine of its own. Choose ${product} as this data source's engine.`,
    );
  }
  if (found.answers[product] === "too old") {
    throw new NoviError(
      "unsupported",
      `This server runs ${shown}, which does not convert times between zones past 2038. Novi needs ${server.product} 8.0.28 or later on a 64-bit server.`,
    );
  }
  // Only a version that is the product's own says how old it is.
  const parts = namedIn(version) === product ? versionParts(version) : [];
  const need = server.minimum;
  for (let index = 0; need !== null && parts.length === 3 && index < 3; index++) {
    const has = parts[index] ?? 0;
    const wanted = need.version[index] ?? 0;
    if (has > wanted) break;
    if (has < wanted) {
      throw new NoviError(
        "unsupported",
        `This server runs ${shown}. Novi needs ${server.product} ${need.version.join(".")} or later (${need.because}).`,
      );
    }
  }
  if (zoneProbe === null || zoneProbe === undefined) {
    throw new NoviError(
      "unsupported",
      `This server does not know named time zones such as America/New_York, which Novi needs to read times in a report's time zone. An administrator of the server can load them (for example: ${server.loadZones}), then restart it.`,
    );
  }
  return shown;
}

/** The driver of one product of the family. */
export function mysqlFamilyDriver(server: MysqlFamilyServer): Driver {
  return {
    id: server.id,
    displayName: server.displayName,
    experimental: server.experimental,
    form: serverForm(FORM_OPTIONS),
    // A server, which every server of an installation shares.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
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
      resumesListing: true,
    },
    async connect(config, context) {
      const settings = readServerSettings(config, FORM_OPTIONS);
      const { default: client } = await import("mysql2");
      return new MysqlFamilyConnection(server, settings, context, client);
    },
  };
}

type PoolConnection = mysql.PoolConnection;

const ignore = () => undefined;

class MysqlFamilyConnection implements Connection {
  readonly #client: typeof mysql;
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

  constructor(
    server: MysqlFamilyServer,
    settings: ServerSettings,
    context: ConnectContext,
    client: typeof mysql,
  ) {
    // `mysql2` names no server to TLS for an address, and so checks the
    // certificate against "localhost" rather than the address.
    if (settings.tls === "verify" && isIP(settings.host) !== 0) {
      throw invalidSetting(
        "To verify the server's certificate, give its host name as the certificate names it, not an IP address. Or choose encryption without checking the certificate.",
      );
    }
    this.#client = client;
    this.#server = server;
    this.#settings = settings;
    this.#context = context;
    this.#where = `${settings.host}:${settings.port}`;
    this.#pool = client.createPool({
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
    const code = errorField(error, "code");
    // Before the messages every driver shares, one of which says to turn encryption off:
    // the first of these is the answer to that.
    const encryption =
      code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED"
        ? KEY_IN_THE_CLEAR
        : code === "HANDSHAKE_NO_SSL_SUPPORT"
          ? NO_ENCRYPTION
          : undefined;
    if (encryption !== undefined) {
      return new NoviError("datasource-unavailable", encryption, { details: { field: "tls" } });
    }
    const tls = tlsMessage(error) ?? handshakeMessage(error);
    if (tls !== undefined) return unavailable(tls);
    const errno = errorField(error, "errno");
    const message = String(errorField(error, "sqlMessage") ?? messageOf(error));
    if (typeof errno === "number" && this.#server.timeoutErrors.includes(errno)) {
      return stoppedError("timeout");
    }
    switch (errno) {
      // ER_DATA_OUT_OF_RANGE: a whole number or a double past its range.
      case 1690:
        return numberOverflow(message, { secrets, code: code ?? errno });
      // ER_QUERY_INTERRUPTED: KILL QUERY.
      case 1317:
        return stoppedError("cancelled");
      // ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION.
      case 1792:
        return notReadOnly();
      // ER_SERVER_SHUTDOWN, MariaDB's ER_CONNECTION_KILLED, and MySQL's ER_SESSION_WAS_KILLED and
      // ER_CLIENT_INTERACTION_TIMEOUT, said before the connection closes, where anything is.
      case 1053:
      case 1927:
      case 3169:
      case 4031:
        return unavailable(
          "The database server ended the connection. It may be restarting: try again in a moment.",
        );
      // ER_DISK_FULL, ER_OUTOFMEMORY, ER_OUT_OF_SORTMEMORY, ER_OUT_OF_RESOURCES, and
      // ER_RECORD_FILE_FULL, which a read-only statement meets only in its temporary tables.
      case 1021:
      case 1037:
      case 1038:
      case 1041:
      case 1114:
        return resourcesExhausted(
          "The query needed more memory or temporary space than the database server gives it. Narrow it with filters, or ask an administrator to raise the server's limits.",
          message,
          { code: code ?? errno, secrets },
        );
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
      return queryFailed(message, { secrets, code });
    }
    return unavailable(`Novi could not use the database: ${message}`, secrets);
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
    const answers = { MySQL: "no", MariaDB: "no" } as Record<Product, ProbeAnswer>;
    for (const product of ["MySQL", "MariaDB"] as const) {
      const probe = PROBES[product];
      try {
        answers[product] = probe.answer((await ask(connection, probe.sql))[0] ?? []);
      } catch (error) {
        // The server refused the probe (a function or collation it lacks); anything else is a failure.
        if (errorField(error, "sqlState") === undefined) throw error;
      }
    }
    const found = { version: String(rows[0]?.[0] ?? ""), answers };
    this.#checked = checkServer(this.#server, found, rows[0]?.[1] ?? null);
    return this.#checked;
  }

  /**
   * Stops the statement on `connection`, which the server ends by `deadline`
   * (epoch milliseconds) at the latest. The server is asked to stop the
   * statement from a connection of the driver's own (`stopThread`), and how
   * that ended goes to `lingering`; a stop the server did not confirm counts
   * until `deadline`. Until the stop is answered, what the statement still
   * sends is read and dropped (`PacketGate.drain`), so the server is never
   * cut off while it writes; then the connection is destroyed, since its
   * result ended midway. `lost` is what the statement begins with, given
   * where the connection ended by itself: the server is then asked first
   * whether it still runs the statement.
   */
  #kill(
    connection: PoolConnection,
    deadline: number,
    lingering: RunOptions["lingering"],
    lost?: string,
  ): void {
    const threadId = connection.threadId;
    packetGate(connection).drain();
    const attempt = this.#stopThread(threadId, lost).finally(() => connection.destroy());
    this.#kills.add(attempt);
    void attempt.then(() => this.#kills.delete(attempt));
    lingering?.(
      attempt.then((outcome) => (outcome.confirmed ? outcome : waitedOut(deadline, outcome))),
    );
  }

  /** `stopThread` on one of the connections that stop statements; never rejects. */
  async #stopThread(threadId: unknown, lost?: string): Promise<StopOutcome> {
    if (typeof threadId !== "number" || !Number.isInteger(threadId)) {
      return unconfirmed(
        "Novi did not know which connection ran the statement, so it could not ask the database to stop it. Novi waited out the statement's own time limit.",
      );
    }
    this.#killers ??= this.#client.createPool({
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
    const outcome = await stopThread(asking, threadId, { describe, lost });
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
    yield* readCatalog(
      async (sql, values) => {
        // Waiting for a place in the pool ends with the cancel too.
        const connection = await this.#acquire((connecting) =>
          untilAborted(connecting, signal, listingCancelled),
        );
        if (signal?.aborted) {
          connection.release();
          throw listingCancelled();
        }
        let stopped = false;
        let stop = ignore;
        const aborted = new Promise<never>((_, reject) => {
          stop = () => {
            stopped = true;
            this.#kill(connection, Date.now() + CATALOG_LIMIT_MS, undefined);
            reject(listingCancelled());
          };
        });
        aborted.catch(ignore);
        signal?.addEventListener("abort", stop, { once: true });
        try {
          await Promise.race([aborted, ask(connection, session)]);
          return await Promise.race([aborted, ask(connection, sql, values)]);
        } catch (error) {
          // A statement stopped by the cancel fails as it ends; the cancel is what happened.
          throw stopped ? listingCancelled() : this.#translate(error);
        } finally {
          signal?.removeEventListener("abort", stop);
          if (!stopped) connection.release();
        }
      },
      options.schemas,
      signal,
      undefined,
      options.after,
    );
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    const { text: written, params } = sqlRequest(request, this.#server.product);
    checkStatement(written, {
      syntax: this.#context.syntax(SQL_LANGUAGE),
      reads: READS,
      refusedWords: REFUSED_WORDS,
    });
    // The run's id as a comment, which the server's process list and logs show.
    const label = runLabel(options.runId);
    const comment = `/* ${label} */`;
    const text = `${comment} ${written}`;
    const control = new RunControl(options);
    this.#runs.add(control);
    const ended = () => this.#runs.delete(control);
    let connection: PoolConnection;
    try {
      // A connection with the run's first room, or neither: nothing is sent before both.
      connection = await control.leased(
        () => this.#acquire((connecting) => untilStopped(connecting, control)),
        (unused) => unused.release(),
      );
    } catch (error) {
      ended();
      control.dispose();
      throw control.settle(error);
    }
    // The server's own time limit ends the statement by this time at the latest; set again
    // as the statement starts.
    let deadline = Date.now() + control.engineLimit();
    let destroyed = false;
    /** Whether the connection ended by itself with the statement's answer still on it. */
    let lost = false;
    control.onStop(() => {
      destroyed = true;
      this.#kill(connection, deadline, options.lingering, lost ? comment : undefined);
    });
    let fields: MysqlField[];
    let first: DriverValue[][];
    let done: boolean;
    let readings: Reading[] = [];
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes);
    const room = control.room;
    const gate = packetGate(connection);
    const rows = new RowQueue(gate, room, (row) => convert(row, readings));
    // As a connection ends, `mysql2` tells the statements that gave it a callback, and else the
    // connection alone: one read as it arrives would wait for its answer until its time was up. Its
    // run is stopped, whatever it waits for. While a packet waits for room nothing is read, and the
    // end is heard once there is some.
    const cut = (error: unknown) => {
      if (!rows.open) return;
      lost = true;
      control.stop("cancelled", this.#translate(error) as NoviError);
    };
    connection.on("error", cut);
    /**
     * Gives the connection back, or ends it where a statement's answer is
     * still on it (a result read only in part cannot be left there).
     */
    const close = async (): Promise<void> => {
      connection.off("error", cut);
      if (destroyed) return;
      if (rows.open) {
        destroyed = true;
        this.#kill(connection, deadline, options.lingering);
        return;
      }
      gate.unwatch();
      await finish(connection);
    };
    const fieldType = (field: MysqlField) => mysqlFieldType(field, this.#server.unsignedFlags);
    try {
      const limit = control.engineLimit();
      deadline = Date.now() + limit;
      await untilStopped(this.#check(connection), control);
      // Set on the session (the reset on release undoes it).
      const session = sessionStatement(this.#context.session, this.#server.timeLimit(limit));
      await untilStopped(ask(connection, session), control);
      await untilStopped(ask(connection, "START TRANSACTION READ ONLY"), control);
      gate.watch({
        room,
        limit: () => meter.rowLimit,
        blocked: (bytes) => {
          untilStopped(room.ask(bytes), control).then(
            () => gate.admit(),
            (error: unknown) => rows.fail(error),
          );
        },
        // Stands for the row; the run ends there, and the connection with it.
        tooLong: (bytes) => rows.cut(readings.map((_, c) => ({ oversize: c === 0 ? bytes : 0 }))),
      });
      const command = connection.execute({ sql: text, values: [...params], rowsAsArray: true });
      // Fields arrive before the first row (or the statement's error), maybe
      // in the same read, so what converting a row needs is set as they do.
      const fieldsReady = new Promise<MysqlField[]>((resolve, reject) => {
        command.on("fields", (received: MysqlField[]) => {
          readings = (received ?? []).map((field) => fieldType(field).reading);
          resolve(received ?? []);
        });
        command.on("end", () => resolve([]));
        command.on("error", reject);
      });
      rows.listen(command);
      fields = await untilStopped(fieldsReady, control);
      const batch = await untilStopped(readRows(rows, BATCH_SIZE, meter), control);
      first = control.counted(batch.rows, meter.batchBytes);
      done = batch.done;
    } catch (error) {
      ended();
      control.dispose();
      await close();
      throw control.settle(this.#translate(error));
    }
    const columns: RunColumn[] = fields.map((field, index) => {
      const type = fieldType(field);
      const name = (field as { name?: unknown }).name;
      return {
        name: typeof name === "string" ? name : `column ${index + 1}`,
        databaseType: type.name,
        baseType: type.baseType,
      };
    });
    const source: BatchSource = {
      read: async () => {
        // The result's stream ends at the server's end-of-rows packet.
        if (done) return COMPLETE;
        const batch = await untilStopped(readRows(rows, BATCH_SIZE, meter), control);
        done = batch.done;
        if (batch.rows.length === 0) return COMPLETE;
        return control.counted(batch.rows, meter.batchBytes);
      },
      release: async () => {
        ended();
        await close();
      },
      translate: this.#translate,
    };
    return {
      columns,
      batches: new BatchStream(source, control, first),
      engineId: label,
      readAhead: () => ({ rows: rows.length, bytes: rows.bytes + gate.passing }),
    };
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
 * Shown where a server asks for the password of an account that signs in with
 * `caching_sha2_password` (MySQL's own choice for every account since 8.0) or
 * `sha256_password` over a connection without TLS. The client could ask the
 * server for a key to encrypt the password with, but anyone on the way could
 * answer with their own and read it, so it never does.
 */
const KEY_IN_THE_CLEAR =
  "This account's password can only be sent over an encrypted connection. Choose “Encrypted, certificate not checked”, which works with the certificate a MySQL server makes for itself, or “Encrypted and verified”. If the server offers no encryption, an administrator must turn TLS on there first.";

/**
 * Shown where encryption is chosen and the server offers none. Turning it
 * off is the way on only for an account whose password needs none, which
 * nothing says before it is tried.
 */
const NO_ENCRYPTION =
  "The server does not accept encrypted connections. An administrator must turn TLS on at the server. “Off (trusted networks only)” connects only an account whose password may be sent without encryption, and data then crosses the network in the clear.";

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
