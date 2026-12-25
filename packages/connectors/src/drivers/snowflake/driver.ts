import {
  type FormSpec,
  type FormValue,
  NoviError,
  type ParamKind,
  type SessionNeeds,
  SQL_LANGUAGE,
} from "@novi/core";
import { ByteMeter, droppedRow } from "../../batch-bytes.ts";
import { integerSetting, requiredText, secretSetting, textSetting } from "../../config.ts";
import { invalidSetting, notReadOnly, unavailable } from "../../errors.ts";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
import { isLoopbackName } from "../../outbound.ts";
import { ResourcePool } from "../../pool.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  cutBy,
  RunControl,
  runLabel,
  untilStopped,
} from "../../run-control.ts";
import type { Statement as Lexed, Token } from "../../sql-lexer.ts";
import { checkStatement } from "../../statement-gate.ts";
import type {
  ConnectContext,
  Connection,
  Driver,
  DriverValue,
  IntrospectedTable,
  IntrospectOptions,
  RunColumn,
  RunEnd,
  RunHandle,
  RunOptions,
  RunRequest,
  SqlParam,
  StopOutcome,
} from "../../types.ts";
import { unreadableAnswer } from "./answer.ts";
import { Api, closed, hostOf } from "./api.ts";
import { type CatalogRow, listTables, quotedName } from "./catalog.ts";
import { Result } from "./result.ts";
import { Secrets } from "./secrets.ts";
import { readPrivateKey, Tokens } from "./sign-in.ts";
import { Statement, type Submission } from "./statement.ts";
import {
  resultTypeName,
  snowflakeBaseType,
  TIME_FORMATS,
  UnreadableValue,
  valueReader,
} from "./types.ts";

/**
 * Snowflake over its SQL API (docs.snowflake.com/en/developer-guide/sql-api),
 * with no client library: HTTPS requests signed in with the user's key pair
 * (`sign-in.ts`). Each run is one statement, sent to run on its own and
 * asked after until it ends (`statement.ts`), its values bound, its rows
 * read a partition at a time as they arrive (`answer.ts`, `result.ts`).
 *
 * Written from the documentation; nothing here has run against an account.
 */

const ROWS_PER_BATCH = 2000;
/** The longest row of a statement of Novi's own (the catalog, the connection test). */
const OWN_ROW_BYTES = 16 * 1024 * 1024;
/** The most of all the rows of one, in characters: they are held together. */
const OWN_ROWS_LENGTH = 64 * 1024 * 1024;
/** Their time limit: a suspended warehouse has to start first. */
const OWN_LIMIT_MS = 120_000;
/** How long the names a form offers are waited for. */
const CHOICES_LIMIT_MS = 8000;
/** How long a session that was seen to be the one the settings name is taken to be so. */
const SESSION_MS = 600_000;
/** What a statement runs as. The names of its columns show how quoted names are read. */
const SESSION = {
  text: `SELECT CURRENT_VERSION() AS "version", CURRENT_ROLE() AS "role", CURRENT_WAREHOUSE() AS "warehouse", CURRENT_DATABASE() AS "database"`,
  columns: ["version", "role", "warehouse", "database"],
};
/** How long closing waits for the requests that stop what still runs. */
const CLOSING_MS = 5000;
/** The size of a partition Snowflake makes a result of, in megabytes: its least. */
const PARTITION_MB = 16;

/** Statements a warehouse runs at once before it queues more (`MAX_CONCURRENCY_LEVEL`). */
const WAREHOUSE_STATEMENTS = 8;

/**
 * Parameters a dialect may ask for with every statement: of the few the SQL
 * API lets a statement set, those that say what SQL means.
 */
const SETTABLE = new Set(["timezone", "use_cached_result"]);

/** Leading keywords of statements that only read. */
const READS = new Set(["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"]);

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "account",
          kind: "text",
          label: "Account identifier",
          placeholder: "myorg-myaccount",
          required: true,
        },
        { key: "user", kind: "text", label: "User", placeholder: "NOVI", required: true },
        {
          key: "privateKey",
          kind: "secret",
          multiline: true,
          label: "Private key (PEM)",
          required: true,
        },
        { key: "passphrase", kind: "secret", label: "Private key passphrase, if it has one" },
      ],
    },
    {
      controls: [
        {
          key: "warehouse",
          kind: "listed",
          label: "Warehouse",
          list: "warehouses",
          requires: ["account", "user", "privateKey"],
          multiple: false,
          required: true,
        },
        {
          key: "database",
          kind: "listed",
          label: "Database",
          list: "databases",
          requires: ["account", "user", "privateKey"],
          multiple: false,
          required: true,
        },
        { key: "role", kind: "text", label: "Role", placeholder: "NOVI_READER" },
      ],
    },
    {
      controls: [
        {
          key: "host",
          kind: "text",
          label: "Host, for a private connection",
          placeholder: "myorg-myaccount.privatelink.snowflakecomputing.com",
          advanced: true,
        },
        {
          key: "caCertificate",
          kind: "secret",
          multiline: true,
          label: "CA certificate (PEM)",
          advanced: true,
        },
        {
          key: "maxConnections",
          kind: "number",
          label: "Connections at most",
          min: 1,
          max: 50,
          integer: true,
          default: WAREHOUSE_STATEMENTS,
          advanced: true,
        },
      ],
    },
  ],
};

interface Settings {
  account: string;
  user: string;
  privateKey: string;
  passphrase: string | undefined;
  /** Undefined only while the form is being filled in. */
  warehouse: string | undefined;
  database: string | undefined;
  role: string | undefined;
  host: string;
  ca: string | undefined;
  size: number;
}

/**
 * The hosts of accounts, private connections and regions included
 * (docs.snowflake.com/en/user-guide/admin-account-identifier); China's have
 * a domain of their own.
 */
const SNOWFLAKE_HOST = /\.snowflakecomputing\.(?:com|cn)$/i;

/** What signs in, which a form's lists need, and the rest where it is there. */
function readSettings(config: FormValue): Settings {
  const account = requiredText(config, "account", "Enter the account identifier.");
  if (!/^[a-z0-9][\w-]*(\.[a-z0-9-]+)*$/i.test(account) || /snowflakecomputing/i.test(account)) {
    throw invalidSetting(
      "Enter the account identifier alone, such as myorg-myaccount: the part of the account's address before .snowflakecomputing.com.",
    );
  }
  const privateKey = secretSetting(config, "privateKey");
  if (privateKey === undefined) throw invalidSetting("Paste the user's private key.");
  const host = textSetting(config, "host");
  if (host !== undefined && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(host)) {
    throw invalidSetting("Enter the host alone, without https:// or a path.");
  }
  // Every request there carries a token that signs in as the user.
  if (host !== undefined && !SNOWFLAKE_HOST.test(host)) {
    throw invalidSetting(
      "Enter a host of Snowflake's: a name that ends in .snowflakecomputing.com, or .snowflakecomputing.cn in China.",
    );
  }
  return {
    account,
    user: requiredText(config, "user", "Enter the user Novi signs in as."),
    privateKey,
    passphrase: secretSetting(config, "passphrase"),
    warehouse: textSetting(config, "warehouse"),
    database: textSetting(config, "database"),
    role: textSetting(config, "role"),
    host: host ?? hostOf(account),
    ca: textSetting(config, "caCertificate"),
    size: integerSetting(config, "maxConnections", WAREHOUSE_STATEMENTS, {
      min: 1,
      max: 50,
      label: "Connections at most",
    }),
  };
}

export interface SnowflakeOptions {
  /**
   * Where the SQL API answers instead of the account's own host, for tests:
   * an origin, `http` only on this machine. Everything else, the name in the
   * tokens included, stays the account's.
   */
  origin?: string;
  /** The time in milliseconds tokens are made at, for tests. */
  now?: () => number;
}

/** Snowflake, over its SQL API. */
export function snowflakeDriver(options: SnowflakeOptions = {}): Driver {
  return {
    id: "snowflake",
    displayName: "Snowflake",
    form: FORM,
    schemaChoices: { list: "schemas", requires: ["account", "user", "privateKey", "database"] },
    async listChoices(config, context, { list, search, signal, limit, heldSecret }) {
      const settings = readSettings(config);
      const text =
        list === "warehouses"
          ? "SHOW WAREHOUSES"
          : list === "databases"
            ? "SHOW TERSE DATABASES"
            : settings.database !== undefined
              ? `SHOW TERSE SCHEMAS IN DATABASE ${quotedName(settings.database)}`
              : undefined;
      if (text === undefined) return { choices: [], more: 0 };
      const connection = new SnowflakeConnection(settings, context, options);
      heldSecret(connection.tokenMark);
      try {
        const needle = search.toLowerCase();
        const asked = { signal, limitMs: CHOICES_LIMIT_MS, anywhere: true } as const;
        const names = (await connection.rows(text, [], ["name"], asked))
          .map((row) => row.name ?? "")
          .filter((name) => name !== "" && name.toLowerCase().includes(needle))
          .filter((name) => list !== "schemas" || name !== "INFORMATION_SCHEMA");
        for (const name of names) connection.secrets.check(name);
        return { choices: names.slice(0, limit), more: Math.max(0, names.length - limit) };
      } finally {
        await connection.close();
      }
    },
    defaultStatementLimit: WAREHOUSE_STATEMENTS,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      // By the statement's handle; Snowflake answers that it was cancelled.
      cancellation: "confirmed",
      // The SQL API has no read-only mode: the role is the lock, and the
      // statement gate below is the first one.
      readOnly: "none",
      binds: true,
      limits: { time: true, rows: true, bytes: false, read: false },
      // A warehouse is billed by the time it runs, not by what a statement reads.
      billsByRead: false,
      resumesListing: true,
    },
    async connect(config, context) {
      const settings = readSettings(config);
      if (settings.warehouse === undefined) {
        throw invalidSetting("Enter the warehouse queries run on.");
      }
      if (settings.database === undefined) throw invalidSetting("Enter the database Novi reads.");
      return new SnowflakeConnection(settings, context, options);
    },
  };
}

/** What one run holds, until it is released. */
interface Lease {
  statement: Statement;
  lingering: RunOptions["lingering"];
  stopped: Promise<StopOutcome> | null;
  /** The place the run holds of the source's. */
  slot: symbol | null;
}

class SnowflakeConnection implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #api: Api;
  /** What no answer may give back, and what every token starts with, which is one of them. */
  readonly secrets: Secrets;
  readonly tokenMark: string;
  /** Statements submitted and not yet over, the ones of Novi's own included. */
  readonly #running = new Set<Statement>();
  readonly #leases = new Set<Lease>();
  /**
   * The statements runs may have at once, one for each of the connections:
   * a run takes one with its first room (`RunControl.leased`) before it
   * sends anything, so it never waits for a connection while it holds
   * memory.
   */
  readonly #slots: ResourcePool<symbol>;
  /** The session as it was last seen, or is being asked for, and until when that holds (`#session`). */
  #seen: { version: Promise<string>; until: number } | null = null;
  #closed = false;

  constructor(settings: Settings, context: ConnectContext, options: SnowflakeOptions) {
    this.#settings = settings;
    this.#context = context;
    const { account, user, passphrase, role, warehouse, ca, size } = settings;
    const tokens = new Tokens(
      { account, user, key: readPrivateKey(settings.privateKey, passphrase) },
      options.now,
    );
    this.tokenMark = tokens.mark;
    this.secrets = new Secrets(tokens.mark, settings.privateKey, passphrase);
    const { host, port, plain } = addressOf(settings.host, options.origin);
    this.#slots = new ResourcePool<symbol>(size, {
      create: async () => Symbol("statement"),
      destroy: () => undefined,
    });
    this.#api = new Api(
      {
        host,
        port,
        plain,
        ca,
        size,
        tokens,
        named: { host, where: `${host}:${port}`, user, role, warehouse },
        secrets: this.secrets,
      },
      context,
    );
  }

  /** Maps a failure to a `NoviError`; what failed as this was closed says that. */
  #translate = (error: unknown, statement?: string): unknown =>
    this.#closed && !(error instanceof NoviError)
      ? closed()
      : this.#api.translate(error, statement);

  #submission(
    text: string,
    params: readonly SqlParam[],
    kinds: readonly ParamKind[],
    limitMs: number,
    parameters: Submission["parameters"],
  ): Submission {
    const { database, warehouse, role } = this.#settings;
    return {
      text,
      params,
      kinds,
      database,
      warehouse,
      role,
      limitMs,
      parameters: {
        ...this.#context.session.settings,
        ...TIME_FORMATS,
        // Text, as the API's reference gives it.
        multi_statement_count: "1",
        client_result_chunk_size: PARTITION_MB,
        ...parameters,
      },
    };
  }

  /**
   * Every row of a statement of Novi's own, by column name, each of
   * `columns` among them. It runs once the session was seen to be the one
   * the settings name, unless it may run in any (`anywhere`): the question
   * of which it is, and what a form lists before there are settings.
   */
  async rows(
    text: string,
    params: readonly SqlParam[],
    columns: readonly string[],
    options: { signal?: AbortSignal | undefined; limitMs?: number; anywhere?: true } = {},
  ): Promise<CatalogRow[]> {
    checkSession(this.#context.session);
    if (this.#closed) throw closed();
    const limitMs = options.limitMs ?? OWN_LIMIT_MS;
    const control = new RunControl({
      runId: "own",
      signal: options.signal ?? new AbortController().signal,
      timeoutMs: limitMs,
    });
    control.throwIfStopped();
    let statement: Statement | null = null;
    let read = false;
    try {
      if (options.anywhere !== true) await untilStopped(this.#session(), control);
      const sent = new Statement(
        this.#api,
        this.#submission(text, params, [], control.engineLimit(), { query_tag: "novi" }),
      );
      statement = sent;
      this.#running.add(sent);
      control.onStop(() => void sent.stop());
      const rows = await untilStopped(allRows(sent, columns), control);
      read = true;
      return rows;
    } catch (error) {
      if (control.reason === "timeout") {
        throw unavailable(
          "Snowflake did not answer in time. Try again: a warehouse that was suspended may take a moment to start.",
        );
      }
      throw control.settle(this.#translate(error, text));
    } finally {
      control.dispose();
      if (statement !== null) {
        if (!read) void statement.stop();
        this.#running.delete(statement);
      }
    }
  }

  /**
   * Snowflake's version, once a session has been seen to be the one the
   * settings name. The SQL API has no session that lasts: each statement
   * says the role, warehouse, and database it runs with, and the user's
   * parameters are read anew for it. So the session is checked before the
   * connection is used and again every `SESSION_MS`, once for all the runs
   * that wait for it.
   */
  #session(): Promise<string> {
    const now = performance.now();
    if (this.#seen === null || now >= this.#seen.until) {
      const asked = { version: this.#askSession(), until: now + SESSION_MS };
      this.#seen = asked;
      asked.version.catch(() => {
        // Asked again by whoever needs it next.
        if (this.#seen === asked) this.#seen = null;
      });
    }
    return this.#seen.version;
  }

  /** Asks who and where a statement runs as, and refuses any but what the settings name. */
  async #askSession(): Promise<string> {
    const { database, warehouse, role } = this.#settings;
    let row: CatalogRow | undefined;
    try {
      [row] = await this.rows(SESSION.text, [], SESSION.columns, { anywhere: true });
    } catch (error) {
      // A setting Snowflake refuses with the statement (a role or database that is not there).
      if (error instanceof NoviError && error.code === "query-failed" && error.details) {
        throw new NoviError(
          "datasource-unavailable",
          "Snowflake refused these settings. Check that the role, the warehouse, and the database exist, written as Snowflake shows them, and that the user has the role.",
          { details: error.details },
        );
      }
      throw error;
    }
    const who = role === undefined ? "this user" : `the role ${role}`;
    const check = (what: string, name: string | undefined, by: string) => {
      if (name === undefined || row?.[what] === name) return;
      throw unavailable(
        `There is no ${what} named ${name}, or ${by} may not use it. Write its name as Snowflake shows it, which is in capitals unless it was made in quotes.`,
      );
    };
    check("role", role, "this user");
    check("warehouse", warehouse, who);
    check("database", database, who);
    // Shown to people: only where it reads as a version (`10.15.100`), as a passphrase may too.
    this.secrets.check(row?.version ?? "");
    const version = /^\d{1,5}(?:\.\d{1,8}){1,3}$/.exec(row?.version ?? "")?.[0];
    return version === undefined ? "Snowflake" : `Snowflake ${version}`;
  }

  async test(): Promise<{ version: string }> {
    this.#seen = null;
    return { version: await this.#session() };
  }

  introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    return listTables(
      (text, params, columns) => this.rows(text, params, columns, { signal: options.signal }),
      this.#settings.database ?? "",
      (text) => this.secrets.check(text),
      options,
    );
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "Snowflake runs SQL statements only.");
    }
    const { text } = request;
    const params = request.params as SqlParam[];
    const kinds = Array.isArray(request.kinds) ? (request.kinds as ParamKind[]) : [];
    checkSession(this.#context.session);
    checkReads(checkStatement(text, { syntax: this.#context.syntax(SQL_LANGUAGE), reads: READS }));
    const label = runLabel(options.runId);
    const { maxRows } = options;
    const control = new RunControl(options);
    control.throwIfStopped();
    let slot: symbol;
    try {
      // A place of the source's with the run's first room, or neither: nothing is sent before both.
      slot = await control.leased(
        () => this.#slots.acquire(control),
        (unused) => this.#slots.release(unused, true),
      );
      try {
        await untilStopped(this.#session(), control);
      } catch (error) {
        this.#slots.release(slot, true);
        throw error;
      }
    } catch (error) {
      control.dispose();
      throw control.settle(this.#translate(error));
    }
    const statement = new Statement(
      this.#api,
      this.#submission(text, params, kinds, control.engineLimit(), {
        // Named in Snowflake's query history.
        query_tag: label,
        ...(maxRows === undefined ? {} : { rows_per_resultset: maxRows }),
      }),
    );
    const lease: Lease = { statement, lingering: options.lingering, stopped: null, slot };
    this.#leases.add(lease);
    this.#running.add(statement);
    control.onStop(() => {
      void this.#stop(lease);
    });
    const { room } = control;
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes, room);
    let result: Result;
    let columns: RunColumn[];
    let readers: ((value: unknown) => DriverValue)[];
    try {
      const opened = statement
        .run()
        .then((answer) => Result.open(statement, answer, maxRows, room));
      result = await untilStopped(opened, control);
      columns = result.description.columns.map((column) => {
        const databaseType = resultTypeName(column);
        return { name: column.name, databaseType, baseType: snowflakeBaseType(databaseType) };
      });
      readers = columns.map((column) => valueReader(column.databaseType));
    } catch (error) {
      control.dispose();
      this.#release(lease, false);
      throw control.settle(this.#translate(error, text));
    }
    let end: RunEnd | null = null;
    const source: BatchSource = {
      read: async () => {
        if (end !== null) return end;
        const batch: DriverValue[][] = [];
        meter.begin();
        while (batch.length < ROWS_PER_BATCH) {
          const row = await result.row(meter.rowLimit);
          if (row === null) {
            end = result.end ?? COMPLETE;
            break;
          }
          // A row past what the run may still read is not taken in.
          if (row === TOO_LONG) {
            end = cutBy("bytes");
            break;
          }
          // One its room could not take was dropped: the rows end with it.
          if (row === NO_ROOM) {
            const dropped: DriverValue[] = columns.map(() => null);
            droppedRow(dropped, result.dropped);
            batch.push(dropped);
            break;
          }
          const values = readers.map((read, index) => read(row[index]));
          batch.push(values);
          if (!meter.add(values)) break;
        }
        return batch.length > 0 ? control.counted(batch, meter.batchBytes) : (end ?? COMPLETE);
      },
      release: async (complete) => {
        result.destroy();
        this.#release(lease, complete);
      },
      translate: (error) =>
        error instanceof UnreadableValue
          ? new NoviError(
              "query-failed",
              `${error.message} Convert the column to text in the query.`,
            )
          : this.#translate(error, text),
    };
    return {
      columns,
      batches: new BatchStream(source, control, null),
      engineId: statement.handle,
      // A row read in part; a whole one is handed over in the batch it was read for.
      readAhead: () => ({ rows: 0, bytes: result.held }),
    };
  }

  /** Stops a run's statement, once: at Snowflake where it still runs, and the reading of its rows. */
  #stop(lease: Lease): Promise<StopOutcome> {
    if (lease.stopped === null) {
      lease.stopped = lease.statement.stop();
      lease.lingering?.(lease.stopped);
    }
    return lease.stopped;
  }

  /** Gives back what a run holds: its statement read to the end, or stopped. */
  #release(lease: Lease, complete: boolean): void {
    if (!complete) void this.#stop(lease);
    this.#leases.delete(lease);
    this.#running.delete(lease.statement);
    const { slot } = lease;
    lease.slot = null;
    if (slot !== null) this.#slots.release(slot, true);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    // Runs in flight end at once, and nothing new starts. What tells Snowflake to stop their
    // statements is answered, or given up, before the connections close.
    const running = [...this.#running];
    for (const lease of this.#leases) void this.#stop(lease);
    for (const statement of running) void statement.stop();
    this.#leases.clear();
    this.#running.clear();
    this.#slots.close();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(running.map((statement) => statement.settled())),
      new Promise((resolve) => {
        timer = setTimeout(resolve, CLOSING_MS);
      }),
    ]);
    clearTimeout(timer);
    this.#api.close();
  }
}

/**
 * Reads every row of a statement of Novi's own, by column name. What it
 * gives is whole: an answer without one of `columns`, one Snowflake says
 * holds only part of the rows, and one too large to hold are refused.
 */
async function allRows(statement: Statement, columns: readonly string[]): Promise<CatalogRow[]> {
  const result = await Result.open(statement, await statement.run());
  const names = result.description.columns.map((column) => column.name);
  const missing = columns.find((name) => !names.includes(name));
  if (missing !== undefined) {
    if (!names.includes(missing.toUpperCase())) throw unreadableAnswer();
    throw unavailable(
      "This user reads quoted names as if they had no quotes, so Novi could mistake one column for another. Ask a Snowflake administrator to set QUOTED_IDENTIFIERS_IGNORE_CASE to FALSE for the user.",
    );
  }
  const rows: CatalogRow[] = [];
  for (;;) {
    const row = await result.row(OWN_ROW_BYTES);
    if (row === null) {
      if (result.end?.complete === true) return rows;
      throw unavailable(
        "Snowflake answered with only part of what Novi asked its catalog for, so Novi used none of it. Try again.",
      );
    }
    if (row === TOO_LONG || row === NO_ROOM || result.given > OWN_ROWS_LENGTH) {
      throw unavailable(
        "Snowflake's catalog holds more in one answer than Novi reads. Shorten the comments of the largest tables, or let the role see fewer of them.",
      );
    }
    rows.push(
      Object.fromEntries(
        names.map((name, index) => {
          const value = row[index];
          return [name, typeof value === "string" ? value : null];
        }),
      ),
    );
  }
}

/** Where requests go: the account's host, or the origin a test names. */
function addressOf(
  host: string,
  origin: string | undefined,
): { host: string; port: number; plain: boolean } {
  if (origin === undefined) return { host, port: 443, plain: false };
  const url = new URL(origin);
  const plain = url.protocol === "http:";
  if (plain && !isLoopbackName(url.hostname)) {
    throw new Error("Snowflake is reached without encryption only on this machine.");
  }
  return { host: url.hostname, port: Number(url.port || (plain ? 80 : 443)), plain };
}

/** Refuses what the dialect may ask of a session that the SQL API gives no way to. */
function checkSession(session: SessionNeeds): void {
  const functions = session.functions ?? [];
  const settings = Object.keys(session.settings ?? {}).filter((name) => !SETTABLE.has(name));
  if (functions.length > 0 || settings.length > 0) {
    throw new NoviError(
      "unsupported",
      `Snowflake has no functions to register, and its SQL API does not set these (${[...functions, ...settings].join(", ")}).`,
    );
  }
}

/**
 * Refuses what the shared gate cannot know of Snowflake: statements joined
 * by its pipe (`SELECT … ->> INSERT …`), and text the two could read
 * differently, so that what one takes for a string or a comment the other
 * runs: `//`, and a dollar quote with a tag, which Snowflake does not have.
 */
function checkReads(statement: Lexed): void {
  const { tokens } = statement;
  tokens.forEach((token, index) => {
    if (token.kind === "punctuation" && token.text === "->>") {
      throw notReadOnly("A statement piped into another with ->>");
    }
    const after = tokens[index + 1];
    if (token.kind === "punctuation" && token.text === "/" && after?.text === "/") {
      throw new NoviError(
        "invalid-query",
        "Write a comment with -- or between /* and */: Novi does not read //.",
      );
    }
    if (token.kind === "string" && /^\$[^$]/.test(token.text)) {
      throw new NoviError(
        "invalid-query",
        "Snowflake has no strings between $tag$ and $tag$. Write the text between $$ and $$, or in single quotes.",
      );
    }
    checkEarlierResults(tokens, index);
  });
}

/**
 * Refuses a statement that names `RESULT_SCAN`. Snowflake keeps what every
 * statement gave for 24 hours and gives it to the user who ran it whatever
 * role they have now
 * (docs.snowflake.com/en/sql-reference/functions/result_scan), so the
 * function reads the answers of every data source that signs in as this
 * user. A first lock only: a view or a function someone made can call it
 * out of sight. What keeps two data sources apart is a user for each
 * ("Snowflake" in docs/running.md). A quoted name is a table's or a
 * column's unless it is called, and `IDENTIFIER(…)` calls what a value
 * names.
 */
function checkEarlierResults(tokens: readonly Token[], index: number): void {
  const token = tokens[index];
  const called = (at: number) => tokens[at]?.text === "(";
  if (
    (token?.kind === "word" && token.text === "RESULT_SCAN") ||
    (token?.kind === "name" && /^"result_scan"$/i.test(token.text) && called(index + 1))
  ) {
    throw new NoviError(
      "invalid-query",
      "RESULT_SCAN reads the results of earlier questions, other people's among them, and Novi cannot check that you may see those. Read the tables instead.",
    );
  }
  if (token?.kind === "word" && token.text === "IDENTIFIER" && called(index + 1)) {
    const depth = tokens[index + 1]?.depth;
    const end = tokens.findIndex(
      (each, at) => at > index + 1 && each.text === ")" && each.depth === depth,
    );
    if (end > 0 && called(end + 1)) {
      throw new NoviError(
        "invalid-query",
        "Novi cannot check a function named with IDENTIFIER(). Write the function's own name.",
      );
    }
  }
}
