import { type FormValue, type Json, NoviError, type SessionNeeds } from "@novi/core";
import {
  errorField,
  invalidSetting,
  messageOf,
  networkMessage,
  redact,
  unavailable,
} from "../../errors.ts";
import type { LexerDialect } from "../../sql-lexer.ts";
import type {
  Connection,
  Driver,
  IntrospectedTable,
  IntrospectOptions,
  RunHandle,
  RunOptions,
  RunRequest,
} from "../../types.ts";
import { type WireEngine, WirePool } from "../postgres/wire.ts";
import {
  readServerSettings,
  type ServerFormOptions,
  type ServerSettings,
  serverForm,
} from "../server-settings.ts";
import {
  type CatalogContext,
  type CatalogPage,
  LATE_BINDING_COLUMNS,
  MATERIALIZED_VIEWS,
  readExternalPage,
  readLocalPage,
} from "./catalog.ts";
import {
  redshiftBaseType,
  redshiftRowBytes,
  redshiftTypeName,
  redshiftTypeParser,
} from "./types.ts";
import { readRecorded } from "./usage.ts";

/**
 * Amazon Redshift, provisioned or serverless, over its PostgreSQL wire
 * protocol (`WirePool`), rather than the Data API: the Data API caps a
 * result's size and a statement's, takes parameters only as text, and is
 * polled for results, so rows could not stream as they are read.
 *
 * Each run is one statement inside `BEGIN READ ONLY`, rolled back after,
 * with its label as the session's `query_group` (so an administrator finds
 * it in `SYS_QUERY_HISTORY.query_label` and can route Novi's runs to a WLM
 * queue) and `statement_timeout` a little above the run's own limit. Rows
 * are read through the protocol's cursor: Redshift materializes the whole
 * result on the leader node and hands it over a read at a time.
 */

/** The time limit for reading the catalog. */
const INTROSPECT_TIMEOUT_MS = 60_000;
/** The time limit for the statement that tests a connection. */
const TEST_TIMEOUT_MS = 15_000;

/**
 * The form's defaults. Redshift's certificates are issued by AWS
 * Certificate Manager, under Amazon's root authorities, which Node trusts,
 * so encryption is verified unless an administrator chooses otherwise.
 * Four connections leave a slot of the default WLM queue (five) to others.
 */
const FORM_OPTIONS: ServerFormOptions = {
  port: 5439,
  tls: "verify",
  host: "examplecluster.abc123xyz789.us-east-1.redshift.amazonaws.com",
  database: "dev",
  connections: 4,
};

/**
 * Redshift's SQL as the statement gate reads it: backslash escapes in every
 * string, `$$` strings, and nested block comments.
 */
const REDSHIFT_LEXER: LexerDialect = {
  backslashEscapes: "always",
  dollarQuotes: true,
  nestedComments: true,
  mysqlComments: false,
  bracketNames: false,
  backtickNames: false,
};

const READS = new Set(["SELECT", "SHOW", "EXPLAIN"]);

/**
 * The settings a dialect may ask a run's session for, which the driver
 * knows how to send; any other is refused.
 */
const SETTABLE = new Set([
  "timezone",
  "extra_float_digits",
  "enable_numeric_rounding",
  "enable_case_sensitive_identifier",
  "datestyle",
  "search_path",
]);

/**
 * The dialect's settings as `SET LOCAL` statements, or the refusal of a
 * setting or function the driver cannot apply. Values are written as SQL
 * text, so only plain words and numbers are accepted.
 */
export function sessionStatements(session: SessionNeeds): string[] {
  const functions = session.functions ?? [];
  if (functions.length > 0) {
    throw new NoviError(
      "unsupported",
      `Redshift has no functions to register for its dialect (${functions.join(", ")}).`,
    );
  }
  return Object.entries(session.settings ?? {}).map(([name, value]) => {
    // One schema, by its plain name: a list or a quoted name would be read as one name.
    if (
      name === "search_path" &&
      !(typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value))
    ) {
      throw new NoviError(
        "unsupported",
        "The Redshift driver sets search_path to one plain schema name only.",
      );
    }
    if (!SETTABLE.has(name)) {
      throw new NoviError(
        "unsupported",
        `The Redshift driver cannot set ${name}, which its dialect asks for.`,
      );
    }
    const written =
      typeof value === "boolean"
        ? value
          ? "on"
          : "off"
        : typeof value === "number"
          ? Number.isFinite(value)
            ? String(value)
            : null
          : /^[A-Za-z0-9_ ,./+:-]*$/.test(value)
            ? `'${value}'`
            : null;
    if (written === null) {
      throw new NoviError(
        "unsupported",
        `The Redshift driver cannot write the value of ${name} its dialect asks for.`,
      );
    }
    return `SET LOCAL ${name} TO ${written}`;
  });
}

/**
 * What every run sets first, inside its transaction, so `ROLLBACK` undoes
 * it: read-only, the run's label as its query group, Redshift's own time
 * limit, ISO dates, UTC, and the dialect's settings.
 */
export function redshiftPreamble(dialectSettings: readonly string[]) {
  return (timeoutMs: number, label: string): string => {
    const limit = Math.max(1, Math.min(2_147_483_647, Math.floor(timeoutMs)));
    return [
      "BEGIN READ ONLY",
      `SET LOCAL query_group TO '${label}'`,
      `SET LOCAL statement_timeout TO ${limit}`,
      "SET LOCAL datestyle TO 'ISO, MDY'",
      "SET LOCAL timezone TO 'UTC'",
      ...dialectSettings,
    ].join("; ");
  };
}

/** The settings of Redshift's form: the server form's, with the host checked. */
export function readRedshiftSettings(config: FormValue): ServerSettings {
  const settings = readServerSettings(config, FORM_OPTIONS);
  // The console shows an endpoint as host:port/database.
  if (/[:/]/.test(settings.host)) {
    throw invalidSetting(
      "Enter the endpoint's host alone, without :5439/dev after it. The port and the database have their own fields.",
    );
  }
  return settings;
}

/** Redshift's message for sort-based aggregates of different values in one statement. */
const SORT_AGGREGATES = /within group ORDER BY clauses for aggregate functions must be the same/i;

const details = (message: string, code: unknown, secrets: readonly (string | undefined)[]) => {
  const result: Record<string, Json> = { databaseMessage: redact(message, secrets) };
  if (typeof code === "string" || typeof code === "number") result.databaseCode = String(code);
  return { details: result };
};

/**
 * Redshift's own errors, from the fields of the protocol's error (its
 * SQLSTATE `code` and `message`), never from rows. Undefined for errors the
 * protocol's common translation reads.
 */
export function redshiftError(error: unknown, settings: ServerSettings): NoviError | undefined {
  const message = messageOf(error);
  const code = errorField(error, "code");
  const where = `${settings.host}:${settings.port}`;
  const secrets = [settings.password];
  // What a paused cluster, or a workgroup still starting, looks like from outside.
  const unreachable =
    typeof code === "string" &&
    ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"].includes(code);
  if (unreachable || /timeout expired/i.test(message)) {
    const first =
      (unreachable ? networkMessage(error, where) : undefined) ??
      `Novi could not connect to ${where} in time. Check the host and port, and that the cluster's security group lets Novi's server in.`;
    return unavailable(
      `${first} A paused cluster accepts no connections until it is resumed; a serverless workgroup can take a moment to start.`,
    );
  }
  if (/usage limit/i.test(message)) {
    return unavailable(
      "Redshift turned off queries for this workgroup or cluster: it reached a usage limit. Ask an administrator to raise the limit.",
    );
  }
  if (/connection limit .* exceeded|too many connections/i.test(message)) {
    return unavailable(
      "Redshift has as many connections open as it allows. Try again later, or lower the connections other programs use.",
    );
  }
  if (code === "42501" || /permission denied/i.test(message)) {
    return new NoviError(
      "forbidden",
      "The database user Novi signs in with may not read this. Ask an administrator to grant it.",
      details(message, code, secrets),
    );
  }
  if (SORT_AGGREGATES.test(message)) {
    return new NoviError(
      "query-failed",
      "Redshift computes medians and percentiles of only one value per step of a question. Keep those of one column, or put the others in a question of their own.",
      details(message, code, secrets),
    );
  }
  if (/not supported on Redshift tables|leader node/i.test(message)) {
    return new NoviError(
      "query-failed",
      "This query uses a function that Redshift runs only on its leader node, together with a table, which Redshift cannot do. Use the function on its own, or another function.",
      details(message, code, secrets),
    );
  }
  if (/\bWLM\b|query monitoring rule|abort action/i.test(message)) {
    return new NoviError(
      "query-cancelled",
      "Redshift's workload management stopped this query (a rule or a time limit of its queue). Narrow the query with filters, or ask an administrator about the queue's rules.",
      details(message, code, secrets),
    );
  }
  if (code === "57014") {
    // Novi's own stops are reported as such before this is read; this is
    // a cancel from elsewhere, or Redshift's own limit on the statement.
    return new NoviError(
      "query-cancelled",
      "Redshift stopped the query before it finished: an administrator cancelled it, or it ran past the database's time limit. Try again; if it keeps happening, ask an administrator.",
      details(message, code, secrets),
    );
  }
  return undefined;
}

/** Redshift's form and capabilities; runs go through `WirePool`. */
export function redshiftDriver(): Driver {
  return {
    id: "redshift",
    displayName: "Amazon Redshift",
    form: serverForm(FORM_OPTIONS),
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      // Declared, never enforced: reported with `enforced: false`.
      foreignKeys: true,
      // A cancel request through the protocol: the statement fails as
      // cancelled, at Redshift's own time limit at the latest, and the run
      // keeps its place until then.
      cancellation: "confirmed",
      readOnly: "transaction",
      binds: true,
      // Redshift has a time limit for a statement (`statement_timeout`), and
      // no limit on a result that stops rather than fails.
      limits: { time: true, rows: false, bytes: false, read: false },
      // Provisioned clusters bill by the hour and serverless by compute
      // time; only Spectrum bills by data read.
      billsByRead: false,
    },
    async connect(config, context) {
      const settings = readRedshiftSettings(config);
      let statements: string[] = [];
      let refusal: NoviError | null = null;
      try {
        statements = sessionStatements(context.session);
      } catch (error) {
        refusal = error instanceof NoviError ? error : new NoviError("internal", messageOf(error));
      }
      const engine: WireEngine = {
        displayName: "Redshift",
        lexer: REDSHIFT_LEXER,
        reads: READS,
        parser: redshiftTypeParser,
        column: (oid) => ({ databaseType: redshiftTypeName(oid), baseType: redshiftBaseType(oid) }),
        preamble: redshiftPreamble(statements),
        // A rollback undoes every SET LOCAL, and a run can hold nothing else.
        reset: [],
        translate: redshiftError,
        // Redshift ends a cancelled statement, or ends it at statement_timeout.
        cancelGraceMs: null,
        rowBytes: redshiftRowBytes,
        // Redshift records what a statement read once it has ended.
        recordedRead: readRecorded,
      };
      return new RedshiftConnection(new WirePool(settings, context, engine), refusal);
    },
  };
}

class RedshiftConnection implements Connection {
  readonly #wire: WirePool;
  /** Why the dialect's session cannot be set up, checked before any work. */
  readonly #refusal: NoviError | null;

  constructor(wire: WirePool, refusal: NoviError | null) {
    this.#wire = wire;
    this.#refusal = refusal;
  }

  #check(): void {
    if (this.#refusal !== null) throw this.#refusal;
  }

  async test(): Promise<{ version: string }> {
    this.#check();
    const version = await this.#wire.session(TEST_TIMEOUT_MS, async (client) => {
      const result = await client.query<{ version: string }>("SELECT version() AS version");
      return String(result.rows[0]?.version ?? "");
    });
    const redshift = /Redshift [0-9.]+/.exec(version);
    if (redshift === null) {
      throw unavailable(
        "This server is not Amazon Redshift. Choose the engine the server runs (PostgreSQL, for one that is).",
      );
    }
    return { version: `Amazon ${redshift[0]}` };
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    this.#check();
    const schemas =
      options.schemas === undefined || options.schemas.length === 0 ? null : [...options.schemas];
    let late: Promise<Record<string, unknown>[]> | null = null;
    let materialized: Promise<ReadonlySet<string>> | null = null;
    const context: CatalogContext = {
      lateBinding: () => {
        late ??= this.#wire.session(INTROSPECT_TIMEOUT_MS, async (client) => {
          return (await client.query<Record<string, unknown>>(LATE_BINDING_COLUMNS)).rows;
        });
        return late;
      },
      // A user who owns no materialized view, and may not see others' in
      // SVV_MV_INFO, sees them as views.
      materialized: () => {
        materialized ??= this.#wire
          .session(INTROSPECT_TIMEOUT_MS, async (client) => {
            const rows = (await client.query<Record<string, unknown>>(MATERIALIZED_VIEWS)).rows;
            return new Set(rows.map((row) => `${String(row.schema)}\u0000${String(row.name)}`));
          })
          .catch(() => new Set<string>());
        return materialized;
      },
    };
    const phases: ((after: [string, string]) => Promise<CatalogPage>)[] = [
      (after) =>
        this.#wire.session(INTROSPECT_TIMEOUT_MS, (client) =>
          readLocalPage(client, schemas, after, context),
        ),
      (after) =>
        this.#wire.session(INTROSPECT_TIMEOUT_MS, (client) =>
          readExternalPage(client, schemas, after),
        ),
    ];
    for (const readPage of phases) {
      let after: [string, string] | null = ["", ""];
      while (after !== null) {
        if (options.signal?.aborted) {
          throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
        }
        const page: CatalogPage = await readPage(after);
        if (page.tables.length > 0) yield page.tables;
        after = page.next;
      }
    }
  }

  run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    this.#check();
    return this.#wire.run(request, options);
  }

  close(): Promise<void> {
    return this.#wire.close();
  }
}
