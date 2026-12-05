import type { ConnectionOptions } from "node:tls";
import { type FormSpec, type FormValue, NoviError } from "@novi/core";
import pg from "pg";
import Cursor from "pg-cursor";
import { BATCH_BYTES, ByteMeter } from "../../batch-bytes.ts";
import {
  choiceSetting,
  integerSetting,
  requiredText,
  secretSetting,
  textSetting,
} from "../../config.ts";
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
import { checkedSocket, connectChecked } from "../../net.ts";
import {
  type BatchSource,
  BatchStream,
  RunControl,
  runLabel,
  untilStopped,
} from "../../run-control.ts";
import { POSTGRES_LEXER } from "../../sql-lexer.ts";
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
import {
  postgresBaseType,
  postgresTemporalStorage,
  postgresTypeName,
  postgresTypeParser,
} from "./types.ts";

const BATCH_SIZE = 2000;
/** Rows of the first read, before the rows' size is known. */
const FIRST_READ = 64;
/** How long a cancel request may take to stop a statement before the connection is destroyed. */
const CANCEL_GRACE_MS = 1500;
/** The time limit for reading the catalog. */
const INTROSPECT_TIMEOUT_MS = 60_000;
const PAGE_SIZE = 100;

const TLS_MODES = ["disable", "require", "verify"] as const;
type TlsMode = (typeof TLS_MODES)[number];

/** The connection form PostgreSQL and MySQL share, with each engine's default port. */
export function serverForm(defaultPort: number, description?: string): FormSpec {
  return {
    sections: [
      {
        ...(description === undefined ? {} : { description }),
        controls: [
          {
            key: "host",
            kind: "text",
            label: "Host",
            help: "The database server's name or address, as Novi's server reaches it.",
            placeholder: "db.example.com",
            required: true,
          },
          {
            key: "port",
            kind: "number",
            label: "Port",
            min: 1,
            max: 65_535,
            integer: true,
            default: defaultPort,
          },
          {
            key: "database",
            kind: "text",
            label: "Database name",
            required: true,
          },
          {
            key: "user",
            kind: "text",
            label: "User name",
            help: "Use an account that can only read. Novi never writes, but an account that cannot makes sure.",
            required: true,
          },
          { key: "password", kind: "secret", label: "Password" },
        ],
      },
      {
        title: "Security",
        controls: [
          {
            key: "tls",
            kind: "choice",
            label: "Encryption (TLS)",
            options: [
              {
                value: "verify",
                label: "Encrypted and verified",
                help: "Checks that the server's certificate is valid for this host. The safest choice.",
              },
              {
                value: "require",
                label: "Encrypted",
                help: "Encrypts the connection without checking the server's certificate.",
              },
              {
                value: "disable",
                label: "Off",
                help: "Only for servers on a network you trust.",
              },
            ],
            default: "require",
          },
          {
            key: "caCertificate",
            kind: "secret",
            multiline: true,
            label: "CA certificate",
            help: "The certificate of the authority that signed the server's certificate, in PEM format (it starts with -----BEGIN CERTIFICATE-----). Leave it empty to trust the usual public authorities.",
            visibleWhen: { key: "tls", in: ["verify"] },
          },
        ],
      },
      {
        title: "Limits",
        controls: [
          {
            key: "maxConnections",
            kind: "number",
            label: "Connections at most",
            help: "How many connections Novi may open to this database at once.",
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
}

/** The settings a server connection form gives. */
export interface ServerSettings {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string | undefined;
  tls: TlsMode;
  ca: string | undefined;
  size: number;
}

/** Reads and checks a server connection form's value. */
export function readServerSettings(config: FormValue, defaultPort: number): ServerSettings {
  return {
    host: requiredText(config, "host", "Enter the host of the database server."),
    port: integerSetting(config, "port", defaultPort, { min: 1, max: 65_535, label: "The port" }),
    database: requiredText(config, "database", "Enter the name of the database."),
    user: requiredText(config, "user", "Enter the user name Novi signs in with."),
    password: secretSetting(config, "password"),
    tls: choiceSetting(config, "tls", TLS_MODES, "require"),
    ca: textSetting(config, "caCertificate"),
    size: integerSetting(config, "maxConnections", 5, {
      min: 1,
      max: 50,
      label: "Connections at most",
    }),
  };
}

/** Node's TLS options for a mode: none, encrypted only, or encrypted and verified. */
export function tlsOptions(settings: ServerSettings): ConnectionOptions | false {
  if (settings.tls === "disable") return false;
  if (settings.tls === "require") return { rejectUnauthorized: false };
  return settings.ca === undefined
    ? { rejectUnauthorized: true }
    : { rejectUnauthorized: true, ca: settings.ca };
}

/**
 * PostgreSQL and engines that speak its protocol, through `pg`. Each run is
 * one statement through the extended protocol, inside a read-only
 * transaction that is rolled back.
 */
export function postgresDriver(): Driver {
  return {
    id: "postgres",
    displayName: "PostgreSQL",
    form: serverForm(5432),
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      // A cancel request through the protocol; the statement then fails as
      // cancelled. One that does not stop in time has its connection destroyed.
      cancellation: "confirmed",
      readOnly: "transaction",
      binds: true,
      limits: { time: true, rows: false, bytes: false, read: false },
      billsByRead: false,
    },
    async connect(config, context) {
      return new PostgresConnection(readServerSettings(config, 5432), context);
    },
  };
}

const READS = new Set(["SELECT", "VALUES", "TABLE", "SHOW", "EXPLAIN"]);

const types = { getTypeParser: (oid: number) => postgresTypeParser(oid) };

/**
 * What every run sets first, inside its transaction, so `ROLLBACK` undoes
 * it. `label` names the run in `pg_stat_activity` and the server's log
 * (`application_name`); `runLabel` makes it safe to write.
 */
function preamble(timeoutMs: number, label = "Novi"): string {
  const limit = Math.max(1, Math.min(2_147_483_647, Math.floor(timeoutMs)));
  return [
    "BEGIN READ ONLY",
    `SET LOCAL application_name = '${label}'`,
    "SET LOCAL TimeZone = 'UTC'",
    "SET LOCAL DateStyle = 'ISO, YMD'",
    "SET LOCAL IntervalStyle = 'postgres'",
    "SET LOCAL extra_float_digits = 3",
    "SET LOCAL bytea_output = 'hex'",
    `SET LOCAL statement_timeout = ${limit}`,
  ].join("; ");
}

function readCursor(
  cursor: Cursor,
  rows: number,
): Promise<{ rows: unknown[][]; fields: pg.FieldDef[] }> {
  return new Promise((resolve, reject) => {
    cursor.read(rows, (error, read, result) => {
      if (error) reject(error);
      else resolve({ rows: read as unknown[][], fields: result.fields });
    });
  });
}

/** A client checked out for one run, and how far the run got. */
interface Lease {
  client: pg.PoolClient;
  cursor: Cursor | null;
  /** The read in flight, if any. */
  reading: Promise<unknown> | null;
  /** Whether the cursor failed (the server then ended its portal). */
  failed: boolean;
  /** Whether the cursor was read to its end. */
  complete: boolean;
  /** A cancel request on its way; settles once the server has it. */
  cancelling: Promise<void> | null;
}

const ignore = () => undefined;

class PostgresConnection implements Connection {
  readonly #settings: ServerSettings;
  readonly #context: ConnectContext;
  readonly #pool: pg.Pool;
  readonly #where: string;
  /** Clients checked out, so that `close` can end their runs. */
  readonly #leases = new Set<Lease>();

  constructor(settings: ServerSettings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
    this.#where = `${settings.host}:${settings.port}`;
    this.#pool = new pg.Pool({
      host: settings.host,
      port: settings.port,
      database: settings.database,
      user: settings.user,
      ...(settings.password === undefined ? {} : { password: settings.password }),
      ssl: tlsOptions(settings),
      max: settings.size,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
      application_name: "Novi",
      keepAlive: true,
      allowExitOnIdle: true,
      types,
      // Every new connection resolves and checks the host again.
      stream: () => checkedSocket(context),
    });
    // An idle connection the server closes is dropped by the pool; nothing else to do.
    this.#pool.on("error", ignore);
  }

  /** Maps a failure to a `NoviError` a person can act on, with secrets removed. */
  #translate = (error: unknown): unknown => {
    if (error instanceof NoviError) return error;
    const secrets = [this.#settings.password];
    const message = messageOf(error);
    const network = networkMessage(error, this.#where);
    if (network !== undefined) return unavailable(network);
    const tls = tlsMessage(error);
    if (tls !== undefined) return unavailable(tls);
    if (/does not support SSL/i.test(message)) {
      return unavailable(
        "The server does not accept encrypted connections. Turn encryption off for this data source, or enable TLS on the server.",
      );
    }
    if (/timeout expired|timeout exceeded|connection timeout/i.test(message)) {
      return unavailable(
        `Novi could not connect to ${this.#where} in time. Check the host and port, and that a firewall lets Novi's server through.`,
      );
    }
    if (/Connection terminated|connection.*closed/i.test(message)) {
      return unavailable(
        "The connection to the database closed unexpectedly. Try again; if it keeps happening, check the server's logs.",
      );
    }
    const code = errorField(error, "code");
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      switch (code) {
        case "28P01":
        case "28000":
          return unavailable(
            "The database refused the user name or password. Check them, and that this user may connect from Novi's server.",
          );
        case "3D000":
          return unavailable(
            `There is no database named "${this.#settings.database}" on the server. Check the database name.`,
          );
        case "53300":
          return unavailable(
            "The database server has too many connections open. Try again later, or lower the connections other programs use.",
          );
        case "57P03":
          return unavailable(
            "The database server is starting up or shutting down. Try again in a moment.",
          );
        case "25006":
          return notReadOnly();
        case "57014":
          return new NoviError(
            "query-timeout",
            "The query took longer than allowed and was stopped. Narrow it with filters, or ask an administrator to raise the time limit.",
          );
        case "42601":
          if (/multiple commands/i.test(message)) return multipleStatements();
          break;
        default:
          if (code.startsWith("08")) {
            return unavailable(
              "The connection to the database failed. Try again; if it keeps happening, check the server's logs.",
            );
          }
      }
      return queryFailed(redact(message, secrets), { code });
    }
    return unavailable(redact(`Novi could not use the database: ${message}`, secrets));
  };

  /** A client from the pool; waiting for one ends if the run is stopped. */
  async #acquire(control?: RunControl): Promise<Lease> {
    const connecting = this.#pool.connect();
    let client: pg.PoolClient;
    try {
      client = control === undefined ? await connecting : await untilStopped(connecting, control);
    } catch (error) {
      // A client that arrives after the run was stopped goes straight back.
      connecting.then((late) => late.release(), ignore);
      throw this.#translate(error);
    }
    // A checked-out client reports socket errors as events; the run sees them as failures.
    client.on("error", ignore);
    const lease: Lease = {
      client,
      cursor: null,
      reading: null,
      failed: false,
      complete: false,
      cancelling: null,
    };
    this.#leases.add(lease);
    return lease;
  }

  /**
   * Gives a client back clean: the cursor closed, the transaction rolled back
   * (which undoes every `SET`), and `DISCARD ALL` for what a rollback keeps
   * (advisory locks, prepared statements). A client that cannot be cleaned
   * is destroyed.
   */
  async #finish(lease: Lease): Promise<void> {
    const { client } = lease;
    try {
      // A read still in flight (the run was stopped) ends once the cancel
      // request or the grace timer has acted; a failed read leaves no portal.
      if (lease.reading !== null) {
        await lease.reading.then(ignore, () => {
          lease.failed = true;
        });
        lease.reading = null;
      }
      // The server signals the backend before it closes the cancel request's
      // connection; waiting for that means the cancel cannot land on a later
      // statement (an idle backend ignores it).
      if (lease.cancelling !== null) await lease.cancelling;
      if (lease.cursor !== null && !lease.complete && !lease.failed) {
        await withTimeout(lease.cursor.close(), 5000);
      }
      await withTimeout(client.query("ROLLBACK"), 5000);
      await withTimeout(client.query("DISCARD ALL"), 5000);
      client.off("error", ignore);
      client.release();
    } catch {
      client.off("error", ignore);
      client.release(true);
    } finally {
      this.#leases.delete(lease);
    }
  }

  /**
   * Stops the statement on `lease`: a cancel request through the protocol,
   * and if the statement is still running after a grace period, the
   * connection is destroyed. Between reads nothing runs in the database, so
   * nothing is sent: the run is simply released.
   */
  #stop(lease: Lease): void {
    if (lease.reading === null) return;
    const { client } = lease;
    const ids = client as unknown as { processID?: unknown; secretKey?: unknown };
    if (typeof ids.processID === "number" && typeof ids.secretKey === "number") {
      lease.cancelling = sendCancel(this.#context, this.#settings, ids.processID, ids.secretKey);
    }
    const timer = setTimeout(() => {
      if (lease.reading !== null) client.connection.stream.destroy();
    }, CANCEL_GRACE_MS);
    timer.unref();
  }

  async test(): Promise<{ version: string }> {
    const lease = await this.#acquire();
    try {
      const result = await lease.client.query<{ version: string }>("SELECT version() AS version");
      return { version: String(result.rows[0]?.version ?? "PostgreSQL") };
    } catch (error) {
      throw this.#translate(error);
    } finally {
      await this.#finish(lease);
    }
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const schemas =
      options.schemas === undefined || options.schemas.length === 0 ? null : [...options.schemas];
    let after: [string, string] = ["", ""];
    while (true) {
      if (options.signal?.aborted)
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      const lease = await this.#acquire();
      let page: IntrospectedTable[];
      try {
        await lease.client.query(preamble(INTROSPECT_TIMEOUT_MS));
        page = await readCatalogPage(lease.client, schemas, after);
      } catch (error) {
        throw this.#translate(error);
      } finally {
        await this.#finish(lease);
      }
      if (page.length === 0) return;
      yield page;
      const last = page[page.length - 1];
      if (page.length < PAGE_SIZE || last === undefined) return;
      after = [last.schema ?? "", last.name];
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "PostgreSQL runs SQL statements only.");
    }
    const text = request.text;
    const params = request.params as SqlParam[];
    checkStatement(text, { lexer: POSTGRES_LEXER, reads: READS });
    const label = runLabel(options.runId);
    const startedAt = Date.now();
    const control = new RunControl(options);
    let lease: Lease;
    try {
      lease = await this.#acquire(control);
    } catch (error) {
      control.dispose();
      throw control.settle(error);
    }
    control.onStop(() => this.#stop(lease));
    let first: { rows: unknown[][]; fields: pg.FieldDef[] };
    // Reads are sized from the rows read so far, so a batch holds about
    // BATCH_BYTES; rows a read brought beyond a batch wait for the next.
    const meter = new ByteMeter(options.maxBytes);
    const sizes = { rows: 0, bytes: 0 };
    const pending: DriverValue[][] = [];
    const take = (rows: unknown[][]): DriverValue[][] => {
      pending.push(...(rows as DriverValue[][]));
      meter.begin();
      let count = 0;
      while (count < pending.length) {
        const more = meter.add(pending[count] as DriverValue[]);
        count++;
        if (!more) break;
      }
      sizes.rows += count;
      sizes.bytes += meter.batchBytes;
      return pending.splice(0, count);
    };
    const readSize = () => {
      const average = sizes.rows === 0 ? 0 : sizes.bytes / sizes.rows;
      return average === 0
        ? BATCH_SIZE
        : Math.max(1, Math.min(BATCH_SIZE, Math.floor(BATCH_BYTES / average)));
    };
    try {
      await untilStopped(
        lease.client.query(preamble(RunControl.engineLimit(options, startedAt), label)),
        control,
      );
      // No await between this check and the read, so a stop either came
      // before (and this throws) or finds the read in flight (and cancels it).
      control.throwIfStopped();
      const cursor = lease.client.query(new Cursor(text, [...params], { rowMode: "array", types }));
      lease.cursor = cursor;
      const reading = readCursor(cursor, FIRST_READ);
      lease.reading = reading;
      first = await untilStopped(reading, control);
      lease.reading = null;
      lease.complete = first.rows.length < FIRST_READ;
    } catch (error) {
      if (control.reason === null) lease.failed = lease.cursor !== null;
      control.dispose();
      const finishing = this.#finish(lease);
      if (control.reason === null) await finishing;
      throw control.settle(this.#translate(error));
    }
    const columns: RunColumn[] = first.fields.map((field) => ({
      name: field.name,
      databaseType: postgresTypeName(field.dataTypeID),
      baseType: postgresBaseType(field.dataTypeID),
    }));
    const source: BatchSource = {
      read: async () => {
        if (pending.length > 0) return take([]);
        if (lease.complete || lease.cursor === null) return null;
        const size = readSize();
        const reading = readCursor(lease.cursor, size);
        lease.reading = reading;
        try {
          const next = await untilStopped(reading, control);
          lease.reading = null;
          if (next.rows.length < size) lease.complete = true;
          return next.rows.length === 0 ? null : take(next.rows);
        } catch (error) {
          if (control.reason === null) {
            lease.reading = null;
            lease.failed = true;
          }
          throw error;
        }
      },
      release: () => this.#finish(lease),
      translate: this.#translate,
    };
    return {
      columns,
      batches: new BatchStream(source, control, take(first.rows)),
      engineId: label,
    };
  }

  async close(): Promise<void> {
    // Runs in flight end at once: their connections are cut, which fails
    // their reads, and they give the clients back destroyed.
    for (const lease of this.#leases) {
      if (lease.reading !== null) lease.client.connection.stream.destroy();
    }
    await withTimeout(this.#pool.end(), 5000).catch(ignore);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out cleaning up the connection.")), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Sends PostgreSQL's cancel request for a backend: a new connection to the
 * same (checked) address carrying the backend's process id and secret key.
 * Settles when the server closes that connection (it has signalled the
 * backend by then), or after the grace period. Errors are ignored; the grace
 * timer destroys the run's connection if the cancel does not take.
 */
function sendCancel(
  context: ConnectContext,
  settings: ServerSettings,
  processId: number,
  secretKey: number,
): Promise<void> {
  const message = Buffer.alloc(16);
  message.writeInt32BE(16, 0);
  message.writeInt32BE(80_877_102, 4);
  message.writeInt32BE(processId, 8);
  message.writeInt32BE(secretKey, 12);
  const socket = connectChecked(context, settings.host, settings.port);
  socket.setTimeout(CANCEL_GRACE_MS, () => socket.destroy());
  socket.on("error", ignore);
  socket.on("connect", () => socket.end(message));
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

const RELATIONS = `
SELECT c.oid::int8 AS oid, n.nspname AS schema, c.relname AS name, c.relkind AS kind,
       obj_description(c.oid, 'pg_class') AS description,
       CASE WHEN c.relkind IN ('r', 'm') AND c.reltuples >= 0 THEN c.reltuples::float8 END AS estimate,
       (SELECT array_agg(a.attname ORDER BY k.ord)
          FROM pg_catalog.pg_partitioned_table pt
          CROSS JOIN LATERAL unnest(pt.partattrs::int2[]) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = pt.partrelid AND a.attnum = k.attnum
         WHERE pt.partrelid = c.oid) AS partition_key
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND NOT c.relispartition
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_toast%'
  AND n.nspname NOT LIKE 'pg\\_temp\\_%'
  AND has_schema_privilege(n.oid, 'USAGE')
  AND has_any_column_privilege(c.oid, 'SELECT')
  AND ($1::text[] IS NULL OR n.nspname = ANY($1::text[]))
  AND (n.nspname, c.relname) > ($2::text, $3::text)
ORDER BY n.nspname, c.relname
LIMIT ${PAGE_SIZE}`;

const COLUMNS = `
SELECT a.attrelid::int8 AS rel, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
       COALESCE(base.oid, t.oid)::int8 AS type_oid,
       COALESCE(base.typcategory, t.typcategory) AS category,
       a.attnotnull AS not_null, col_description(a.attrelid, a.attnum) AS description
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
LEFT JOIN pg_catalog.pg_type base ON t.typtype = 'd' AND base.oid = t.typbasetype
WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attrelid, a.attnum`;

const PRIMARY_KEYS = `
SELECT con.conrelid::int8 AS rel, a.attname AS name
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
WHERE con.contype = 'p' AND con.conrelid = ANY($1::oid[])`;

const FOREIGN_KEYS = `
SELECT con.conrelid::int8 AS rel, a.attname AS column, fn.nspname AS ref_schema,
       fc.relname AS ref_table, fa.attname AS ref_column
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid
JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
JOIN pg_catalog.pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = con.confkey[1]
WHERE con.contype = 'f' AND cardinality(con.conkey) = 1 AND con.conrelid = ANY($1::oid[])
ORDER BY con.conname`;

const KINDS: Record<string, IntrospectedTable["kind"]> = {
  r: "table",
  p: "table",
  v: "view",
  m: "materialized-view",
  f: "external",
};

/** One page of tables after `after` (schema, name), with their columns and keys. */
async function readCatalogPage(
  client: pg.PoolClient,
  schemas: string[] | null,
  after: [string, string],
): Promise<IntrospectedTable[]> {
  type Row = Record<string, unknown>;
  const relations = (await client.query<Row>(RELATIONS, [schemas, after[0], after[1]])).rows;
  if (relations.length === 0) return [];
  const oids = relations.map((row) => String(row.oid));
  const [columns, primaryKeys, foreignKeys] = await Promise.all([
    client.query<Row>(COLUMNS, [oids]),
    client.query<Row>(PRIMARY_KEYS, [oids]),
    client.query<Row>(FOREIGN_KEYS, [oids]),
  ]);
  const primary = new Set(
    primaryKeys.rows.map((row) => `${String(row.rel)}\u0000${String(row.name)}`),
  );
  const byTable = new Map<string, IntrospectedTable>();
  const tables = relations.map((row) => {
    const estimate =
      row.estimate === null || row.estimate === undefined ? null : Number(row.estimate);
    const table: IntrospectedTable = {
      schema: String(row.schema),
      name: String(row.name),
      kind: KINDS[String(row.kind)] ?? "table",
      description: typeof row.description === "string" ? row.description : null,
      rowEstimate: estimate !== null && Number.isFinite(estimate) ? estimate : null,
      columns: [],
      foreignKeys: [],
      // Columns of the partition key; one written as an expression is left out.
      partitionKey: Array.isArray(row.partition_key) ? row.partition_key.map(String) : [],
      sortKey: [],
    };
    byTable.set(String(row.oid), table);
    return table;
  });
  for (const row of columns.rows) {
    const table = byTable.get(String(row.rel));
    if (table === undefined) continue;
    const oid = Number(row.type_oid);
    table.columns.push({
      name: String(row.name),
      databaseType: String(row.type),
      baseType: postgresBaseType(oid, String(row.category)),
      temporalStorage: postgresTemporalStorage(oid),
      nullable: row.not_null !== true,
      primaryKey: primary.has(`${String(row.rel)}\u0000${String(row.name)}`),
      declaredPrimaryKey: false,
      position: table.columns.length,
      description: typeof row.description === "string" ? row.description : null,
    });
  }
  for (const row of foreignKeys.rows) {
    byTable.get(String(row.rel))?.foreignKeys.push({
      column: String(row.column),
      references: {
        schema: String(row.ref_schema),
        table: String(row.ref_table),
        column: String(row.ref_column),
      },
      enforced: true,
    });
  }
  return tables;
}
