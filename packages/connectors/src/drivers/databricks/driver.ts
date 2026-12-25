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
  certificatesSetting,
  choiceSetting,
  integerSetting,
  requiredText,
  secretSetting,
  textSetting,
} from "../../config.ts";
import { type DatabasePosition, invalidSetting, notReadOnly, unavailable } from "../../errors.ts";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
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
import type { Statement } from "../../sql-lexer.ts";
import { checkStatement } from "../../statement-gate.ts";
import type {
  ConnectContext,
  Connection,
  Driver,
  DriverValue,
  IntrospectedTable,
  IntrospectOptions,
  RunEnd,
  RunHandle,
  RunOptions,
  RunRequest,
  SqlParam,
  StopOutcome,
} from "../../types.ts";
import { type CatalogRows, listTables } from "./catalog.ts";
import { type State, unreadable } from "./errors.ts";
import { type Disposition, type Result, ServiceStatement } from "./statement.ts";
import { databricksBaseType, databricksReader, isInstant, zoned } from "./types.ts";
import { type Credentials, pause, Workspace, type WorkspaceSettings } from "./workspace.ts";

/**
 * Databricks SQL: a SQL warehouse, through the SQL Statement Execution API,
 * with no client library. Written from Databricks' documentation; none of
 * it has been run against the service, which only the tests given a
 * warehouse do (`NOVI_TEST_DATABRICKS_URL`).
 *
 * Each run is one statement, started without waiting and asked for until
 * it ends, so nothing is held at the service or here while it runs but its
 * id, by which it is stopped (`statement.ts`). Its rows then come from the
 * cloud storage the service leaves them in, or from the workspace where
 * the data source is set so, one part at a time.
 *
 * The API takes no settings with a statement: it runs under the
 * warehouse's own time limit, and nothing keeps it from writing but the
 * account's grants (`capabilities.readOnly`) and the check of its text.
 */

const ROWS_PER_BATCH = 2000;
/** The longest row of a statement of Novi's own that is read. */
const OWN_ROW_BYTES = 4 * 1024 * 1024;
/** How long the connection test may take: less than the server waits for one, so that it says why. */
const TEST_MS = 25_000;
/** How long one statement of a listing may take, a stopped warehouse's start included. */
const LISTING_MS = 10 * 60_000;
/** How long a statement of Novi's own that was given up is seen to its stop. */
const OWN_STOP_MS = 60_000;
/** How long closing waits for the statements it stopped. */
const CLOSE_MS = 5000;
/** What a warehouse runs at once before it queues: Databricks advises one cluster for each ten ("SQL warehouse sizing"). */
const STATEMENTS_AT_ONCE = 10;

/** Statements a run may be: the ones that only read. */
const READS = new Set(["SELECT", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"]);
/** What may follow the named queries of a `WITH` and does not only read. `FROM` begins an insert of several tables. */
const WRITES = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "FROM"]);

const SIGN_INS = ["token", "principal"] as const;
const RESULTS = ["storage", "workspace"] as const;

/** The names a session's zone has where it is UTC. */
const UTC_NAMES = /^(?:Etc\/)?(?:UTC|GMT|Zulu|Universal)$|^(?:UTC)?[+-]00:?00$|^Z$/i;

const WAITING =
  "The query's time ran out while it waited for the SQL warehouse, which was starting or busy with other queries. Try again in a few minutes.";
const STARTING =
  "The SQL warehouse is still starting, which can take a few minutes. Novi has asked it to: try again shortly.";

const CA_LABEL = "CA certificate (PEM)";

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "host",
          kind: "text",
          label: "Workspace",
          placeholder: "dbc-a1b2c3d4-e5f6.cloud.databricks.com",
          required: true,
        },
        {
          key: "warehouse",
          kind: "text",
          label: "SQL warehouse ID",
          placeholder: "abcdef0123456789",
          required: true,
        },
      ],
    },
    {
      controls: [
        {
          key: "signIn",
          kind: "choice",
          label: "Sign in with",
          options: [
            { value: "principal", label: "A service principal" },
            { value: "token", label: "An access token" },
          ],
          default: "principal",
        },
        {
          key: "clientId",
          kind: "text",
          label: "Client ID",
          required: true,
          visibleWhen: { key: "signIn", in: ["principal"] },
        },
        {
          key: "clientSecret",
          kind: "secret",
          label: "Client secret",
          required: true,
          visibleWhen: { key: "signIn", in: ["principal"] },
        },
        {
          key: "token",
          kind: "secret",
          label: "Access token",
          required: true,
          visibleWhen: { key: "signIn", in: ["token"] },
        },
      ],
    },
    {
      controls: [
        {
          key: "catalogs",
          kind: "text",
          multiline: true,
          label: "Catalogs, one a line",
          placeholder: "main",
          advanced: true,
        },
        {
          key: "results",
          kind: "choice",
          label: "Read results from",
          options: [
            { value: "storage", label: "Cloud storage" },
            { value: "workspace", label: "The workspace (25 MB at most)" },
          ],
          default: "storage",
          advanced: true,
        },
        {
          key: "caCertificate",
          kind: "secret",
          multiline: true,
          certificates: true,
          label: CA_LABEL,
          advanced: true,
        },
        {
          key: "maxConnections",
          kind: "number",
          label: "Connections at most",
          min: 1,
          max: 50,
          integer: true,
          default: STATEMENTS_AT_ONCE,
          advanced: true,
        },
      ],
    },
  ],
};

interface Settings extends WorkspaceSettings {
  warehouse: string;
  catalogs: string[];
  /** How a run's result is handed over. */
  disposition: Disposition;
}

/** A credential, without the line break or blanks a paste may have brought. */
function credential(config: FormValue, key: string, message: string): string {
  const value = secretSetting(config, key)?.trim();
  if (value === undefined || value === "") throw invalidSetting(message);
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw invalidSetting(`${message} The one given holds a character none has.`);
  }
  return value;
}

/** The workspace's host and port, from its address however it was copied. */
function readHost(config: FormValue): { host: string; port: number } {
  const given = requiredText(config, "host", "Enter the address of the Databricks workspace.");
  try {
    const url = new URL(given.includes("://") ? given : `https://${given}`);
    if (url.protocol === "https:" && url.hostname !== "" && url.username === "") {
      return {
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port === "" ? 443 : Number(url.port),
      };
    }
  } catch {
    // Not an address: refused below.
  }
  throw invalidSetting(
    "Enter the workspace's address as its browser shows it, such as dbc-a1b2c3d4-e5f6.cloud.databricks.com.",
  );
}

function readCredentials(config: FormValue): Credentials {
  if (choiceSetting(config, "signIn", SIGN_INS, "principal") === "token") {
    return { kind: "token", token: credential(config, "token", "Enter the access token.") };
  }
  return {
    kind: "principal",
    clientId: requiredText(config, "clientId", "Enter the service principal's client ID."),
    clientSecret: credential(config, "clientSecret", "Enter the service principal's secret."),
  };
}

function readSettings(config: FormValue): Settings {
  // The last part of the HTTP path a warehouse's page shows, or the path itself.
  const warehouse = requiredText(config, "warehouse", "Enter the ID of the SQL warehouse.")
    .split("/")
    .at(-1);
  if (warehouse === undefined || !/^[\w-]{1,128}$/.test(warehouse)) {
    throw invalidSetting(
      "The SQL warehouse ID is letters and digits: the last part of the HTTP path on the warehouse's “Connection details”.",
    );
  }
  const catalogs = (textSetting(config, "catalogs") ?? "")
    .split(/[\r\n,]/)
    // Unity Catalog keeps names in lower case.
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
  const results = choiceSetting(config, "results", RESULTS, "storage");
  return {
    ...readHost(config),
    credentials: readCredentials(config),
    ca: certificatesSetting(config, "caCertificate", CA_LABEL),
    size: integerSetting(config, "maxConnections", STATEMENTS_AT_ONCE, {
      min: 1,
      max: 50,
      label: "Connections at most",
    }),
    warehouse,
    catalogs: [...new Set(catalogs)],
    disposition: results === "storage" ? "EXTERNAL_LINKS" : "INLINE",
  };
}

/** Databricks SQL, through its Statement Execution API. */
export function databricksDriver(): Driver {
  return {
    id: "databricks",
    displayName: "Databricks",
    form: FORM,
    defaultStatementLimit: STATEMENTS_AT_ONCE,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      // Declared, never enforced: reported with `enforced: false`.
      foreignKeys: true,
      // A request to cancel, then its state asked for until it has ended.
      cancellation: "confirmed",
      // Nothing of the API keeps a statement from writing: the account's grants do.
      readOnly: "none",
      binds: true,
      // The API takes a limit on rows (`row_limit`), and one on bytes as the
      // service counts them, which Novi's count cannot be told from. The
      // time limit is the warehouse's (`STATEMENT_TIMEOUT`).
      limits: { time: false, rows: true, bytes: false, read: false },
      // Warehouses bill by the time they run.
      billsByRead: false,
      // A listing begins at any schema, and at any table of it (`listTables`).
      resumesListing: true,
    },
    async connect(config, context) {
      return new DatabricksConnection(readSettings(config), context);
    },
  };
}

/** What one run holds, until it is released. */
interface Lease {
  /** Ends the run's requests: for the statement's state, and for its rows. */
  controller: AbortController;
  statement: ServiceStatement;
  /** The rows, once the statement succeeded. */
  result: Result | null;
  /** Whether every row was read, or the statement ended without any. */
  complete: boolean;
  /** The run's own time limit with its margin, the bound an unconfirmed stop is held to (epoch milliseconds). */
  deadline: number;
  lingering: RunOptions["lingering"];
  /** How the stop ended, once one was sent. */
  stopped: Promise<StopOutcome> | null;
  /** The place the run holds of the source's, until it is released. */
  slot: symbol | null;
}

class DatabricksConnection implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #workspace: Workspace;
  readonly #leases = new Set<Lease>();
  /** Statements of Novi's own that were given up, until they have stopped. */
  readonly #stopping = new Set<Promise<unknown>>();
  /**
   * The statements that may run at once, each with a connection to read
   * its rows by: a run takes one with its first room (`RunControl.leased`)
   * before it sends anything.
   */
  readonly #slots: ResourcePool<symbol>;
  /** Whether the warehouse's sessions show times in UTC, asked for once it matters. */
  #inUtc: Promise<void> | undefined;
  #closed = false;

  constructor(settings: Settings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
    this.#workspace = new Workspace(settings, context);
    this.#slots = new ResourcePool<symbol>(settings.size, {
      create: async () => Symbol("statement"),
      destroy: () => undefined,
    });
  }

  /**
   * Every row of a statement of Novi's own (the catalog, the connection
   * test), its values as the service writes them.
   */
  async #ask(
    text: string,
    params: readonly SqlParam[],
    limit: { ms: number; signal?: AbortSignal | undefined; disposition?: Disposition },
  ): Promise<CatalogRows> {
    if (this.#closed) throw closed();
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, limit.ms);
    timer.unref();
    limit.signal?.addEventListener("abort", abort, { once: true });
    if (limit.signal?.aborted) abort();
    const { signal } = controller;
    const statement = new ServiceStatement(this.#workspace, {
      text: `/* novi */ ${text}`,
      warehouse: this.#settings.warehouse,
      params,
      kinds: [],
      disposition: limit.disposition ?? "INLINE",
    });
    let state: State = "PENDING";
    let result: Result | undefined;
    try {
      await untilAborted(statement.start(signal), signal);
      result = await statement.result(signal, (seen) => {
        state = seen;
      });
      const rows: (string | null)[][] = [];
      for (;;) {
        const row = await result.row(OWN_ROW_BYTES);
        if (row === null) break;
        if (typeof row !== "string") throw unreadable();
        rows.push(readRow(row, result.manifest.columns.length));
      }
      return { rows, truncated: result.manifest.truncated };
    } catch (error) {
      if (limit.signal?.aborted) {
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      }
      if (signal.aborted) {
        throw unavailable(
          state === "PENDING"
            ? STARTING
            : `Databricks did not answer within ${Math.round(limit.ms / 1000)} seconds. Try again in a moment.`,
        );
      }
      throw this.#workspace.translate(error);
    } finally {
      clearTimeout(timer);
      limit.signal?.removeEventListener("abort", abort);
      result?.destroy();
      if (result === undefined) this.#giveUp(statement);
    }
  }

  /** Stops a statement of Novi's own that gave no result, without waiting for it. */
  #giveUp(statement: ServiceStatement): void {
    const stopping = statement.stop(Date.now() + OWN_STOP_MS);
    this.#stopping.add(stopping);
    void stopping.finally(() => this.#stopping.delete(stopping));
  }

  async test(): Promise<{ version: string }> {
    checkSession(this.#context.session);
    const until = Date.now() + TEST_MS;
    const left = () => ({ ms: Math.max(1, until - Date.now()) });
    const { catalogs, disposition } = this.#settings;
    const about = await this.#ask("SELECT current_version().dbsql_version", [], left());
    if (catalogs.length > 0) {
      const names = catalogs.map((_, index) => `:p${index + 1}`).join(", ");
      const { rows } = await this.#ask(
        `SELECT catalog_name FROM system.information_schema.catalogs WHERE catalog_name IN (${names})`,
        catalogs,
        left(),
      );
      const found = new Set(rows.map(([name]) => name));
      const missing = catalogs.find((name) => !found.has(name));
      if (missing !== undefined) {
        throw unavailable(
          `There is no catalog named "${missing}" in this workspace, or the account Novi signs in with may not see it. Check the name, or grant the account USE CATALOG on it.`,
        );
      }
    }
    // A result fetched as a question's is, so a storage host Novi may not reach is found here.
    if (disposition === "EXTERNAL_LINKS") {
      await this.#ask("SELECT 1 AS one", [], { ...left(), disposition });
    }
    // Shown as it came, so only what is a version ("2026.45").
    const version = /^\d{1,6}(?:\.\d{1,6}){0,3}$/.exec(about.rows[0]?.[0] ?? "")?.[0];
    return { version: version === undefined ? "Databricks SQL" : `Databricks SQL ${version}` };
  }

  introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    return listTables(
      (text, params, signal) => this.#ask(text, params, { ms: LISTING_MS, signal }),
      this.#settings.catalogs,
      options,
    );
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== SQL_LANGUAGE ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "Databricks runs SQL statements only.");
    }
    if (this.#closed) throw closed();
    checkSession(this.#context.session);
    const text = request.text;
    onlyReads(checkStatement(text, { syntax: this.#context.syntax(SQL_LANGUAGE), reads: READS }));
    const label = runLabel(options.runId);
    const control = new RunControl(options);
    control.throwIfStopped();
    let slot: symbol;
    try {
      // A place with the run's first room, or neither: nothing is sent before both.
      slot = await control.leased(
        () => this.#slots.acquire(control),
        (unused) => this.#slots.release(unused, true),
      );
    } catch (error) {
      control.dispose();
      throw control.settle(this.#workspace.translate(error));
    }
    const { room } = control;
    const lease: Lease = {
      controller: new AbortController(),
      statement: new ServiceStatement(
        this.#workspace,
        {
          // The run's label leads, on a line of its own, so the query history names the run and the
          // places errors name are found again (`placeIn`).
          text: `/* ${label} */\n${text}`,
          warehouse: this.#settings.warehouse,
          params: request.params as SqlParam[],
          kinds: Array.isArray(request.kinds) ? (request.kinds as ParamKind[]) : [],
          disposition: this.#settings.disposition,
          rows: options.maxRows,
        },
        room,
      ),
      result: null,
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
    const { statement, controller } = lease;
    let result: Result;
    try {
      await untilStopped(statement.start(controller.signal), control);
      control.timeoutMessage = WAITING;
      result = await untilStopped(
        statement.result(controller.signal, (state) => {
          control.timeoutMessage = state === "PENDING" ? WAITING : undefined;
        }),
        control,
      );
    } catch (error) {
      control.dispose();
      // The service said how it ended: it holds no place.
      lease.complete = statement.ended && control.reason === null;
      this.#release(lease);
      const place = (message: string) => placeIn(text, message);
      throw control.settle(this.#closed ? closed() : this.#workspace.translate(error, place));
    }
    lease.result = result;
    control.timeoutMessage = undefined;
    const { columns } = result.manifest;
    // Each row is counted in the run's room as it is read.
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes, room);
    const readers = columns.map(({ type }) => databricksReader(type));
    const instants = columns.flatMap(({ type }, index) => (isInstant(type) ? [index] : []));
    let inUtc = instants.length === 0;
    let end: RunEnd | null = null;
    const source: BatchSource = {
      read: async () => {
        if (end !== null) return end;
        const batch: DriverValue[][] = [];
        meter.begin();
        while (batch.length < ROWS_PER_BATCH) {
          const row = await result.row(meter.rowLimit);
          if (row === null) {
            lease.complete = true;
            end = result.manifest.truncated
              ? cutBy(
                  result.count >= (options.maxRows ?? Number.POSITIVE_INFINITY) ? "rows" : "bytes",
                )
              : COMPLETE;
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
          const written = readRow(row, columns.length);
          // A missing one says no time.
          if (
            !inUtc &&
            instants.some((index) => written[index] != null && !zoned(written[index]))
          ) {
            await untilAborted(this.#showsUtc(), controller.signal);
            inUtc = true;
          }
          const values = written.map((value, index) =>
            value === null ? null : (readers[index] as (text: string) => DriverValue)(value),
          );
          batch.push(values);
          if (!meter.add(values)) break;
        }
        return batch.length > 0 ? control.counted(batch, meter.batchBytes) : (end ?? COMPLETE);
      },
      release: async () => this.#release(lease),
      translate: this.#workspace.translate,
    };
    return {
      columns: columns.map(({ name, type }) => ({
        name,
        databaseType: type,
        baseType: databricksBaseType(type),
      })),
      batches: new BatchStream(source, control, null),
      engineId: statement.id,
      // A row read in part; a whole one is handed over in the batch it was read for.
      readAhead: () => ({ rows: 0, bytes: result.held }),
    };
  }

  /**
   * Makes sure that a `TIMESTAMP` the service writes without an offset is a
   * reading of UTC's clock, as Novi reads it: the service shows it in the
   * session's zone, which is UTC unless an administrator set another
   * (`TIMEZONE`). Only a query a person wrote has one: Novi's own ask for
   * their times as text of UTC's clock.
   */
  #showsUtc(): Promise<void> {
    if (this.#inUtc === undefined) {
      const asked = this.#checkUtc();
      this.#inUtc = asked;
      // What was not answered is asked again; so is a zone that was refused, which may be changed.
      asked.catch(() => {
        this.#inUtc = undefined;
      });
    }
    return this.#inUtc;
  }

  async #checkUtc(): Promise<void> {
    const { rows } = await this.#ask("SELECT current_timezone()", [], { ms: LISTING_MS });
    const zone = rows[0]?.[0] ?? "";
    if (UTC_NAMES.test(zone)) return;
    throw new NoviError(
      "unsupported",
      `This SQL warehouse shows times in ${zone || "a time zone it does not name"} without saying so in its results, so Novi cannot tell which times these are. Ask the workspace's administrator to set the warehouse's TIMEZONE to UTC, or build the question without SQL: Novi's own queries do not depend on it.`,
    );
  }

  /** Stops a run's statement, once, and what it reads. */
  #stop(lease: Lease): Promise<StopOutcome> {
    if (lease.stopped === null) {
      lease.controller.abort();
      lease.result?.destroy();
      lease.stopped = lease.statement.stop(lease.deadline);
      lease.lingering?.(lease.stopped);
    }
    return lease.stopped;
  }

  /** Gives back what a run holds: its statement ended and read, or stopped. */
  #release(lease: Lease): void {
    if (!lease.complete) void this.#stop(lease);
    this.#leases.delete(lease);
    const { slot } = lease;
    lease.slot = null;
    if (slot !== null) this.#slots.release(slot, true);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#slots.close();
    // Runs in flight end at once, and the service is told, which a moment is given to answer.
    const stops = [...this.#leases].map((lease) => this.#stop(lease));
    this.#leases.clear();
    await Promise.race([Promise.allSettled([...stops, ...this.#stopping]), pause(CLOSE_MS)]);
    this.#workspace.close();
  }
}

/** `work`, unless `signal` aborts first; the work then goes on and settles by itself. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("The statement was given up."));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** A row's values from its JSON: text, or null for a missing one, as many as there are columns. */
function readRow(row: string, columns: number): (string | null)[] {
  const values: unknown = JSON.parse(row);
  if (!Array.isArray(values) || values.length !== columns) throw unreadable();
  for (const value of values) if (value !== null && typeof value !== "string") throw unreadable();
  return values as (string | null)[];
}

/**
 * Refuses a `WITH` whose named queries lead to a statement that writes.
 * Each named query ends with a parenthesis, and what follows is a comma,
 * more of the same (`name (columns) AS (…)`), or the statement itself: read
 * so, a query named like a keyword (`WITH values AS (…) INSERT …`) is not
 * taken for one.
 */
function onlyReads(statement: Statement): void {
  const { tokens } = statement;
  if (tokens[0]?.text !== "WITH") return;
  for (let at = 1; at < tokens.length; at++) {
    const before = tokens[at - 1];
    const token = tokens[at];
    if (token === undefined || before?.text !== ")" || before.depth !== 0) continue;
    if ([",", "(", "AS", "MAX"].includes(token.text)) continue;
    if (token.kind === "word" && WRITES.has(token.text)) {
      throw notReadOnly(`This ${token.text} statement`);
    }
    return;
  }
}

/**
 * Where in the query a message says it failed: `line 1 pos 14`, the line
 * from 1 and the place in it from 0 ("Error handling in Databricks"), the
 * run's label being the first line of the statement as it was sent.
 */
function placeIn(text: string, message: string): DatabasePosition | undefined {
  const found = /\bline (\d+),? pos(?:ition)? (\d+)\b/.exec(message);
  if (found === null) return undefined;
  const lines = text.split("\n");
  const line = Number(found[1]) - 2;
  if (line < 0 || line >= lines.length) return undefined;
  const before = lines.slice(0, line).reduce((sum, each) => sum + [...each].length + 1, 0);
  return { at: before + Number(found[2]) + 1, unit: "character" };
}

/** Refuses what the dialect may ask of a session: the API takes no settings and no functions. */
function checkSession(session: SessionNeeds): void {
  const functions = session.functions ?? [];
  const settings = Object.keys(session.settings ?? {});
  if (functions.length > 0 || settings.length > 0) {
    throw new NoviError(
      "unsupported",
      `Databricks has no functions to register or settings to send (${[...functions, ...settings].join(", ")}).`,
    );
  }
}

const closed = (): NoviError => unavailable("This connection to Databricks was closed.");
