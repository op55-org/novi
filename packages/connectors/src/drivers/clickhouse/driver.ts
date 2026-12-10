import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { type ClickHouseClient, ClickHouseLogLevel, createClient } from "@clickhouse/client";
import {
  type FormSpec,
  type FormValue,
  NoviError,
  type ParamKind,
  type SessionNeeds,
} from "@novi/core";
import { ByteMeter } from "../../batch-bytes.ts";
import {
  choiceSetting,
  integerSetting,
  requiredText,
  secretSetting,
  textSetting,
} from "../../config.ts";
import {
  errorField,
  invalidSetting,
  messageOf,
  networkMessage,
  notReadOnly,
  queryFailed,
  redact,
  tlsMessage,
  unavailable,
} from "../../errors.ts";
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
import type { LexerDialect } from "../../sql-lexer.ts";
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
import { clickhouseBaseType, clickhouseTemporalStorage, innerType, valueReader } from "./types.ts";

/**
 * ClickHouse over HTTP or HTTPS, through `@clickhouse/client`. Each run is
 * one statement in its own request, with the dialect's settings, the read-
 * only mode at level 2 (reads, and settings may be sent), the run's limits
 * as the server's own, and Novi's run label as its query id. Rows stream as
 * `JSONCompactEachRowWithProgress`, which keeps exact values as text and
 * reports what the statement read as it goes. Parameters travel in the
 * request's body (`multipart/form-data`), never in its URL.
 */

const ROWS_PER_BATCH = 2000;
/** The longest line of a statement of Novi's own (the catalog, a stop) the driver reads. */
const OWN_LINE_BYTES = 16 * 1024 * 1024;
/** How long the server has to answer a request to stop a statement. */
const KILL_GRACE_MS = 5000;
/**
 * The connections that carry requests to stop statements, besides the
 * pool's: a stop never waits behind the statements it stops.
 */
const KILL_CONNECTIONS = 1;
/**
 * How long, after a statement ended other than at the end of its rows, the
 * server's query log is asked for its totals: the log is written every
 * 7.5 s by default.
 */
const QUERY_LOG_WAIT_MS = 15_000;
/** A pooled connection unused this long is closed: the server closes them after 30 s idle. */
const IDLE_SOCKET_MS = 2500;
/** The time limit for reading the catalog. */
const INTROSPECT_TIMEOUT_MS = 60_000;
const PAGE_SIZE = 100;
/** The oldest ClickHouse whose SQL the dialect writes (the analyzer, `enable_analyzer`). */
const OLDEST = [24, 3] as const;

const TLS_MODES = ["verify", "require", "disable"] as const;
type TlsMode = (typeof TLS_MODES)[number];

/**
 * ClickHouse's SQL as the statement gate reads it: backslash escapes in
 * strings and quoted names, `$$` strings, nested comments, and `#` comments.
 */
const CLICKHOUSE_LEXER: LexerDialect = {
  backslashEscapes: "always",
  dollarQuotes: true,
  nestedComments: true,
  mysqlComments: false,
  bracketNames: false,
  backtickNames: true,
  backslashInNames: true,
  hashComments: true,
};

const READS = new Set(["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "EXISTS"]);

/** Clauses a statement may not have: Novi decides how results come back and what runs with them. */
const REFUSED = new Map([
  [
    "SETTINGS",
    "Novi sets the settings of every query itself. Remove the SETTINGS clause, or ask an administrator to add the setting to the data source. (A column named settings must be quoted.)",
  ],
  ["OUTFILE", "Novi does not write query results to files. Remove INTO OUTFILE."],
]);

/** The output Novi reads, and how the server must end a statement that fails or is stopped. */
const OUTPUT = {
  default_format: "JSONCompactEachRowWithProgress",
  output_format_json_quote_64bit_integers: 1,
  output_format_json_quote_64bit_floats: 0,
  output_format_json_quote_decimals: 1,
  output_format_json_quote_denormals: 1,
  output_format_json_validate_utf8: 1,
  output_format_json_named_tuples_as_objects: 1,
  // A line's bytes then track Novi's measure of its values, which bounds a read.
  output_format_json_escape_forward_slashes: 0,
  output_format_decimal_trailing_zeros: 0,
  date_time_output_format: "iso",
  http_write_exception_in_output_format: 1,
  cancel_http_readonly_queries_on_client_close: 1,
  wait_end_of_query: 0,
  send_progress_in_http_headers: 0,
  // Compiled statements carry long constants (uppercase's table, in-lists).
  max_query_size: 16 * 1024 * 1024,
} as const;

/** Settings Novi sends with every statement, which an administrator may not set. */
const OWN_SETTINGS = new Set([
  ...Object.keys(OUTPUT),
  "readonly",
  "max_execution_time",
  "max_result_rows",
  "max_result_bytes",
  "result_overflow_mode",
  "max_bytes_to_read",
]);

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "host",
          kind: "text",
          label: "Host",
          placeholder: "clickhouse.example.com",
          required: true,
        },
        {
          key: "port",
          kind: "number",
          label: "HTTP port",
          min: 1,
          max: 65_535,
          integer: true,
          default: 8443,
        },
        { key: "database", kind: "text", label: "Database", placeholder: "default" },
        {
          key: "user",
          kind: "text",
          label: "User name",
          placeholder: "novi_reader",
          required: true,
        },
        { key: "password", kind: "secret", label: "Password" },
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
          key: "settings",
          kind: "text",
          multiline: true,
          label: "Settings for every query",
          placeholder: "max_threads = 8",
          advanced: true,
        },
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
  user: string;
  password: string | undefined;
  tls: TlsMode;
  ca: string | undefined;
  /** The administrator's settings for every query, by name. */
  extra: Record<string, string>;
  size: number;
}

function readSettings(config: FormValue): Settings {
  return {
    host: requiredText(config, "host", "Enter the host of the ClickHouse server."),
    port: integerSetting(config, "port", 8443, { min: 1, max: 65_535, label: "The port" }),
    database: textSetting(config, "database") ?? "default",
    user: requiredText(config, "user", "Enter the user name Novi signs in with."),
    password: secretSetting(config, "password"),
    tls: choiceSetting(config, "tls", TLS_MODES, "verify"),
    ca: textSetting(config, "caCertificate"),
    extra: readExtraSettings(textSetting(config, "settings")),
    size: integerSetting(config, "maxConnections", 5, {
      min: 1,
      max: 50,
      label: "Connections at most",
    }),
  };
}

/**
 * An administrator's settings: `name = value`, one a line or separated by
 * commas. Names are ClickHouse's; the server checks the values.
 */
function readExtraSettings(text: string | undefined): Record<string, string> {
  const settings: Record<string, string> = {};
  if (text === undefined) return settings;
  for (const entry of text.split(/[\n,]/)) {
    if (entry.trim() === "") continue;
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(entry);
    if (match === null) {
      throw invalidSetting(
        `Write each setting as name = value: "${entry.trim().slice(0, 60)}" is not one.`,
      );
    }
    const [, name, value] = match as unknown as [string, string, string];
    if (OWN_SETTINGS.has(name)) {
      throw invalidSetting(`Novi sets ${name} itself; remove it from the settings.`);
    }
    settings[name] = value.replace(/^'(.*)'$/s, "$1");
  }
  return settings;
}

/** ClickHouse, over its HTTP interface. */
export function clickhouseDriver(): Driver {
  return {
    id: "clickhouse",
    displayName: "ClickHouse",
    form: FORM,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: false,
      // KILL QUERY by the run's query id, which returns once the statement has ended.
      cancellation: "confirmed",
      // Each statement runs with `readonly = 2`; there are no transactions.
      readOnly: "statement",
      binds: true,
      // ClickHouse counts a result's bytes as its blocks hold them, which
      // cannot be related to Novi's measure (a `FixedString` of padding is
      // large to ClickHouse and empty to Novi), and its limit ends a result
      // without saying so: Novi's own measure is the only byte limit.
      limits: { time: true, rows: true, bytes: false, read: true },
      billsByRead: false,
      resumesListing: true,
    },
    async connect(config, context) {
      return new ClickHouseConnection(readSettings(config), context);
    },
  };
}

/** What one run holds: its request, and how far it got. */
interface Lease {
  queryId: string;
  /** Aborts the request; the server cancels a read-only statement whose client went away. */
  controller: AbortController;
  /** The response's lines, once its headers arrived. */
  lines: LineReader | null;
  /** Whether every line was read. */
  complete: boolean;
  /** When the server's own time limit ends the statement at the latest (epoch milliseconds). */
  deadline: number;
  /** Told how the statement ended once it was stopped (`RunOptions.lingering`). */
  lingering: RunOptions["lingering"];
  /** How the stop ended, once one was sent. */
  stopped: Promise<StopOutcome> | null;
  /** Called once a stopped statement has ended: the server confirmed it, or its time limit passed. */
  ended: (() => void) | null;
}

const ignore = () => undefined;

class ClickHouseConnection implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #client: ClickHouseClient;
  readonly #agent: http.Agent;
  /** Sends the requests that stop statements, on connections of its own. */
  readonly #killer: ClickHouseClient;
  readonly #killAgent: http.Agent;
  readonly #where: string;
  readonly #leases = new Set<Lease>();
  /** Requests to stop statements still waiting for the server's answer. */
  readonly #kills = new Set<Promise<StopOutcome>>();
  /** The check of the host, made once (names are checked again for every socket). */
  #checked: Promise<void> | null = null;
  #closed = false;

  constructor(settings: Settings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
    this.#where = `${settings.host}:${settings.port}`;
    this.#agent = makeAgent(settings, context, settings.size);
    this.#client = makeClient(settings, this.#agent);
    this.#killAgent = makeAgent(settings, context, KILL_CONNECTIONS);
    this.#killer = makeClient(settings, this.#killAgent);
  }

  /** Maps a failure to a `NoviError` a person can act on, with secrets removed. */
  #translate = (error: unknown): unknown => {
    if (error instanceof NoviError) return error;
    const secrets = [this.#settings.password];
    const network = networkMessage(error, this.#where);
    if (network !== undefined) return unavailable(network);
    const tls = tlsMessage(error);
    if (tls !== undefined) return unavailable(tls);
    const message = messageOf(error);
    const field = errorField(error, "code");
    const code = typeof field === "string" && /^\d+$/.test(field) ? Number(field) : Number.NaN;
    if (Number.isNaN(code)) {
      if (/socket hang up|ECONNRESET|aborted/i.test(message)) {
        return unavailable(
          "The connection to ClickHouse closed before the result was complete. Try again; if it keeps happening, check the server's logs.",
        );
      }
      if (/wrong version number|EPROTO|packet length too long/i.test(message)) {
        return unavailable(
          "The server did not answer over TLS. Check the port (8443 is ClickHouse's HTTPS port, 8123 its plain one) and the encryption setting.",
        );
      }
      return unavailable(redact(`Novi could not use ClickHouse: ${message}`, secrets));
    }
    switch (code) {
      case 516:
      case 192:
      case 193:
      case 194:
      case 195:
        return unavailable(
          "ClickHouse refused the user name or password. Check them, and that this user may connect from Novi's server.",
        );
      case 81:
        return unavailable(
          `There is no database named "${this.#settings.database}" on the server, or this user may not see it. Check the database name.`,
        );
      case 159:
      case 160:
        return new NoviError(
          "query-timeout",
          "The query took longer than allowed and was stopped. Narrow it with filters, or ask an administrator to raise the time limit.",
        );
      case 394:
        return new NoviError("query-cancelled", "The query was cancelled.");
      case 158:
      case 307:
      case 396:
        return new NoviError(
          "query-failed",
          "This query reads more data than this data source allows. Narrow it with filters, or ask an administrator to raise the limit.",
          { details: { databaseCode: String(code) } },
        );
      case 164:
        // Changing a setting in read-only mode, or writing.
        if (/Cannot modify|setting/i.test(message)) return profileForbids(message);
        return notReadOnly();
      case 452:
        return profileForbids(message);
      case 115:
        return unavailable(
          `This ClickHouse server does not know a setting Novi needs. Novi needs ClickHouse ${OLDEST.join(".")} or later.`,
        );
      case 202:
        return unavailable(
          "ClickHouse is running as many queries as it allows for this user. Try again in a moment.",
        );
      default: {
        // A syntax error names its place: "failed at position 8", counted in bytes from 1.
        const at = Number(/\bfailed at position (\d+)/.exec(message)?.[1]);
        return queryFailed(redact(message, secrets), {
          code,
          ...(Number.isSafeInteger(at) && at >= 1 ? { position: { at, unit: "byte" } } : {}),
        });
      }
    }
  };

  /** The host checked once, before the first request (a socket checks a name again as it connects). */
  #check(): Promise<void> {
    if (this.#closed) {
      return Promise.reject(unavailable("This connection to ClickHouse was closed."));
    }
    this.#checked ??= this.#context
      .resolveHost(this.#settings.host, this.#settings.port)
      .then(ignore);
    return this.#checked;
  }

  /** The settings of a statement: the administrator's, the dialect's, then Novi's own. */
  #statementSettings(extra: Record<string, string | number> = {}): Record<string, string | number> {
    const session = this.#context.session;
    return {
      ...this.#settings.extra,
      ...sessionSettings(session),
      readonly: 2,
      ...OUTPUT,
      ...extra,
    };
  }

  /**
   * Sends a statement and resolves once the response's headers arrived: a
   * statement the server refused before sending anything fails here.
   */
  async #send(
    lease: Lease,
    text: string,
    params: readonly SqlParam[],
    settings: Record<string, string | number>,
    client: ClickHouseClient = this.#client,
    kinds: readonly ParamKind[] = [],
  ): Promise<LineReader> {
    await this.#check();
    // A list is sent as the dialect wrote it, the server's text of an array;
    // escaped as one text, its quotes and backslashes would be read as data.
    const values = params.map((value, index) =>
      kinds[index] === "list" && typeof value === "string" ? value : paramText(value),
    );
    refuseUnsendable(text, values);
    const boundary = `----novi-${randomUUID()}`;
    const parts = [part(boundary, "query", text)];
    values.forEach((value, index) => {
      parts.push(part(boundary, `param_p${index + 1}`, value));
    });
    const result = await client.exec({
      query: `${parts.join("")}--${boundary}--\r\n`,
      query_id: lease.queryId,
      abort_signal: lease.controller.signal,
      clickhouse_settings: settings as never,
      http_headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    });
    const tag = result.response_headers[EXCEPTION_TAG];
    const lines = new LineReader(result.stream as Readable, typeof tag === "string" ? tag : null);
    lease.lines = lines;
    return lines;
  }

  /**
   * A run's hold on a request: `queryId` names its statement in the server,
   * which ends it by `deadline` at the latest; `lingering` is told how a
   * stop ended.
   */
  #lease(queryId: string, deadline: number, lingering?: RunOptions["lingering"]): Lease {
    const lease: Lease = {
      queryId,
      controller: new AbortController(),
      lines: null,
      complete: false,
      deadline,
      lingering,
      stopped: null,
      ended: null,
    };
    this.#leases.add(lease);
    return lease;
  }

  /**
   * Stops a run's statement in the server, once: the request is aborted at
   * once, which frees its connection, and `KILL QUERY` by the statement's id
   * asks the server to confirm it ended. The caller is not held up; how the
   * stop ended goes to the lease's `lingering`.
   */
  #stop(lease: Lease): Promise<StopOutcome> {
    if (lease.stopped === null) {
      lease.controller.abort();
      lease.lines?.destroy();
      const attempt = this.#kill(lease.queryId);
      this.#kills.add(attempt);
      void attempt.then(() => this.#kills.delete(attempt));
      // A stop the server did not confirm counts until the statement's own time limit has
      // passed. Either way the statement has ended by then, and its record is asked for.
      lease.stopped = attempt.then(async (outcome) => {
        const settled = outcome.confirmed ? outcome : await waitedOut(lease.deadline, outcome);
        lease.ended?.();
        return settled;
      });
      lease.lingering?.(lease.stopped);
    }
    return lease.stopped;
  }

  /**
   * Asks the server to stop the statement `queryId` and says how that went.
   * `KILL QUERY … SYNC` answers once the statements it stopped have ended,
   * one row each, and fails with `NOTHING_TO_KILL` when none by that id is
   * running: either way the statement has ended. A statement the server had
   * received but not yet started when its request was aborted is not in
   * its list yet; it starts and stops at its first check that the request
   * is gone (`cancel_http_readonly_queries_on_client_close`).
   */
  async #kill(queryId: string): Promise<StopOutcome> {
    const killer: Lease = {
      queryId: `novi-kill-${randomUUID()}`,
      controller: new AbortController(),
      lines: null,
      complete: false,
      deadline: Date.now() + KILL_GRACE_MS,
      lingering: undefined,
      stopped: null,
      ended: null,
    };
    const timer = setTimeout(() => killer.controller.abort(), KILL_GRACE_MS);
    timer.unref();
    try {
      const lines = await this.#send(
        killer,
        "KILL QUERY WHERE query_id = {p1:String} SYNC",
        [queryId],
        { readonly: 2, default_format: "JSONCompactEachRowWithProgress" },
        this.#killer,
      );
      let status = -1;
      const unfinished = new Set<string>();
      for (;;) {
        const message = await lines.next(OWN_LINE_BYTES);
        if (message === null) break;
        if (message === TOO_LONG) throw new Error("its answer was too long to read");
        if (message.meta !== undefined) {
          status = message.meta.findIndex((column) => column.name === "kill_status");
        }
        const value = message.row?.[status];
        if (message.row !== undefined && value !== "finished") unfinished.add(String(value));
      }
      killer.complete = true;
      if (unfinished.size === 0) return CONFIRMED;
      return unconfirmed(
        `ClickHouse answered the request to stop the statement with ${[...unfinished].join(", ")}; Novi waited out the statement's own time limit.`,
      );
    } catch (error) {
      if (errorField(error, "code") === NOTHING_TO_KILL) return CONFIRMED;
      const why = killer.controller.signal.aborted
        ? `ClickHouse did not answer the request to stop the statement within ${KILL_GRACE_MS / 1000} seconds`
        : `ClickHouse refused the request to stop the statement: ${messageOf(this.#translate(error))}`;
      return unconfirmed(`${why}. Novi waited out the statement's own time limit.`);
    } finally {
      clearTimeout(timer);
      if (!killer.complete) killer.controller.abort();
    }
  }

  /**
   * Gives back what a run holds: its request read to the end, or stopped.
   * A stop frees the request at once; the statement's end is accounted for
   * through `lingering`.
   */
  async #release(lease: Lease): Promise<void> {
    if (!lease.complete) void this.#stop(lease);
    this.#leases.delete(lease);
  }

  /**
   * What the statement `queryId` read, from the server's query log, once it
   * has ended other than at the end of its rows (stopped, cut, failed). The
   * log is written a few seconds after a statement ends, so it is asked
   * again, less often each time, for up to `QUERY_LOG_WAIT_MS`, on the
   * connections kept for stops. Null where it has no entry by then (the
   * log may be off, or not readable by this user).
   */
  async #loggedRead(queryId: string): Promise<{ rows: number; bytes: number } | null> {
    const until = Date.now() + QUERY_LOG_WAIT_MS;
    for (
      let wait = 250;
      !this.#closed && Date.now() + wait <= until;
      wait = Math.min(wait * 2, 4000)
    ) {
      await new Promise((resolve) => setTimeout(resolve, wait).unref());
      try {
        const [row] = await this.#rows(
          `SELECT read_rows, read_bytes FROM system.query_log
           WHERE event_date >= yesterday() AND query_id = {p1:String} AND type != 'QueryStart'
           LIMIT 1`,
          [queryId],
          this.#killer,
        );
        if (row !== undefined) return { rows: Number(row[0]), bytes: Number(row[1]) };
      } catch {
        return null;
      }
    }
    return null;
  }

  /** Every row of a statement of Novi's own (the catalog, the version). */
  async #rows(
    text: string,
    params: readonly SqlParam[] = [],
    client: ClickHouseClient = this.#client,
  ): Promise<unknown[][]> {
    const lease = this.#lease(runLabel(randomUUID()), Date.now() + INTROSPECT_TIMEOUT_MS);
    const timer = setTimeout(() => lease.controller.abort(), INTROSPECT_TIMEOUT_MS);
    timer.unref();
    try {
      const lines = await this.#send(
        lease,
        text,
        params,
        this.#statementSettings({ max_execution_time: INTROSPECT_TIMEOUT_MS / 1000 }),
        client,
      );
      const rows: unknown[][] = [];
      for (;;) {
        const message = await lines.next(OWN_LINE_BYTES);
        if (message === null) break;
        if (message === TOO_LONG) {
          throw unavailable("ClickHouse's catalog holds an entry too large to read.");
        }
        if (message.row !== undefined) rows.push(message.row);
      }
      lease.complete = true;
      return rows;
    } catch (error) {
      throw this.#translate(error);
    } finally {
      clearTimeout(timer);
      await this.#release(lease);
    }
  }

  async test(): Promise<{ version: string }> {
    checkSession(this.#context.session);
    // With every setting a query runs with, so a profile that forbids one says so here.
    const [row] = await this.#rows("SELECT version()");
    const version = String(row?.[0] ?? "");
    const [major, minor] = version.split(".").map(Number);
    if (
      major === undefined ||
      minor === undefined ||
      major < OLDEST[0] ||
      (major === OLDEST[0] && minor < OLDEST[1])
    ) {
      throw unavailable(
        `This server runs ClickHouse ${version}; Novi needs ${OLDEST.join(".")} or later.`,
      );
    }
    return { version: `ClickHouse ${version}` };
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const schemas =
      options.schemas === undefined || options.schemas.length === 0 ? null : [...options.schemas];
    // Databases and names compare as ClickHouse orders them, so a listing goes on after `after`.
    let after: [string, string] = options.after
      ? [options.after.schema ?? "", options.after.name]
      : ["", ""];
    while (true) {
      if (options.signal?.aborted) {
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      }
      const page = await this.#catalogPage(schemas, after);
      if (page.length === 0) return;
      yield page;
      const last = page[page.length - 1];
      if (page.length < PAGE_SIZE || last === undefined) return;
      after = [last.schema ?? "", last.name];
    }
  }

  /** One page of tables after `after` (database, name), with their columns and keys. */
  async #catalogPage(
    schemas: string[] | null,
    after: [string, string],
  ): Promise<IntrospectedTable[]> {
    // One text parameter per schema: a parameter's value is sent escaped, which an array's
    // quoted items would be escaped by twice.
    const only =
      schemas === null
        ? ""
        : `AND database IN (${schemas.map((_, index) => `{p${index + 3}:String}`).join(", ")})`;
    const params: SqlParam[] = [after[0], after[1], ...(schemas ?? [])];
    const tables = await this.#rows(
      `SELECT database, name, engine, comment, total_rows, partition_key, sorting_key
       FROM system.tables
       WHERE database NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')
         AND NOT is_temporary
         AND (database, name) > ({p1:String}, {p2:String}) ${only}
       ORDER BY database, name
       LIMIT ${PAGE_SIZE}`,
      params,
    );
    if (tables.length === 0) return [];
    const first = tables[0] as unknown[];
    const last = tables[tables.length - 1] as unknown[];
    const columns = await this.#rows(
      `SELECT database, table, name, type, comment, is_in_partition_key
       FROM system.columns
       WHERE (database, table) >= ({p1:String}, {p2:String})
         AND (database, table) <= ({p3:String}, {p4:String})
       ORDER BY database, table, position`,
      [String(first[0]), String(first[1]), String(last[0]), String(last[1])],
    );
    const byTable = new Map<string, IntrospectedTable>();
    const keys = new Map<string, { partition: string; sorting: string }>();
    const result = tables.map((row) => {
      const [database, name, engine, comment, total, partition, sorting] = row as [
        string,
        string,
        string,
        string,
        string | null,
        string,
        string,
      ];
      const estimate = total === null ? null : Number(total);
      const table: IntrospectedTable = {
        schema: database,
        name,
        kind: kindOf(engine),
        description: comment === "" ? null : comment,
        rowEstimate: estimate !== null && Number.isFinite(estimate) ? estimate : null,
        columns: [],
        foreignKeys: [],
        partitionKey: [],
        sortKey: [],
      };
      const key = JSON.stringify([database, name]);
      byTable.set(key, table);
      keys.set(key, { partition, sorting });
      return table;
    });
    const partitioned = new Map<string, string[]>();
    for (const row of columns) {
      const [database, tableName, name, type, comment, inPartition] = row as [
        string,
        string,
        string,
        string,
        string,
        number,
      ];
      const key = JSON.stringify([database, tableName]);
      const table = byTable.get(key);
      if (table === undefined) continue;
      table.columns.push({
        name,
        databaseType: type,
        baseType: clickhouseBaseType(type),
        temporalStorage: clickhouseTemporalStorage(type),
        nullable: innerType(type).nullable,
        // ClickHouse's primary key is a prefix of the sort key, not unique.
        primaryKey: false,
        declaredPrimaryKey: false,
        position: table.columns.length,
        description: comment === "" ? null : comment,
      });
      if (Number(inPartition) === 1) partitioned.set(key, [...(partitioned.get(key) ?? []), name]);
    }
    for (const [key, table] of byTable) {
      const expressions = keys.get(key) as { partition: string; sorting: string };
      const names = new Set(table.columns.map((column) => column.name));
      table.sortKey = sortColumns(expressions.sorting, names);
      // The partition key's columns, in the order the expression names them.
      const position = (name: string) => expressions.partition.indexOf(name);
      table.partitionKey = (partitioned.get(key) ?? []).sort((a, b) => position(a) - position(b));
    }
    return result;
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "ClickHouse runs SQL statements only.");
    }
    checkSession(this.#context.session);
    const text = request.text;
    const params = request.params as SqlParam[];
    const kinds = Array.isArray(request.kinds) ? (request.kinds as ParamKind[]) : [];
    checkClauses(
      checkStatement(text, { lexer: CLICKHOUSE_LEXER, reads: READS, refusedWords: REFUSED }),
    );
    const label = runLabel(options.runId);
    const startedAt = Date.now();
    const control = new RunControl(options);
    control.throwIfStopped();
    const limit = RunControl.engineLimit(options, startedAt);
    const lease = this.#lease(label, startedAt + limit, options.lingering);
    control.onStop(() => {
      void this.#stop(lease);
    });
    // What the statement read: its progress as it goes, its totals at the
    // end of its rows, or from the query log once it ended otherwise.
    const report = options.reportRead;
    let reported: { rows: number; bytes: number } | null = null;
    const progress = (message: Message) => {
      if (message.progress === undefined) return;
      reported = {
        rows: Number(message.progress.read_rows),
        bytes: Number(message.progress.read_bytes),
      };
      report?.({ ...reported, billedBytes: null, final: false });
    };
    if (report !== undefined) {
      lease.ended = () => {
        void this.#loggedRead(label).then((read) => {
          if (read !== null) report({ ...read, billedBytes: null, final: true });
        });
      };
    }
    // The result limits are always Novi's: a profile's own would end a
    // result early without saying so. The row limit stops with `break`,
    // which returns at least the limit's rows before it stops, so a result
    // of fewer rows reached its end and one of as many is said to be cut.
    // There is no byte limit (see `capabilities.limits`). A limit on what is
    // read fails the statement (`read_overflow_mode` is `throw`), so the
    // profile's own stays when the run sets none.
    const rowLimit = options.maxRows ?? 0;
    const settings = this.#statementSettings({
      max_execution_time: limit / 1000,
      max_result_rows: rowLimit,
      max_result_bytes: 0,
      result_overflow_mode: "break",
      ...(options.maxReadBytes === undefined ? {} : { max_bytes_to_read: options.maxReadBytes }),
    });
    // What the run may still read bounds every line read, its columns' too.
    const meter = new ByteMeter(options.maxBytes);
    let lines: LineReader;
    let columns: RunColumn[];
    let readers: ((value: unknown) => DriverValue)[];
    try {
      lines = await untilStopped(
        this.#send(lease, text, params, settings, this.#client, kinds),
        control,
      );
      // The columns come first; progress may come before them.
      let meta: Message["meta"];
      for (;;) {
        const message = await untilStopped(lines.next(meter.rowLimit), control);
        if (message === null) throw new Error("ClickHouse sent no columns.");
        if (message === TOO_LONG) {
          throw new NoviError(
            "query-failed",
            "This result's columns take more to describe than its size limit allows. Ask for fewer columns.",
          );
        }
        progress(message);
        if (message.meta !== undefined) {
          meta = message.meta;
          break;
        }
      }
      columns = meta.map((column) => ({
        name: column.name,
        databaseType: column.type,
        baseType: clickhouseBaseType(column.type),
      }));
      readers = meta.map((column) => valueReader(column.type));
    } catch (error) {
      control.dispose();
      await this.#release(lease);
      throw control.settle(this.#translate(error));
    }
    let rows = 0;
    let end: RunEnd | null = null;
    const source: BatchSource = {
      read: async () => {
        if (end !== null) return end;
        const batch: DriverValue[][] = [];
        meter.begin();
        while (batch.length < ROWS_PER_BATCH) {
          const message = await lines.next(meter.rowLimit);
          if (message === null) {
            lease.complete = true;
            if (reported !== null) report?.({ ...reported, billedBytes: null, final: true });
            end = rowLimit > 0 && rows >= rowLimit ? cutBy("rows") : COMPLETE;
            break;
          }
          // A row past what the run may still read is not taken in.
          if (message === TOO_LONG) {
            end = cutBy("bytes");
            break;
          }
          progress(message);
          if (message.row === undefined) continue;
          rows++;
          const row = message.row.map((value, index) => (readers[index] ?? valueReaderOf)(value));
          batch.push(row);
          if (!meter.add(row)) break;
        }
        return batch.length > 0 ? batch : (end ?? COMPLETE);
      },
      release: () => this.#release(lease),
      translate: this.#translate,
    };
    return {
      columns,
      batches: new BatchStream(source, control, null),
      engineId: label,
    };
  }

  async close(): Promise<void> {
    // Runs in flight end at once: their requests are aborted, and their
    // statements killed; nothing new starts. The requests that stop them
    // are answered (or time out) before their connections close.
    for (const lease of this.#leases) void this.#stop(lease);
    this.#leases.clear();
    this.#closed = true;
    await Promise.all(this.#kills);
    await this.#client.close().catch(ignore);
    await this.#killer.close().catch(ignore);
    this.#agent.destroy();
    this.#killAgent.destroy();
  }
}

const valueReaderOf = valueReader("String");

/** The dialect's settings, as the server sends them. */
function sessionSettings(session: SessionNeeds): Record<string, string | number> {
  const settings: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(session.settings ?? {})) {
    settings[name] = typeof value === "boolean" ? (value ? 1 : 0) : value;
  }
  return settings;
}

/** Refuses what the dialect needs that ClickHouse has no means for. */
function checkSession(session: SessionNeeds): void {
  const functions = session.functions ?? [];
  if (functions.length > 0) {
    throw new NoviError(
      "unsupported",
      `ClickHouse has no functions to register (${functions.join(", ")}).`,
    );
  }
}

/** `FORMAT` is refused as a clause, not as the function `format(…)`. */
function checkClauses(statement: ReturnType<typeof checkStatement>): void {
  const tokens = statement.tokens;
  tokens.forEach((token, index) => {
    if (token.kind === "word" && token.text === "FORMAT" && tokens[index + 1]?.text !== "(") {
      throw new NoviError(
        "invalid-query",
        "Novi chooses how results come back. Remove the FORMAT clause.",
      );
    }
  });
}

/** The message for a settings profile that forbids a setting Novi sends. */
function profileForbids(message: string): NoviError {
  const name = /(?:setting|Setting)\s+'?`?([A-Za-z_][A-Za-z0-9_]*)/.exec(message)?.[1];
  const which = name === undefined ? "the settings" : `the setting ${name}`;
  return unavailable(
    `This user's settings profile forbids ${which}, which Novi sends with every query so that answers mean what they mean on other engines. Set readonly = 2 for the user, and allow the setting (Novi's documentation on connecting ClickHouse lists them).`,
  );
}

/**
 * The most values, and the longest field (a value as sent, or the
 * statement), in UTF-8 bytes, that ClickHouse's HTTP interface takes in a
 * form: its server settings `http_max_fields` and `http_max_field_value_size`,
 * which a request cannot raise. The dialect states the same limits.
 */
const MAX_FORM_VALUES = 1000;
const MAX_FIELD_BYTES = 131_072;

/** Refuses, before anything is sent, a statement ClickHouse's form would not take. */
function refuseUnsendable(text: string, values: readonly string[]): void {
  const encoder = new TextEncoder();
  if (values.length > MAX_FORM_VALUES) {
    throw new NoviError(
      "invalid-query",
      `This query uses ${values.length} values, more than ClickHouse accepts in one query (${MAX_FORM_VALUES}). Use fewer values in its lists.`,
    );
  }
  if (encoder.encode(text).length > MAX_FIELD_BYTES) {
    throw new NoviError(
      "invalid-query",
      "This query is longer than ClickHouse accepts (128 KiB). Use fewer custom columns, filters, or steps.",
    );
  }
  if (values.some((value) => encoder.encode(value).length > MAX_FIELD_BYTES)) {
    throw new NoviError(
      "invalid-query",
      "A value in this query is longer than ClickHouse accepts (128 KiB). Use a shorter value.",
    );
  }
}

/** One part of a `multipart/form-data` body. */
const part = (boundary: string, name: string, value: string): string =>
  `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;

/**
 * A parameter's value as the server reads one (its "escaped" text format):
 * `\N` for missing, backslash escapes for what would end the value.
 */
function paramText(value: SqlParam): string {
  if (value === null) return "\\N";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "nan";
    if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
    return String(value);
  }
  return escapeText(value);
}

const ESCAPES: Record<string, string> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
  "\u0000": "\\0",
  "'": "\\'",
};

const escapeText = (text: string): string => {
  let escaped = "";
  for (const char of text) escaped += ESCAPES[char] ?? char;
  return escaped;
};

/** What kind of relation an engine makes. */
function kindOf(engine: string): IntrospectedTable["kind"] {
  if (engine === "View") return "view";
  if (engine === "MaterializedView") return "materialized-view";
  if (
    /MergeTree$|^(Memory|Log|TinyLog|StripeLog|Distributed|Dictionary|Join|Set|Buffer|Merge|Null)$/.test(
      engine,
    )
  ) {
    return "table";
  }
  return "external";
}

/**
 * The columns of a sort key (`sorting_key`, as `a, b, toDate(c)`), in
 * order, up to the first part that is not a column of the table.
 */
function sortColumns(sorting: string, names: ReadonlySet<string>): string[] {
  const columns: string[] = [];
  let depth = 0;
  let current = "";
  const parts: string[] = [];
  for (const char of sorting) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  if (current.trim() !== "") parts.push(current);
  for (const raw of parts) {
    const name = raw.trim().replace(/^`(.*)`$/s, "$1");
    if (!names.has(name)) break;
    columns.push(name);
  }
  return columns;
}

/**
 * An HTTP agent whose sockets connect only to addresses the context has
 * checked (every new socket resolves and checks the host again), with the
 * TLS the form asks for, and whose idle sockets close before the server's
 * do.
 */
/** ClickHouse's error when no statement by an id is running. */
const NOTHING_TO_KILL = "785";

/** A client of the server that sends its requests through `agent`. */
function makeClient(settings: Settings, agent: http.Agent): ClickHouseClient {
  const scheme = settings.tls === "disable" ? "http" : "https";
  return createClient({
    url: `${scheme}://${settings.host}:${settings.port}`,
    username: settings.user,
    password: settings.password ?? "",
    database: settings.database,
    application: "Novi",
    http_agent: agent,
    // Novi's own limits end requests; the client's would cut a slow statement short.
    request_timeout: 2_147_483_647,
    // Errors reach Novi through the run; the client logs nothing of its own.
    log: { level: ClickHouseLogLevel.OFF },
  });
}

/** The connections to the server, at most `size` at once, each host checked as it connects. */
function makeAgent(settings: Settings, context: ConnectContext, size: number): http.Agent {
  const lookup = (
    hostname: string,
    options: { all?: boolean },
    callback: (...args: unknown[]) => void,
  ) => {
    context.resolveHost(hostname, settings.port).then(
      ({ address, family }) => {
        if (options.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
      (error: unknown) => callback(error),
    );
  };
  const common = {
    keepAlive: true,
    maxSockets: size,
    maxFreeSockets: size,
    lookup,
  };
  const agent =
    settings.tls === "disable"
      ? new http.Agent(common as http.AgentOptions)
      : new https.Agent({
          ...(common as https.AgentOptions),
          rejectUnauthorized: settings.tls === "verify",
          ...(settings.tls === "verify" && settings.ca !== undefined ? { ca: settings.ca } : {}),
        });
  // Whether each pooled connection is idle. Its listener is added once; each
  // statement only starts and stops the idle timer.
  const idle = new WeakMap<Socket, boolean>();
  agent.on("free", (socket: Socket) => {
    if (!idle.has(socket)) {
      socket.on("timeout", () => {
        if (idle.get(socket) === true) socket.destroy();
      });
    }
    idle.set(socket, true);
    socket.setTimeout(IDLE_SOCKET_MS);
  });
  const reuse = agent.reuseSocket.bind(agent);
  agent.reuseSocket = (socket, request) => {
    idle.set(socket as Socket, false);
    (socket as Socket).setTimeout(0);
    reuse(socket, request);
  };
  return agent;
}

/**
 * The response header that names the tag framing an error the server writes
 * after the response has begun (ClickHouse 25.11 and later). The tag is new
 * for every response and is not in the body until the error is, so no value
 * can imitate the frame.
 */
const EXCEPTION_TAG = "x-clickhouse-exception-tag";

/** One line of `JSONCompactEachRowWithProgress`. */
interface Message {
  meta?: { name: string; type: string }[];
  row?: unknown[];
  progress?: { read_rows: string; read_bytes: string };
}

/** What `LineReader` gives for a line longer than it was allowed to take in. */
const TOO_LONG = Symbol("too long");

/**
 * The response's lines, as messages. An error is read from the protocol's
 * own framing, never from what a row holds: the format's top-level
 * `exception` object (`http_write_exception_in_output_format`), or the block
 * newer servers write between `__exception__` lines carrying the response's
 * tag (`EXCEPTION_TAG`). Either fails the read, so a result cut short by an
 * error never looks complete. A line that is neither JSON nor that block is
 * a response Novi cannot read, and fails the read too.
 *
 * Each read takes in at most `limit` bytes of a line: a longer one is not
 * built (its pieces are dropped as they arrive past the limit) and the
 * reader stops there. Each piece of the response is scanned once, so a line
 * that arrives in many pieces costs time in proportion to its length.
 */
class LineReader {
  readonly #stream: Readable;
  readonly #iterator: AsyncIterator<Buffer>;
  readonly #decoder = new TextDecoder();
  /** The response's exception tag; null where the server sends none. */
  readonly #tag: string | null;
  /** The pieces of the line being read, and how many bytes they hold. */
  #pieces: Buffer[] = [];
  #held = 0;
  /** The piece being scanned, and where its unread part starts. */
  #piece: Buffer | null = null;
  #offset = 0;
  #done = false;

  constructor(stream: Readable, tag: string | null) {
    this.#stream = stream;
    this.#iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    this.#tag = tag;
  }

  /**
   * The next message; null once the response has ended; `TOO_LONG` for a
   * line of more than `limit` bytes, after which nothing more is read.
   */
  async next(limit: number): Promise<Message | null | typeof TOO_LONG> {
    for (;;) {
      const line = await this.#line(limit);
      if (line === null || line === TOO_LONG) return line;
      if (line === "") continue;
      if (line.startsWith("{")) return parse(line);
      throw await this.#failure(line, limit);
    }
  }

  /** The next line without its newline; null once the response has ended. */
  async #line(limit: number): Promise<string | null | typeof TOO_LONG> {
    for (;;) {
      const piece = this.#piece;
      if (piece !== null) {
        const newline = piece.indexOf(NEWLINE, this.#offset);
        const end = newline < 0 ? piece.length : newline;
        const part = piece.subarray(this.#offset, end);
        if (this.#held + part.length > limit) return this.#stop();
        if (newline < 0) {
          this.#piece = null;
          if (part.length > 0) {
            this.#pieces.push(part);
            this.#held += part.length;
          }
        } else {
          this.#offset = newline + 1;
          return this.#take(part);
        }
      }
      if (this.#done) return this.#held === 0 ? null : this.#take(Buffer.alloc(0));
      const { done, value } = await this.#iterator.next();
      if (done) this.#done = true;
      else {
        this.#piece = value;
        this.#offset = 0;
      }
    }
  }

  /** The line made of the pieces held and `last`, which ends it. */
  #take(last: Buffer): string {
    const bytes = this.#pieces.length === 0 ? last : Buffer.concat([...this.#pieces, last]);
    this.#pieces = [];
    this.#held = 0;
    return this.#decoder.decode(bytes);
  }

  /** Stops reading: what is held is dropped, and the response is not read further. */
  #stop(): typeof TOO_LONG {
    this.#pieces = [];
    this.#held = 0;
    this.#piece = null;
    this.#done = true;
    this.destroy();
    return TOO_LONG;
  }

  /**
   * The error a line that is not JSON begins: the server's tagged error
   * block (`\r`, `__exception__\r`, the tag, the message, the message's
   * length and the tag, `__exception__\r`), or else the line itself, which
   * older servers write as plain text.
   */
  async #failure(line: string, limit: number): Promise<Error> {
    const tag = this.#tag;
    const next = async () => {
      const read = await this.#line(limit);
      return read === TOO_LONG ? null : read;
    };
    if (tag !== null && (line === "\r" || line === "__exception__\r")) {
      const opening = line === "\r" ? await next() : line;
      if (opening === "__exception__\r" && (await next()) === `${tag}\r`) {
        const message: string[] = [];
        for (let read = 0; read < MAX_ERROR_LINES; read++) {
          const text = await next();
          if (text === null || text.endsWith(` ${tag}\r`)) break;
          message.push(text);
        }
        return serverError(message.join("\n"));
      }
    }
    return serverError(line);
  }

  destroy(): void {
    this.#stream.destroy();
  }
}

const NEWLINE = 0x0a;

/** The most lines of an error message the driver reads. */
const MAX_ERROR_LINES = 1000;

/** A line of JSON: one of the format's messages, or the exception object that ends a failed response. */
function parse(line: string): Message {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    throw serverError(line);
  }
  if (typeof message !== "object" || message === null) throw serverError(line);
  const exception = (message as { exception?: unknown }).exception;
  if (typeof exception === "string") throw serverError(exception);
  return message as Message;
}

/** An error the server wrote into the response, with its code (`Code: 395. DB::Exception: …`). */
function serverError(text: string): Error {
  const code = /^Code: (\d+)\./.exec(text.trim())?.[1];
  const message = text.trim();
  return code === undefined ? new Error(message) : Object.assign(new Error(message), { code });
}
