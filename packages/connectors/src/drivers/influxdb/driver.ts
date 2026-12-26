import http from "node:http";
import https from "node:https";
import {
  type FormSpec,
  type FormValue,
  NoviError,
  type ParamKind,
  type SessionNeeds,
  SQL_LANGUAGE,
} from "@novi/core";
import { ByteMeter, droppedRow } from "../../batch-bytes.ts";
import {
  choiceSetting,
  integerSetting,
  requiredText,
  secretSetting,
  textSetting,
} from "../../config.ts";
import {
  databaseDetails,
  emptyStatement,
  errorField,
  invalidSetting,
  messageOf,
  multipleStatements,
  networkMessage,
  notReadOnly,
  queryFailed,
  resourcesExhausted,
  tlsMessage,
  unavailable,
} from "../../errors.ts";
import { checkedAgent } from "../../http-agent.ts";
import { Lines, NO_ROOM, TOO_LONG } from "../../lines.ts";
import { timeOfKeys } from "../../main-time.ts";
import { MESSAGE_BYTES, readMessage } from "../../message.ts";
import { ResourcePool } from "../../pool.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  cutBy,
  RunControl,
  runLabel,
  unconfirmed,
  untilStopped,
  waitedOut,
} from "../../run-control.ts";
import { checkStatement } from "../../statement-gate.ts";
import {
  type ConnectContext,
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type DriverValue,
  type IntrospectedTable,
  type IntrospectOptions,
  type RunColumn,
  type RunEnd,
  type RunHandle,
  type RunOptions,
  type RunRequest,
  type SqlParam,
  type StopOutcome,
} from "../../types.ts";
import {
  exactNumbers,
  influxdbBaseType,
  influxdbTemporalStorage,
  isTag,
  type PlanColumn,
  planSchema,
  rawNumber,
  valueReader,
} from "./types.ts";

/**
 * InfluxDB 3 (Core and Enterprise) over its HTTP query API, with no client
 * library. Each run is one statement in its own request, SQL to
 * `/api/v3/query_sql` and InfluxQL to `/api/v3/query_influxql`, its values
 * in the request's JSON body as the statement's `$n` parameters, and its
 * rows read as JSON lines as they stream: one object a row, named by
 * column, missing values left out. The lines carry no types, so the
 * statement is planned without running first (SQL's `DESCRIBE`, InfluxQL's
 * `EXPLAIN VERBOSE`), and each value is read by its column's Arrow type,
 * numbers as the text the server wrote.
 *
 * InfluxDB has no time limit for a statement and no way to stop one but
 * closing its request, which it notices and stops the work on; it cannot
 * say whether it did (`capabilities.cancellation`, and the stops below).
 */

const ROWS_PER_BATCH = 2000;
/** The longest line of a statement of Novi's own (the catalog, the version) the driver reads. */
const OWN_LINE_BYTES = 16 * 1024 * 1024;
/** A pooled connection unused this long is closed, before the server's own idle limit. */
const IDLE_SOCKET_MS = 2500;
/** The time limit for reading the catalog and testing the connection. */
const OWN_TIMEOUT_MS = 60_000;
const PAGE_SIZE = 100;

const TLS_MODES = ["verify", "require", "disable"] as const;
type TlsMode = (typeof TLS_MODES)[number];

/**
 * Statements a run may be: the ones `DESCRIBE` describes, which are the
 * ones that only read. The query API refuses writes and changes to the
 * schema or settings whatever the token may do.
 */
const READS = new Set(["SELECT", "WITH", "VALUES"]);

/**
 * InfluxQL statements a run may be: the ones that read. The InfluxQL API
 * runs no others (it answers that writes, deletes, and changes to the
 * schema are not implemented), and takes one statement a request.
 */
const INFLUXQL_READS = new Set(["SELECT", "SHOW"]);

/** What InfluxDB 3 answers of InfluxQL's `SHOW` statements, as people name them. */
const ANSWERED_SHOWS =
  "SHOW MEASUREMENTS, SHOW FIELD KEYS, SHOW TAG KEYS, SHOW TAG VALUES, and SHOW RETENTION POLICIES";

/** A column of a `SHOW` statement's answer: text, or true or false. */
const shown = (name: string, type: "Utf8" | "Boolean" = "Utf8"): PlanColumn => ({ name, type });

/**
 * Each class of InfluxQL's `SHOW` statements (its reference), by its words
 * after `SHOW`, and what Novi does with it on InfluxDB 3: the columns of
 * its answer, as the answer names and types them (the plan of `SHOW
 * RETENTION POLICIES` names others), or why it is refused before it is
 * sent. InfluxDB 3 answers five; it refuses the others as it parses them.
 * Longer classes come before those they begin with.
 */
const SHOW_STATEMENTS: readonly {
  words: readonly string[];
  columns?: readonly PlanColumn[];
  refusal?: string;
}[] = [
  { words: ["TAG", "VALUES", "EXACT", "CARDINALITY"] },
  { words: ["TAG", "VALUES", "CARDINALITY"] },
  { words: ["MEASUREMENTS"], columns: [shown("iox::measurement"), shown("name")] },
  {
    words: ["FIELD", "KEYS"],
    columns: [shown("iox::measurement"), shown("fieldKey"), shown("fieldType")],
  },
  { words: ["TAG", "KEYS"], columns: [shown("iox::measurement"), shown("tagKey")] },
  // A key without a value in the time asked (the last day, unless the statement says) has none.
  {
    words: ["TAG", "VALUES"],
    columns: [shown("iox::measurement"), shown("key"), shown("value")],
  },
  {
    words: ["RETENTION", "POLICIES"],
    columns: [shown("iox::database"), shown("name"), shown("duration")],
  },
  {
    words: ["DATABASES"],
    refusal:
      "A data source reads one database, so Novi does not run SHOW DATABASES, which lists the server's others. Its own measurements are listed by SHOW MEASUREMENTS.",
  },
  { words: ["CONTINUOUS", "QUERIES"] },
  { words: ["DIAGNOSTICS"] },
  { words: ["FIELD", "KEY", "EXACT", "CARDINALITY"] },
  { words: ["FIELD", "KEY", "CARDINALITY"] },
  { words: ["GRANTS"] },
  { words: ["MEASUREMENT", "EXACT", "CARDINALITY"] },
  { words: ["MEASUREMENT", "CARDINALITY"] },
  { words: ["QUERIES"] },
  { words: ["SERIES", "EXACT", "CARDINALITY"] },
  { words: ["SERIES", "CARDINALITY"] },
  { words: ["SERIES"] },
  { words: ["SHARD", "GROUPS"] },
  { words: ["SHARDS"] },
  { words: ["STATS"] },
  { words: ["SUBSCRIPTIONS"] },
  { words: ["TAG", "KEY", "EXACT", "CARDINALITY"] },
  { words: ["TAG", "KEY", "CARDINALITY"] },
  { words: ["USERS"] },
];

/**
 * The columns of an InfluxQL `SHOW` statement's answer (`SHOW_STATEMENTS`);
 * undefined for any other statement. One InfluxDB 3 does not answer, or
 * Novi does not run, is refused in words of its own.
 */
function showColumns(text: string): readonly PlanColumn[] | undefined {
  const words = influxqlWords(text, 5) ?? [];
  if (words[0] !== "SHOW") return undefined;
  const after = words.slice(1);
  const found = SHOW_STATEMENTS.find((each) =>
    each.words.every((word, index) => after[index] === word),
  );
  if (found?.columns !== undefined) return found.columns;
  const named = found === undefined ? "This SHOW statement" : `SHOW ${found.words.join(" ")}`;
  throw new NoviError(
    "unsupported",
    found?.refusal ??
      `InfluxDB 3 answers ${ANSWERED_SHOWS}, and no other: ${named} is not one of them.`,
  );
}

/** The languages a run may be in, by `RunRequest.kind`, and where each is sent. */
const LANGUAGES = {
  sql: "/api/v3/query_sql",
  influxql: "/api/v3/query_influxql",
} as const;
type Language = keyof typeof LANGUAGES;
const isLanguage = (kind: string): kind is Language => Object.hasOwn(LANGUAGES, kind);

/**
 * The database that holds the server's own catalog: its `system.tables`
 * says of each table whether it was deleted (`deleted`). A deleted table is
 * listed by `information_schema` renamed to its name and the time of its
 * deletion (`cpu-20261210T044821`) until it is removed for good, and the
 * planner no longer finds it; a table may be named so by its writer too.
 */
const CATALOG_DATABASE = "_internal";

/** Why a stopped statement cannot be confirmed to have ended. */
const NO_CONFIRMATION =
  "InfluxDB cannot say whether a statement stopped and has no time limit of its own: it stops a statement when it finds its request closed. Novi held the run's place until the run's own time limit had passed.";

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "host",
          kind: "text",
          label: "Host",
          placeholder: "influxdb.example.com",
          required: true,
        },
        {
          key: "port",
          kind: "number",
          label: "Port",
          min: 1,
          max: 65_535,
          integer: true,
          default: 8181,
        },
        {
          key: "database",
          kind: "text",
          label: "Database",
          placeholder: "sensors",
          required: true,
        },
        { key: "token", kind: "secret", label: "Token", required: true },
      ],
    },
    {
      controls: [
        {
          key: "tls",
          kind: "choice",
          label: "Encryption (TLS)",
          options: [
            { value: "verify", label: "Encrypted and verified" },
            { value: "require", label: "Encrypted, certificate not checked" },
            { value: "disable", label: "Off (trusted networks only)" },
          ],
          default: "verify",
        },
        {
          key: "caCertificate",
          kind: "secret",
          multiline: true,
          label: "CA certificate (PEM)",
          visibleWhen: { key: "tls", in: ["verify"] },
          advanced: true,
        },
      ],
    },
    {
      controls: [
        {
          key: "maxConnections",
          kind: "number",
          label: "Connections at most",
          min: 1,
          max: 50,
          integer: true,
          default: 5,
          advanced: true,
        },
      ],
    },
  ],
};

interface Settings {
  host: string;
  port: number;
  database: string;
  token: string;
  tls: TlsMode;
  ca: string | undefined;
  size: number;
}

function readSettings(config: FormValue): Settings {
  const token = secretSetting(config, "token");
  if (token === undefined) throw invalidSetting("Enter the token Novi reads the database with.");
  return {
    host: requiredText(config, "host", "Enter the host of the InfluxDB server."),
    port: integerSetting(config, "port", 8181, { min: 1, max: 65_535, label: "The port" }),
    database: requiredText(config, "database", "Enter the database Novi reads."),
    token,
    tls: choiceSetting(config, "tls", TLS_MODES, "verify"),
    ca: textSetting(config, "caCertificate"),
    size: integerSetting(config, "maxConnections", 5, {
      min: 1,
      max: 50,
      label: "Connections at most",
    }),
  };
}

/** InfluxDB 3, over its HTTP query API. */
export function influxdbDriver(): Driver {
  return {
    id: "influxdb",
    displayName: "InfluxDB",
    experimental: false,
    form: FORM,
    // A server, which every server of an installation shares.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: false,
      foreignKeys: false,
      // Closing the request stops the statement once the server notices;
      // nothing confirms it did.
      cancellation: "disconnect",
      // The query API plans reads only: it refuses inserts, `COPY`, tables
      // made or dropped, and settings, whatever the token may do.
      readOnly: "statement",
      binds: true,
      // InfluxDB has no limit of its own on a statement's time, rows, bytes,
      // or what it reads: Novi's own measure is the only one.
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
      // Tables are listed by name a page at a time, after the last name read
      // (`introspect`), each page's columns and files asked for by its names.
      resumesListing: true,
    },
    async connect(config, context) {
      return new InfluxdbConnection(readSettings(config), context);
    },
  };
}

/** A response the server refused, with its status and the error it wrote. */
class ServerError extends Error {
  readonly status: number;
  /** The bytes of the whole body, where the message is only its head. */
  readonly bytes: number | undefined;
  constructor(status: number, message: string, bytes?: number) {
    super(message);
    this.status = status;
    this.bytes = bytes;
  }
}

/** What one run holds: its requests, and how far it got. */
interface Lease {
  /** Aborts the run's requests, which closes their connections. */
  controller: AbortController;
  /** Whether the statement itself was sent (not only described). */
  sent: boolean;
  /** Whether the statement ended: every line read, or its refusal answered. */
  complete: boolean;
  /** The run's own time limit with its margin, the bound an unconfirmed stop is held to (epoch milliseconds). */
  deadline: number;
  lingering: RunOptions["lingering"];
  /** How the stop ended, once one was sent. */
  stopped: Promise<StopOutcome> | null;
  /** The request the run holds of the source's, until it is released. */
  slot: symbol | null;
}

/** A row as the server writes it: values by column name, numbers kept as their text. */
type Row = Record<string, unknown>;

class InfluxdbConnection implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #agent: http.Agent;
  readonly #where: string;
  readonly #leases = new Set<Lease>();
  /**
   * The requests statements may have at once, one for each of the agent's
   * connections: a run takes one with its first room (`RunControl.leased`)
   * before it sends anything, so it never waits inside the agent for a
   * connection while it holds memory.
   */
  readonly #slots: ResourcePool<symbol>;
  #closed = false;
  /**
   * The host checked once, before the first request: a socket checks a
   * name again as it connects, but connects to an address without a lookup.
   */
  #checked: Promise<void> | undefined;

  constructor(settings: Settings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
    this.#where = `${settings.host}:${settings.port}`;
    this.#slots = new ResourcePool<symbol>(settings.size, {
      create: async () => Symbol("request"),
      destroy: () => undefined,
    });
    this.#agent = checkedAgent(
      {
        port: settings.port,
        tls: settings.tls,
        ca: settings.ca,
        size: settings.size,
        idleMs: IDLE_SOCKET_MS,
      },
      context,
    );
  }

  /** Maps a failure to a `NoviError` a person can act on, with the token removed. */
  #translate = (error: unknown): unknown => {
    if (error instanceof NoviError) return error;
    // A request in flight when the connection was closed.
    if (this.#closed) return unavailable("This connection to InfluxDB was closed.");
    const secrets = [this.#settings.token];
    if (error instanceof ServerError) return serverFailure(error, this.#settings, secrets);
    const network = networkMessage(error, this.#where);
    if (network !== undefined) return unavailable(network);
    const tls = tlsMessage(error);
    if (tls !== undefined) return unavailable(tls);
    const message = messageOf(error);
    if (/wrong version number|EPROTO|packet length too long/i.test(message)) {
      return unavailable(
        "The server did not answer over TLS. Check the port and the encryption setting: InfluxDB serves plain HTTP unless it was started with a certificate.",
      );
    }
    if (/aborted|socket hang up|ECONNRESET/i.test(message)) return endedEarly();
    return unavailable(`Novi could not use InfluxDB: ${message}`, secrets);
  };

  /**
   * Sends a request and resolves with its response once its headers
   * arrived with status 200; a refusal rejects with the server's error.
   * Aborting `signal` closes the request's connection.
   */
  async #request(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<http.IncomingMessage> {
    if (this.#closed) throw unavailable("This connection to InfluxDB was closed.");
    this.#checked ??= this.#context
      .resolveHost(this.#settings.host, this.#settings.port)
      .then(() => undefined);
    await this.#checked;
    const settings = this.#settings;
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    const send = settings.tls === "disable" ? http.request : https.request;
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      if (signal.aborted) {
        reject(aborted());
        return;
      }
      const request = send({
        host: settings.host,
        port: settings.port,
        method,
        path,
        agent: this.#agent,
        headers: {
          Authorization: `Bearer ${settings.token}`,
          ...(payload === undefined
            ? {}
            : { "Content-Type": "application/json", "Content-Length": payload.length }),
        },
      });
      // Aborting closes the request until its answer arrives, then the
      // answer, whose connection is closed only if it has not all arrived:
      // one that has is back in the pool, and may carry another request.
      let answer: http.IncomingMessage | undefined;
      const abort = () => (answer === undefined ? request.destroy(aborted()) : answer.destroy());
      signal.addEventListener("abort", abort, { once: true });
      request.once("close", () => signal.removeEventListener("abort", abort));
      request.once("response", (response: http.IncomingMessage) => {
        answer = response;
        // Its reader sees an error as it reads; a response nobody reads any
        // more must not end the process when it is closed.
        response.on("error", () => undefined);
        resolve(response);
      });
      request.on("error", reject);
      request.end(payload);
    });
    if (response.statusCode === 200) return response;
    const refused = await readError(response);
    throw new ServerError(response.statusCode ?? 0, refused.text, refused.bytes);
  }

  /**
   * The query API's request for `text` in `language` (SQL unless said)
   * with `params` by name, its rows as JSON lines.
   */
  #query(
    text: string,
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    language: Language = "sql",
    database: string = this.#settings.database,
  ) {
    return this.#request(
      "POST",
      LANGUAGES[language],
      { db: database, q: text, params, format: "jsonl" },
      signal,
    );
  }

  /**
   * Every row of a statement of Novi's own (the catalog, the connection
   * test), in the data source's database unless another is named.
   */
  async #rows(
    text: string,
    params: readonly SqlParam[] = [],
    signal?: AbortSignal,
    database?: string,
  ): Promise<Row[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OWN_TIMEOUT_MS);
    timer.unref();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await this.#query(
        text,
        sentParams(params, [], "sql"),
        controller.signal,
        "sql",
        database,
      );
      return await readAll(response);
    } catch (error) {
      if (signal?.aborted) {
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      }
      if (controller.signal.aborted) throw noAnswer();
      throw this.#translate(error);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async test(): Promise<{ version: string }> {
    checkSession(this.#context.session);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OWN_TIMEOUT_MS);
    timer.unref();
    let about: Row;
    try {
      const response = await this.#request("GET", "/ping", undefined, controller.signal);
      about = await readJson(response);
    } catch (error) {
      if (controller.signal.aborted) throw noAnswer();
      throw this.#translate(error);
    } finally {
      clearTimeout(timer);
    }
    const product = typeof about.product_name === "string" ? about.product_name : "";
    const version = typeof about.version === "string" ? about.version : "";
    if (!/^InfluxDB 3\b/.test(product) || !/^3\./.test(version)) {
      throw unavailable(
        `This server runs ${product || "InfluxDB"} ${version || "of an unknown version"}; Novi reads InfluxDB 3 here. InfluxDB 1 and 2 are not supported yet.`,
      );
    }
    // The token may read the database, and the database is there.
    await this.#rows("SELECT 1 AS one");
    return { version: `${product} ${version}` };
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    // InfluxDB has no schemas: every table is listed, whatever is asked for,
    // by name, from after the one given (the names compare as the listing
    // sorts them, so one dropped since still marks where to go on).
    let after = options.after?.name ?? "";
    const deleted = await this.#deletedTables(options.signal);
    while (true) {
      if (options.signal?.aborted) {
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      }
      const names = await this.#rows(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'iox' AND table_name > $1
         ORDER BY table_name
         LIMIT ${PAGE_SIZE}`,
        [after],
        options.signal,
      );
      if (names.length === 0) return;
      const page = await this.#describeTables(
        names.map((row) => String(row.table_name)).filter((name) => !deleted?.has(name)),
        options.signal,
      );
      if (page.length > 0) yield page;
      const last = names[names.length - 1];
      if (names.length < PAGE_SIZE || last === undefined) return;
      after = String(last.table_name);
    }
  }

  /**
   * The names of this database's tables the server's catalog marks deleted
   * (`CATALOG_DATABASE`). Undefined where it does not say: a token for this
   * database alone may not read the catalog, and then every table listed is
   * listed, a deleted one among them, which a question then cannot find.
   */
  async #deletedTables(signal: AbortSignal | undefined): Promise<ReadonlySet<string> | undefined> {
    try {
      const rows = await this.#rows(
        "SELECT table_name FROM system.tables WHERE database_name = $1 AND deleted",
        [this.#settings.database],
        signal,
        CATALOG_DATABASE,
      );
      return new Set(rows.map((row) => String(row.table_name)));
    } catch (error) {
      if (signal?.aborted) throw error;
      // Refused, or not answered: the listing that follows meets a server that does not answer.
      return undefined;
    }
  }

  /** The tables named, with their columns and keys, in order of name. */
  async #describeTables(
    listed: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<IntrospectedTable[]> {
    if (listed.length === 0) return [];
    const placeholders = listed.map((_, index) => `$${index + 1}`).join(", ");
    const columns = await this.#rows(
      `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'iox' AND table_name IN (${placeholders})
       ORDER BY table_name, ordinal_position`,
      listed,
      signal,
    );
    const estimates = await this.#rowEstimates(listed, placeholders, signal);
    const byName = new Map<string, IntrospectedTable>();
    for (const name of listed) {
      byName.set(name, {
        schema: null,
        name,
        kind: "table",
        description: null,
        rowEstimate: estimates.get(name) ?? null,
        columns: [],
        foreignKeys: [],
        partitionKey: [],
        sortKey: [],
        mainTime: null,
      });
    }
    for (const row of columns) {
      const table = byName.get(String(row.table_name));
      if (table === undefined) continue;
      const type = String(row.data_type);
      table.columns.push({
        name: String(row.column_name),
        databaseType: type,
        baseType: influxdbBaseType(type),
        temporalStorage: influxdbTemporalStorage(type),
        nullable: row.is_nullable !== "NO",
        primaryKey: false,
        declaredPrimaryKey: false,
        position: table.columns.length,
        description: null,
      });
    }
    for (const table of byName.values()) {
      const hasTime = table.columns.some((column) => column.name === "time");
      // Files are partitioned by time, and each is sorted by its tags and then time.
      table.partitionKey = hasTime ? ["time"] : [];
      table.sortKey = [
        ...table.columns
          .filter((column) => isTag(column.databaseType))
          .map((column) => column.name),
        ...(hasTime ? ["time"] : []),
      ];
      table.mainTime = timeOfKeys(table.columns, table.partitionKey);
    }
    return [...byName.values()];
  }

  /**
   * The rows InfluxDB has written to files for each table, from its list of
   * files, which counts them without reading them. Rows still in its write
   * buffer are not counted. Empty where the server does not keep the list.
   */
  async #rowEstimates(
    names: readonly string[],
    placeholders: string,
    signal: AbortSignal | undefined,
  ): Promise<Map<string, number>> {
    try {
      const rows = await this.#rows(
        `SELECT table_name, CAST(SUM(row_count) AS VARCHAR) AS row_count
         FROM system.parquet_files
         WHERE table_name IN (${placeholders})
         GROUP BY table_name`,
        names,
        signal,
      );
      const estimates = new Map<string, number>();
      for (const row of rows) {
        const count = Number(row.row_count);
        if (Number.isFinite(count)) estimates.set(String(row.table_name), count);
      }
      return estimates;
    } catch (error) {
      if (signal?.aborted) throw error;
      return new Map();
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    const language = request.kind;
    if (
      !isLanguage(language) ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "InfluxDB runs SQL and InfluxQL statements only.");
    }
    checkSession(this.#context.session);
    const kinds = Array.isArray(request.kinds) ? (request.kinds as ParamKind[]) : [];
    const params = sentParams(request.params as SqlParam[], kinds, language);
    if (language === SQL_LANGUAGE) {
      checkStatement(request.text, { syntax: this.#context.syntax(language), reads: READS });
    } else checkInfluxql(request.text);
    // A SHOW statement's columns are its answer's, which its plan may not say.
    const answered = language === "influxql" ? showColumns(request.text) : undefined;
    const label = runLabel(options.runId);
    // The run's label leads the statement, so the server's list of queries names it.
    const text = `/* ${label} */ ${request.text}`;
    const control = new RunControl(options);
    control.throwIfStopped();
    let slot: symbol;
    try {
      // A request of the source's with the run's first room, or neither: nothing is sent before both.
      slot = await control.leased(
        () => this.#slots.acquire(control),
        (unused) => this.#slots.release(unused, true),
      );
    } catch (error) {
      control.dispose();
      throw control.settle(this.#translate(error));
    }
    const lease: Lease = {
      controller: new AbortController(),
      sent: false,
      complete: false,
      deadline: Date.now() + control.engineLimit(),
      lingering: options.lingering,
      stopped: null,
      slot,
    };
    this.#leases.add(lease);
    control.onStop(() => {
      void this.#stop(lease);
    });
    // Each row is counted in the run's room as it is read.
    const { room } = control;
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes, room);
    let lines: Lines;
    let response: http.IncomingMessage;
    let columns: RunColumn[];
    let readers: ((value: unknown) => DriverValue)[];
    try {
      const described =
        answered !== undefined
          ? answered
          : await untilStopped(
              language === "sql"
                ? this.#describe(text, params, lease)
                : this.#explain(text, params, lease),
              control,
            );
      columns = described.map((column) => ({
        name: column.name,
        databaseType: column.type,
        baseType: influxdbBaseType(column.type),
      }));
      if (language === SQL_LANGUAGE && request.describeOnly === true) {
        lease.complete = true;
        control.dispose();
        this.#release(lease);
        return {
          columns,
          batches: {
            [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: COMPLETE }) }),
          },
          engineId: label,
          readAhead: () => ({ rows: 0, bytes: 0 }),
        };
      }
      // A description has no named rows. Preserve repeats for the binder,
      // including ones the outer projection never reads.
      if (language === SQL_LANGUAGE) uniqueColumns(described);
      readers = described.map((column) => valueReader(column.type));
      lease.sent = true;
      response = await untilStopped(
        this.#query(text, params, lease.controller.signal, language),
        control,
      );
      lines = new Lines(response, room);
    } catch (error) {
      control.dispose();
      // Refused by the server's answer: the statement ended, and holds no place.
      if (error instanceof ServerError) lease.complete = true;
      this.#release(lease);
      throw control.settle(this.#translate(error));
    }
    const names = columns.map((column) => column.name);
    const known = new Set(names);
    let end: RunEnd | null = null;
    const source: BatchSource = {
      read: async () => {
        if (end !== null) return end;
        const batch: DriverValue[][] = [];
        meter.begin();
        while (batch.length < ROWS_PER_BATCH) {
          let line: string | null | typeof TOO_LONG | typeof NO_ROOM;
          try {
            line = await lines.line(meter.rowLimit);
          } catch (error) {
            if (lines.refused) throw error;
            // The server ends a response without its last chunk when the
            // statement fails while it streams; the error is only in its log.
            throw endedEarly();
          }
          if (line === null) {
            if (!response.complete) throw endedEarly();
            lease.complete = true;
            end = COMPLETE;
            break;
          }
          // A row past what the run may still read is not taken in.
          if (line === TOO_LONG) {
            end = cutBy("bytes");
            break;
          }
          // One its room could not take was dropped: the rows end with it.
          if (line === NO_ROOM) {
            const dropped: DriverValue[] = names.map(() => null);
            droppedRow(dropped, lines.dropped);
            batch.push(dropped);
            break;
          }
          if (line === "") continue;
          const row = parseRow(line);
          // A name the plan did not give would be read as missing values.
          for (const name in row) {
            if (!known.has(name)) throw answered ? unknownShownColumn(name) : unknownColumn();
          }
          const values = names.map((name, index) =>
            (readers[index] as (value: unknown) => DriverValue)(row[name]),
          );
          batch.push(values);
          if (!meter.add(values)) break;
        }
        return batch.length > 0 ? control.counted(batch, meter.batchBytes) : (end ?? COMPLETE);
      },
      release: async () => this.#release(lease),
      translate: this.#translate,
    };
    return {
      columns,
      batches: new BatchStream(source, control, null),
      engineId: label,
      // A line read in part; a whole one is a row, handed over in the batch it was read for.
      readAhead: () => ({ rows: 0, bytes: lines.held }),
    };
  }

  /**
   * The statement's columns, by planning it without running it
   * (`DESCRIBE`). Keep duplicates until a run needs to read the rows.
   */
  async #describe(
    text: string,
    params: Readonly<Record<string, unknown>>,
    lease: Lease,
  ): Promise<PlanColumn[]> {
    const response = await this.#query(`DESCRIBE ${text}`, params, lease.controller.signal);
    const rows = await readAll(response);
    return rows.map((row) => ({ name: String(row.column_name), type: String(row.data_type) }));
  }

  /**
   * An InfluxQL statement's columns, from its plan (`EXPLAIN VERBOSE`
   * plans it without running it): InfluxQL has no `DESCRIBE`, and only
   * the plan's schema says what each column's type is.
   */
  async #explain(
    text: string,
    params: Readonly<Record<string, unknown>>,
    lease: Lease,
  ): Promise<PlanColumn[]> {
    const response = await this.#query(
      `EXPLAIN VERBOSE ${text}`,
      params,
      lease.controller.signal,
      "influxql",
    );
    const rows = await readAll(response);
    const plan = rows.find((row) => row.plan_type === "physical_plan_with_schema")?.plan;
    if (typeof plan !== "string") {
      throw new NoviError(
        "unsupported",
        "This version of InfluxDB does not say what an InfluxQL query's columns are, so Novi cannot read its results. Write the question in SQL.",
      );
    }
    const columns = planSchema(plan);
    if (columns === undefined) {
      throw new NoviError(
        "unsupported",
        "InfluxDB's plan of this query does not say its columns in a form Novi reads, so Novi cannot read its results. Check InfluxDB's version.",
      );
    }
    return uniqueColumns(columns);
  }

  /**
   * Stops a run's statement, once: its request is closed at once, which
   * InfluxDB notices and stops the statement on. It cannot confirm it did,
   * and has no time limit of its own, so a statement that was sent is
   * accounted for until the run's own time limit has passed; one that was
   * only described never ran.
   */
  #stop(lease: Lease): Promise<StopOutcome> {
    if (lease.stopped === null) {
      lease.controller.abort();
      lease.stopped = lease.sent
        ? waitedOut(lease.deadline, unconfirmed(NO_CONFIRMATION))
        : Promise.resolve(CONFIRMED);
      lease.lingering?.(lease.stopped);
    }
    return lease.stopped;
  }

  /** Gives back what a run holds: its request read to the end, or stopped. */
  #release(lease: Lease): void {
    if (!lease.complete) void this.#stop(lease);
    this.#leases.delete(lease);
    const { slot } = lease;
    lease.slot = null;
    if (slot !== null) this.#slots.release(slot, true);
  }

  async close(): Promise<void> {
    // Runs in flight end at once: their requests are closed, and nothing new starts.
    for (const lease of this.#leases) void this.#stop(lease);
    this.#leases.clear();
    this.#closed = true;
    this.#slots.close();
    this.#agent.destroy();
  }
}

/**
 * The run's values as the API takes them: an object keyed by each `$n`'s
 * number. InfluxQL's whole numbers past 2^53 arrive as their digits
 * (`kinds` says so) and are sent as JSON numbers, which InfluxDB reads as
 * 64-bit integers; SQL's are cast from text by the statement itself.
 */
function sentParams(
  params: readonly SqlParam[],
  kinds: readonly ParamKind[],
  language: Language,
): Record<string, unknown> {
  const named: Record<string, unknown> = {};
  params.forEach((value, index) => {
    const exact = language === "influxql" && kinds[index] === "exact" && typeof value === "string";
    named[String(index + 1)] = exact ? rawNumber(value) : value;
  });
  return named;
}

/**
 * Refuses InfluxQL that does not start with a statement that reads. Its
 * text is not split here: the server takes one statement a request, and
 * says so of more.
 */
function checkInfluxql(text: string): void {
  const words = influxqlWords(text, 1);
  if (words === undefined) {
    throw new NoviError(
      "invalid-query",
      "A comment in this query is not closed. Close it and run the query again.",
    );
  }
  const keyword = words[0];
  if (keyword === undefined) throw emptyStatement();
  if (!INFLUXQL_READS.has(keyword)) throw notReadOnly(`This ${keyword} statement`);
}

/**
 * The first `count` words of InfluxQL text, upper-cased, each after space
 * and comments: fewer where the text has fewer (none for text of space and
 * comments alone), undefined when a comment is not closed. A word is
 * letters; what is not ends the list (an empty word where text follows).
 */
function influxqlWords(text: string, count: number): string[] | undefined {
  const words: string[] = [];
  let at = 0;
  while (words.length < count) {
    for (;;) {
      while (at < text.length && /\s/.test(text[at] as string)) at += 1;
      if (text.startsWith("--", at)) {
        const end = text.indexOf("\n", at);
        if (end === -1) return words;
        at = end + 1;
      } else if (text.startsWith("/*", at)) {
        const end = text.indexOf("*/", at + 2);
        if (end === -1) return undefined;
        at = end + 2;
      } else break;
    }
    if (at >= text.length) return words;
    const word = /[A-Za-z]+/y;
    word.lastIndex = at;
    const found = word.exec(text);
    if (found === null) return [...words, ""];
    words.push(found[0].toUpperCase());
    at = word.lastIndex;
  }
  return words;
}

/** Refuses two columns of one name: rows arrive named by column, so they could not be told apart. */
function uniqueColumns<T extends readonly PlanColumn[]>(columns: T): T {
  const seen = new Set<string>();
  for (const column of columns) {
    if (seen.has(column.name)) {
      throw new NoviError(
        "invalid-query",
        `Two columns of this query are named "${column.name}". Give each column a name of its own (… AS another_name): InfluxDB sends rows by column name.`,
      );
    }
    seen.add(column.name);
  }
  return columns;
}

/** Refuses what the dialect may ask of a session: InfluxDB takes no settings and no functions. */
function checkSession(session: SessionNeeds): void {
  const functions = session.functions ?? [];
  const settings = Object.keys(session.settings ?? {});
  if (functions.length > 0 || settings.length > 0) {
    throw new NoviError(
      "unsupported",
      `InfluxDB has no functions to register or settings to send (${[...functions, ...settings].join(", ")}).`,
    );
  }
}

/** The error a request ends with when its run or its own time limit stops it. */
function aborted(): Error {
  return Object.assign(new Error("The request was aborted."), { name: "AbortError" });
}

/** The error for a statement of Novi's own the server did not answer in time. */
function noAnswer(): NoviError {
  return unavailable(
    "InfluxDB did not answer within a minute. Check the host and port, and that the server is running.",
  );
}

/** The refusal of a row with a column the statement's plan did not name. */
function unknownColumn(): NoviError {
  return new NoviError(
    "invalid-query",
    "Novi cannot tell this query's columns apart: InfluxDB writes their names in its plan as they are, and one of them holds a colon followed by a type and a comma. Give that column a plain name (… AS another_name).",
  );
}

/** The refusal of a row of a `SHOW` statement's answer with a column its class does not have. */
function unknownShownColumn(name: string): NoviError {
  return new NoviError(
    "query-failed",
    `InfluxDB answered this SHOW statement with a column Novi does not know it to have ("${name}"), so Novi cannot read its answer. Check that the server runs InfluxDB 3 Core or Enterprise.`,
  );
}

/** The error that ends rows the server stopped sending before their end. */
function endedEarly(): NoviError {
  return new NoviError(
    "query-failed",
    "InfluxDB stopped sending this result before its end: the query failed as it ran. Try again; if it fails again, InfluxDB's log says why.",
  );
}

/** A line of JSON as a row. */
function parseRow(line: string): Row {
  let row: unknown;
  try {
    row = exactNumbers(line);
  } catch {
    throw unreadable();
  }
  if (typeof row !== "object" || row === null || Array.isArray(row)) throw unreadable();
  return row as Row;
}

const unreadable = () =>
  new NoviError("query-failed", "InfluxDB sent a result Novi cannot read. Check its version.");

/** Every row of a response, each line at most `OWN_LINE_BYTES`. */
async function readAll(response: http.IncomingMessage): Promise<Row[]> {
  const lines = new Lines(response);
  const rows: Row[] = [];
  for (;;) {
    const line = await lines.line(OWN_LINE_BYTES);
    if (line === null) break;
    if (line === TOO_LONG || line === NO_ROOM)
      throw unavailable("InfluxDB's catalog holds an entry too large to read.");
    if (line !== "") rows.push(parseRow(line));
  }
  if (!response.complete) throw endedEarly();
  return rows;
}

/** A response's body as one JSON object, at most `OWN_LINE_BYTES`. */
async function readJson(response: http.IncomingMessage): Promise<Row> {
  const text = await readText(response, OWN_LINE_BYTES);
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Row;
  } catch {
    // Not JSON: refused below.
  }
  throw unavailable("The server did not answer as InfluxDB 3 does. Check the host and port.");
}

/** At most `limit` bytes of a response's body, as text; the rest is not read. */
async function readText(response: http.IncomingMessage, limit: number): Promise<string> {
  const pieces: Buffer[] = [];
  let held = 0;
  for await (const piece of response as AsyncIterable<Buffer>) {
    pieces.push(piece);
    held += piece.length;
    if (held >= limit) {
      response.destroy();
      break;
    }
  }
  return Buffer.concat(pieces).subarray(0, limit).toString("utf8");
}

/**
 * The error a refused response carries: `{"error": "…"}`, or plain text.
 * At most `MESSAGE_BYTES` of the body are kept; the rest is counted and
 * dropped as it arrives, and `bytes` then says how long it was.
 */
async function readError(
  response: http.IncomingMessage,
): Promise<{ text: string; bytes?: number }> {
  const head = await readMessage(response as AsyncIterable<Buffer>).catch(() => null);
  if (head === null) return { text: "" };
  const text = head.text().trim();
  if (head.bytes > MESSAGE_BYTES) return { text, bytes: head.bytes };
  try {
    const value: unknown = JSON.parse(text);
    const error = errorField(value, "error");
    if (typeof error === "string") return { text: error };
  } catch {
    // Plain text.
  }
  return { text };
}

/** A refusal from the server as a `NoviError`, by its status and what it wrote. */
function serverFailure(
  error: ServerError,
  settings: Settings,
  secrets: readonly string[],
): NoviError {
  const message = error.message;
  switch (error.status) {
    case 401:
    case 403:
      return unavailable(
        "InfluxDB refused the token. Check it, and that it may read this database.",
      );
    case 404:
      if (/database not found/i.test(message)) {
        return unavailable(
          `There is no database named "${settings.database}" on the server, or this token may not see it. Check the database name.`,
        );
      }
      return unavailable(
        "This server does not answer InfluxDB 3's query API. Check the host and port: Novi reads InfluxDB 3 Core and Enterprise.",
      );
    case 413:
      return new NoviError(
        "query-failed",
        "This query is larger than InfluxDB takes in one request. Use fewer values in its filters, or ask an administrator to raise InfluxDB's --max-http-request-size.",
      );
    case 429:
    case 503:
      return unavailable("InfluxDB is too busy to take this query. Try again in a moment.");
    default:
      if (/only one InfluxQl statement per query/i.test(message)) return multipleStatements();
      // InfluxDB 3 Core reads at most so many files in one query (432 unless
      // started with --query-file-limit): files of ten minutes of a table's
      // data each, so about three days of it.
      if (/exceeding the file limit/i.test(message)) {
        return new NoviError(
          "query-failed",
          "This question reaches more of the table's files than InfluxDB reads in one query: InfluxDB 3 Core reads about three days of a table by default. Filter it to a shorter time, or ask an administrator to raise InfluxDB's --query-file-limit.",
          {
            details: {
              ...databaseDetails(message, { secrets, bytes: error.bytes }),
              reason: "file-limit",
            },
          },
        );
      }
      if (/Resources exhausted/i.test(message)) {
        return resourcesExhausted(
          "InfluxDB ran out of the memory it gives one query. Narrow the question with filters, or group it into fewer rows.",
          message,
          { secrets, bytes: error.bytes },
        );
      }
      return queryFailed(message, { secrets, code: error.status, bytes: error.bytes });
  }
}
