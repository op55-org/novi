import { NoviError, type ParamKind, type SessionNeeds, SQL_LANGUAGE } from "@novi/core/engine";
import { ByteMeter } from "../../batch-bytes.ts";
import { emptyStatement, invalidSetting, multipleStatements } from "../../errors.ts";
import { ResourcePool } from "../../pool.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  RunControl,
  runLabel,
  untilStopped,
  waitedOut,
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
  type StopOutcome,
} from "../../types.ts";
import {
  readServerSettings,
  type ServerFormOptions,
  type ServerSettings,
  serverForm,
} from "../server-settings.ts";
import { readCatalog } from "./catalog.ts";
import { failureOf } from "./failures.ts";
import { checkSqlServerStatement } from "./gate.ts";
import { RowBatches } from "./rows.ts";
import { CANCEL_LIMIT_MS, Session, type Statement } from "./session.ts";
import {
  type BoundValue,
  boundValue,
  driverValue,
  type ResultColumn,
  resultColumn,
  retypedStatement,
  textSizeFor,
} from "./values.ts";

/**
 * SQL Server 2017 and later, Azure SQL Database, and Azure SQL Managed
 * Instance, over TDS (`tedious`, on Novi's own sockets). Experimental: it
 * is written against Microsoft's documentation, and has not run against a
 * server.
 *
 * A run describes its statement first (`sp_describe_first_result_set`),
 * which says each column's type in the server's own words, and then runs
 * it. SQL Server has no read-only transaction: a statement is checked
 * (`gate.ts`), runs in a transaction that is rolled back, and is bound by
 * the account's own rights, which are the only firm limit.
 */

/** A server given no certificate makes one of its own when it starts, so each of them can encrypt. */
const FORM_OPTIONS: ServerFormOptions = { port: 1433, alwaysEncrypted: true };
const BATCH_SIZE = 2000;
/** How long a statement of the catalog's may take before it is stopped. */
const CATALOG_LIMIT_MS = 60_000;
/** How long a connection is kept that nothing uses. */
const IDLE_MS = 30_000;
/** How long closing a data source waits for its connections to end. */
const CLOSE_LIMIT_MS = 20_000;

/** The oldest version the dialect's SQL runs on: 2017. */
const LEAST_VERSION = 14;
/** The oldest compatibility level the dialect's functions run at. */
const LEAST_LEVEL = 110;

const ignore = () => undefined;

export interface SqlServerDriverOptions {
  /**
   * How long the server may take to confirm it stopped a statement, in
   * milliseconds, before the connection is ended and the stop counts as
   * not confirmed; 15 seconds when absent.
   */
  cancelLimitMs?: number;
}

export function sqlserverDriver(options: SqlServerDriverOptions = {}): Driver {
  return {
    id: "sqlserver",
    displayName: "SQL Server (experimental)",
    form: serverForm(FORM_OPTIONS),
    // A server, which every server of an installation shares.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      // The server answers a TDS attention once it has stopped the statement.
      cancellation: "confirmed",
      // No session or transaction of SQL Server's only reads; the account's rights decide.
      readOnly: "none",
      binds: true,
      // SQL Server ends no statement for its time: only the wait for a lock has a limit.
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
      resumesListing: true,
    },
    async connect(config, context) {
      const settings = readServerSettings(config, FORM_OPTIONS);
      if (/[\\,/]/.test(settings.host)) {
        throw invalidSetting(
          "Enter the host alone, as in db.example.com. For a named instance, give the port it listens on in the Port field: Novi does not ask the server for it.",
        );
      }
      return new SqlServerConnection(settings, context, options.cancelLimitMs ?? CANCEL_LIMIT_MS);
    },
  };
}

/** The settings a dialect may ask a session for, and the values each may take. */
const SETTABLE: Readonly<Record<string, RegExp>> = {
  LANGUAGE: /^[a-z_]+$/i,
  DATEFORMAT: /^(?:mdy|dmy|ymd|ydm|myd|dym)$/i,
  DATEFIRST: /^[1-7]$/,
  ANSI_NULLS: /^ON$/,
  ANSI_PADDING: /^ON$/,
  ANSI_WARNINGS: /^ON$/,
  ARITHABORT: /^ON$/,
  CONCAT_NULL_YIELDS_NULL: /^ON$/,
  // The statement gate reads `"…"` as a name, as the dialect's syntax says.
  QUOTED_IDENTIFIER: /^ON$/,
  NUMERIC_ROUNDABORT: /^(?:ON|OFF)$/,
};

/**
 * The settings of each run's session, as the batch that sets them: the
 * dialect's. Refuses a setting or a function the driver cannot apply.
 */
export function sessionStatement(session: SessionNeeds): string {
  const functions = session.functions ?? [];
  if (functions.length > 0) {
    throw new NoviError(
      "unsupported",
      `This engine has no functions to register for its dialect (${functions.join(", ")}).`,
    );
  }
  const settings = Object.entries(session.settings ?? {}).map(([name, value]) => {
    const written = typeof value === "boolean" ? (value ? "ON" : "OFF") : String(value);
    if (!SETTABLE[name]?.test(written)) {
      throw new NoviError(
        "unsupported",
        `The driver cannot set ${name} to the value its dialect asks for.`,
      );
    }
    return `SET ${name} ${written};`;
  });
  return settings.join("\n");
}

/** The bytes `SET CONTEXT_INFO` takes. */
const CONTEXT_BYTES = 128;

/**
 * What comes before a run's statement: its settings, the run's label where
 * an administrator finds it (`context_info`), what bounds it at the server,
 * and the transaction it is rolled back in. `waitMs` is the longest it may
 * wait for a lock, and `textSize` where long values are cut. A label past
 * what the server keeps is cut to its first bytes, which name the run.
 */
export function prelude(
  session: SessionNeeds,
  label: string,
  waitMs: number,
  textSize: number,
): string {
  return [
    sessionStatement(session),
    `SET CONTEXT_INFO 0x${Buffer.from(label, "utf8").subarray(0, CONTEXT_BYTES).toString("hex")};`,
    // Of two statements that wait for each other, Novi's is the one to give way.
    "SET DEADLOCK_PRIORITY LOW;",
    `SET LOCK_TIMEOUT ${Math.min(2_147_483_647, Math.max(1, Math.floor(waitMs)))};`,
    `SET TEXTSIZE ${textSize};`,
    "BEGIN TRANSACTION;",
  ].join("\n");
}

/** What a server answers `CHECK` with. */
export interface ServerFound {
  /** `SERVERPROPERTY('ProductVersion')`: `16.0.4165.4`. */
  version: string;
  /** `SERVERPROPERTY('EngineEdition')`. */
  edition: number;
  /** The database's compatibility level; null where the account may not see it. */
  level: number | null;
  /** The bytes of -1.2345 as `money`. */
  money: unknown;
}

const CHECK = `SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)),
  CAST(SERVERPROPERTY('EngineEdition') AS int),
  (SELECT CAST(compatibility_level AS int) FROM sys.databases WHERE name = DB_NAME()),
  CAST(CAST(-1.2345 AS money) AS binary(8))`;

/** -12,345 ten-thousandths in eight bytes, the highest first. */
const MONEY_BYTES = "ffffffffffffcfc7";

/** The year each version was named for. */
const YEARS: Readonly<Record<number, string>> = {
  10: "2008",
  11: "2012",
  12: "2014",
  13: "2016",
  14: "2017",
  15: "2019",
  16: "2022",
  17: "2025",
};

/** The services whose version says nothing of what they run, by their edition's number. */
const SERVICES: Readonly<Record<number, string>> = {
  5: "Azure SQL Database",
  8: "Azure SQL Managed Instance",
  12: "SQL database in Microsoft Fabric",
};

/** Other products that speak the same protocol and another SQL, by their edition's number. */
const OTHERS: Readonly<Record<number, string>> = {
  6: "a dedicated SQL pool of Azure Synapse Analytics",
  11: "a serverless SQL pool of Azure Synapse Analytics, or a Microsoft Fabric warehouse",
};

/** Refuses a server the dialect does not run on. Returns its version as shown to the person. */
export function checkServer(found: ServerFound): string {
  const other = OTHERS[found.edition];
  if (other !== undefined) {
    throw new NoviError(
      "unsupported",
      `This is ${other}, whose SQL is not SQL Server's. Novi reads SQL Server 2017 or later, Azure SQL Database, and Azure SQL Managed Instance.`,
    );
  }
  const service = SERVICES[found.edition];
  const major = Number(/^(\d+)\./.exec(found.version)?.[1] ?? Number.NaN);
  const year = YEARS[major];
  const shown =
    service ?? `SQL Server ${year === undefined ? found.version : `${year} (${found.version})`}`;
  if (service === undefined && !(major >= LEAST_VERSION)) {
    throw new NoviError(
      "unsupported",
      `This server runs ${shown}. Novi needs SQL Server 2017 or later.`,
    );
  }
  if (found.level !== null && found.level < LEAST_LEVEL) {
    throw new NoviError(
      "unsupported",
      `This database runs at compatibility level ${found.level}, as SQL Server did in 2008. Novi needs ${LEAST_LEVEL} or later: an administrator can change it with ALTER DATABASE ... SET COMPATIBILITY_LEVEL.`,
    );
  }
  if (!Buffer.isBuffer(found.money) || found.money.toString("hex") !== MONEY_BYTES) {
    throw new NoviError(
      "unsupported",
      `This server (${shown}) writes money in a way Novi does not know, and would show wrong amounts.`,
    );
  }
  return shown;
}

class SqlServerConnection implements Connection {
  readonly #settings: ServerSettings;
  readonly #context: ConnectContext;
  readonly #pool: ResourcePool<Session>;
  /** The server's version as shown, once a run has checked it (`checkServer`). */
  #checked: string | null = null;
  /** The runs in flight, which closing stops. */
  readonly #runs = new Set<RunControl>();
  /** Stops still waiting for the server's answer. */
  readonly #stops = new Set<Promise<unknown>>();

  constructor(settings: ServerSettings, context: ConnectContext, cancelLimitMs: number) {
    this.#settings = settings;
    this.#context = context;
    this.#pool = new ResourcePool<Session>(settings.size, {
      create: () => Session.open(settings, context, cancelLimitMs),
      destroy: (session) => session.close(),
      stop: (session) => void session.stop(),
      usable: (session) => session.usable,
    });
  }

  #translate = (error: unknown): unknown => failureOf(error, this.#settings);

  /** A connection of the pool; stopping `control` ends the wait for one. */
  async #acquire(control?: RunControl): Promise<Session> {
    const waiting = this.#pool.acquire(control);
    try {
      const session = await (control === undefined ? waiting : untilStopped(waiting, control));
      session.wake();
      return session;
    } catch (error) {
      // One that arrives after the wait ended goes back unused.
      waiting.then((late) => this.#release(late, late.usable), ignore);
      throw this.#translate(error);
    }
  }

  #release(session: Session, healthy: boolean): void {
    if (healthy) session.rest(IDLE_MS);
    this.#pool.release(session, healthy);
  }

  /**
   * Stops what runs on `session`, and gives the connection back once the
   * server has said it stopped: it goes on being used. One that did not
   * answer is ended, and counted until `deadline` (epoch milliseconds), by
   * which Novi's own limit would have ended the statement.
   */
  #stop(session: Session, deadline: number, lingering: RunOptions["lingering"]): void {
    const stopping = session.stop();
    const given = stopping.then(async (outcome) => {
      this.#release(session, outcome.confirmed && (await session.reset()));
    });
    this.#stops.add(given);
    void given.finally(() => this.#stops.delete(given));
    lingering?.(
      stopping.then((outcome): StopOutcome | Promise<StopOutcome> =>
        outcome.confirmed ? outcome : waitedOut(deadline, outcome),
      ),
    );
  }

  /** The server's version as shown, checked once for the pool, and again after a refusal. */
  async #check(session: Session): Promise<string> {
    if (this.#checked !== null) return this.#checked;
    const [row = []] = await session.ask(CHECK);
    const [version, edition, level, money] = row;
    this.#checked = checkServer({
      version: String(version ?? ""),
      edition: Number(edition),
      level: level === null || level === undefined ? null : Number(level),
      money,
    });
    return this.#checked;
  }

  async test(): Promise<{ version: string }> {
    // Refused before reaching the server: what the dialect asks for that the driver cannot send.
    const session = sessionStatement(this.#context.session);
    const connection = await this.#acquire();
    let healthy = false;
    try {
      this.#checked = null;
      const version = await this.#check(connection);
      if (session !== "") await connection.batch(session);
      healthy = await connection.reset();
      return { version };
    } catch (error) {
      healthy = await connection.reset();
      throw this.#translate(error);
    } finally {
      this.#release(connection, healthy);
    }
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const { signal } = options;
    yield* readCatalog(
      (sql, values) => this.#read(sql, values, signal),
      options.schemas === undefined || options.schemas.length === 0 ? undefined : options.schemas,
      signal,
      options.after,
    );
  }

  /** One statement of the catalog's, stopped by `signal` and at `CATALOG_LIMIT_MS`. */
  async #read(
    sql: string,
    values: readonly BoundValue[],
    signal: AbortSignal | undefined,
  ): Promise<unknown[][]> {
    const control = new RunControl({
      runId: "catalog",
      signal: signal ?? new AbortController().signal,
      timeoutMs: CATALOG_LIMIT_MS,
    });
    control.timeoutMessage =
      "Reading the database's tables took too long and was stopped. Try again when the server is less busy.";
    let session: Session;
    try {
      control.throwIfStopped();
      session = await this.#acquire(control);
    } catch (error) {
      control.dispose();
      throw control.settle(error);
    }
    let stopped = false;
    control.onStop(() => {
      stopped = true;
      this.#stop(session, Date.now(), undefined);
    });
    try {
      const rows = await untilStopped(session.ask(sql, values), control);
      return rows;
    } catch (error) {
      throw control.settle(this.#translate(error));
    } finally {
      control.dispose();
      if (!stopped) this.#release(session, session.usable);
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "SQL Server runs SQL statements only.");
    }
    const text = request.text;
    checkSqlServerStatement(text, this.#context.syntax(SQL_LANGUAGE));
    const kinds = (request.kinds ?? []) as readonly ParamKind[];
    const values = (request.params as SqlParam[]).map((value, index) =>
      boundValue(value, kinds[index]),
    );
    const label = runLabel(options.runId);
    const most = Math.min(
      options.maxBytes ?? Number.POSITIVE_INFINITY,
      options.maxRowBytes ?? Number.POSITIVE_INFINITY,
    );
    const textSize = textSizeFor(most);
    const control = new RunControl(options);
    this.#runs.add(control);
    const ended = () => this.#runs.delete(control);
    let session: Session;
    try {
      // A connection with the run's first room, or neither: nothing of the run is sent before both.
      session = await control.leased(
        () => this.#acquire(control),
        (unused) => this.#release(unused, unused.usable),
      );
    } catch (error) {
      ended();
      control.dispose();
      throw control.settle(error);
    }
    let deadline = Date.now() + control.engineLimit();
    /** Whether the connection has gone back, or is on its way. */
    let given = false;
    /** Whether the server has said the run's statement ended. */
    let over = true;
    const stop = () => {
      if (given) return;
      given = true;
      this.#stop(session, deadline, options.lingering);
    };
    /**
     * Gives the connection back, reset behind the answer; a statement whose
     * rows were not all read is stopped first.
     */
    const close = (): void => {
      if (given) return;
      if (!over) {
        stop();
        return;
      }
      given = true;
      void session.reset().then((healthy) => this.#release(session, healthy));
    };
    control.onStop(stop);
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes, control.room);
    let columns: ResultColumn[];
    let names: RunColumn[];
    let rows: RowBatches | null = null;
    let first: DriverValue[][];
    let done: boolean;
    try {
      const limit = control.engineLimit();
      deadline = Date.now() + limit;
      await untilStopped(this.#check(session), control);
      await untilStopped(
        session.batch(prelude(this.#context.session, label, limit, textSize)),
        control,
      );
      const described = await untilStopped(session.describe(text, values), control);
      if (described.length === 0) throw emptyStatement();
      columns = described.map(resultColumn);
      names = described.map(({ name }, index) => ({
        name: name ?? `column ${index + 1}`,
        databaseType: columns[index]?.databaseType ?? "unknown",
        baseType: columns[index]?.baseType ?? "unknown",
      }));
      if (request.describeOnly === true) {
        ended();
        control.dispose();
        close();
        return describedOnly(names, label);
      }
      over = false;
      const taken = this.#start(session, text, values, columns, textSize, meter, control, () => {
        over = true;
      });
      rows = taken;
      const batch = await untilStopped(taken.read(), control);
      first = control.counted(batch.rows, meter.batchBytes);
      done = batch.done;
    } catch (error) {
      ended();
      control.dispose();
      rows?.release();
      close();
      throw control.settle(this.#translate(error));
    }
    const reading = rows;
    const source: BatchSource = {
      read: async () => {
        if (done) return COMPLETE;
        const batch = await untilStopped(reading.read(), control);
        done = batch.done;
        if (batch.rows.length === 0) return COMPLETE;
        return control.counted(batch.rows, meter.batchBytes);
      },
      release: async () => {
        ended();
        reading.release();
        close();
      },
      translate: this.#translate,
    };
    return {
      columns: names,
      batches: new BatchStream(source, control, first),
      engineId: label,
      readAhead: () => ({ rows: reading.length, bytes: reading.bytes }),
    };
  }

  /**
   * Runs a described statement, its rows taken in as they are read. `over`
   * is told once the server has said the statement ended.
   */
  #start(
    session: Session,
    text: string,
    values: readonly BoundValue[],
    columns: readonly ResultColumn[],
    textSize: number,
    meter: ByteMeter,
    control: RunControl,
    over: () => void,
  ): RowBatches {
    let statement: Statement | null = null;
    const rows = new RowBatches(
      { pause: () => statement?.pause(), resume: () => statement?.resume() },
      meter,
      control.room,
      BATCH_SIZE,
      (row) =>
        row.map((value, index) =>
          driverValue(value, columns[index]?.reading ?? { kind: "text" }, textSize),
        ),
    );
    let results = 0;
    const retyped = columns.some((column) => column.retyped);
    statement = session.start(
      text,
      values,
      retyped ? retypedStatement(columns, values.length) : null,
      {
        columns: (count) => {
          results++;
          // A second result is a second statement's; another shape, one changed since it was described.
          if (results > 1) rows.fail(multipleStatements());
          else if (count !== columns.length) {
            rows.fail(
              new NoviError(
                "query-failed",
                "A table this query reads changed while it ran. Run it again.",
              ),
            );
          }
        },
        row: (row) => rows.add(row),
        // Text may take two bytes a character on the way, and is counted as it is written out.
        rowLimit: () => 2 * meter.rowLimit,
        tooLong: (bytes) => rows.cut(bytes, columns.length),
      },
    );
    statement.done.then(
      () => {
        over();
        rows.end();
      },
      (error: unknown) => {
        over();
        rows.fail(error);
      },
    );
    return rows;
  }

  async close(): Promise<void> {
    // Runs in flight end at once, cancelled, and their statements are stopped; the stops are
    // answered (or time out) before their connections close.
    for (const run of this.#runs) run.stop("cancelled");
    this.#runs.clear();
    await Promise.all(this.#stops);
    this.#pool.close();
    await this.#pool.drained(CLOSE_LIMIT_MS);
  }
}

/** A statement described and not run: its columns, and no rows. */
const describedOnly = (columns: RunColumn[], label: string): RunHandle => ({
  columns,
  batches: {
    [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: COMPLETE }) }),
  },
  engineId: label,
  readAhead: () => ({ rows: 0, bytes: 0 }),
});
