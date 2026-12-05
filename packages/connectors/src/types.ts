import type { BaseType, FormSpec, FormValue, TemporalStorage } from "@novi/core";

/**
 * The driver contract: what a data source engine implements, and what the
 * server calls. A driver is registered under an id; `connect` opens a pool
 * for one data source.
 */

export interface DriverCapabilities {
  /** Whether it runs SQL compiled from structured queries. */
  structured: boolean;
  /** Whether people may write queries in its own language. */
  native: boolean;
  /** Whether tables live in schemas. */
  schemas: boolean;
  /** Whether it reports foreign keys. */
  foreignKeys: boolean;
  /** Whether cancelling a run stops the work in the database. */
  cancellation: boolean;
  /**
   * How firmly it keeps a run from writing: each statement in a read-only
   * transaction that is rolled back; a connection the engine opened
   * read-only; or not at all (the credentials are then the only limit).
   */
  readOnly: "transaction" | "connection" | "none";
}

/** What the operator allows connections to reach. The server supplies it; drivers must use it. */
export interface ConnectContext {
  /**
   * Checks that a host may be connected to, on the address it resolves to,
   * and returns that address to connect to. Throws a `NoviError` otherwise.
   */
  resolveHost(host: string, port: number): Promise<{ address: string; family: 4 | 6 }>;
  /**
   * Checks that a file may be opened: it resolves symlinks and requires the
   * real path to be under an allowed directory. Returns the real path;
   * throws a `NoviError` otherwise.
   */
  resolveFile(path: string): Promise<string>;
  /**
   * The zone a date and time without one is read in, and so the zone local
   * values are converted from. `UTC` unless the data source says otherwise.
   */
  sourceTimeZone: string;
}

export interface Driver {
  /** Its registry id, stored on each data source (`postgres`, `sqlite`). */
  id: string;
  /** Its name in the list of engines ("PostgreSQL"). */
  displayName: string;
  /** The id of the dialect in `@novi/sql` that writes its SQL; null if it takes no SQL. */
  dialect: string | null;
  /** The connection form. Controls of kind `secret` are stored encrypted. */
  form: FormSpec;
  capabilities: DriverCapabilities;
  /**
   * Opens a pool for one data source. `config` is the form's value with
   * secrets in place. It does not have to reach the database yet: `test`
   * does that.
   */
  connect(config: FormValue, context: ConnectContext): Promise<Connection>;
}

export interface Connection {
  /**
   * Reaches the database and signs in. Failures are `NoviError`s of code
   * `datasource-unavailable` whose message says what to check (the host,
   * the port, the password, TLS).
   */
  test(): Promise<{ version: string }>;
  /** The tables and views people can read, a batch at a time. */
  introspect(options?: IntrospectOptions): AsyncIterable<IntrospectedTable[]>;
  /**
   * Runs one statement. Resolves once the engine has accepted it and its
   * columns are known; rows then arrive through `batches`.
   *
   * - More than one statement is refused (`invalid-query`), and so is a
   *   statement that would write or change the session, where the driver
   *   can tell (`capabilities.readOnly` says how firmly it can).
   * - Aborting `options.signal` stops the work in the database, or destroys
   *   the connection, and ends `batches` with a `NoviError` of code
   *   `query-cancelled`. `timeoutMs` does the same with `query-timeout`.
   * - Not finishing `batches` must not leak: the caller calls `return()` on
   *   the iterator (as `for await` does on `break`), which releases the
   *   connection.
   */
  run(request: RunRequest, options: RunOptions): Promise<RunHandle>;
  /** Releases the pool. Runs in flight are cancelled. */
  close(): Promise<void>;
}

export interface IntrospectOptions {
  /** Only these schemas; every schema people's tables live in when absent. */
  schemas?: readonly string[];
  signal?: AbortSignal;
}

export interface IntrospectedColumn {
  /** Exactly as the database reports it. */
  name: string;
  /** The type as the database names it. */
  databaseType: string;
  baseType: BaseType;
  /** For temporal columns, how the time is stored. */
  temporalStorage: TemporalStorage | null;
  nullable: boolean;
  primaryKey: boolean;
  /** From 0, in the table's own order. */
  position: number;
  /** The column's comment in the database, if it has one. */
  description: string | null;
}

export interface IntrospectedTable {
  /** Null where the engine has no schemas. */
  schema: string | null;
  /** Exactly as the database reports it. */
  name: string;
  kind: "table" | "view" | "materialized-view" | "external";
  description: string | null;
  /** A rough row count if the engine keeps one; never a scan. */
  rowEstimate: number | null;
  columns: IntrospectedColumn[];
  foreignKeys: {
    column: string;
    references: { schema: string | null; table: string; column: string };
  }[];
}

/** A parameter of a statement. Times are bound as ISO 8601 text, which the SQL casts. */
export type SqlParam = string | number | boolean | null;

/**
 * What to run. `sql` is a statement with positional parameters in the
 * dialect's placeholder style. Engines that are not SQL define kinds of
 * their own.
 */
export type RunRequest =
  | { kind: "sql"; text: string; params: readonly SqlParam[] }
  | { kind: string; [key: string]: unknown };

export interface RunOptions {
  signal: AbortSignal;
  /** Stop after this long, in milliseconds. */
  timeoutMs: number;
  /**
   * About how many bytes (as `valueBytes` counts them) the run may still
   * read; unlimited when absent. A value larger than what remains is not
   * handed over: an `OversizeValue` stands in for it, and the run's reader
   * stops there. Each batch also ends at about `BATCH_BYTES`, whatever its
   * row count.
   */
  maxBytes?: number | undefined;
  /**
   * Called when a stopped run's work goes on in the engine after the run has
   * ended for the caller (SQLite finishes the step it is in): `stopped`
   * settles once that work has really ended. The caller counts the run
   * against its limits until then.
   */
  lingering?: ((stopped: Promise<void>) => void) | undefined;
}

/**
 * A value as a driver hands it over, by the column's base type. One shared
 * function (`collect`) turns these into a result's encodings, so drivers do
 * no arithmetic on times or large numbers.
 *
 * | Base type | Driver value |
 * | --- | --- |
 * | `string`, `unknown` | string |
 * | `integer` | number, bigint, or a string of digits |
 * | `float` | number |
 * | `decimal` | a string in decimal notation, or number |
 * | `boolean` | boolean |
 * | `date` | `YYYY-MM-DD` |
 * | `datetime` | an instant as epoch milliseconds or as ISO 8601 text with `Z` or an offset; a local date and time as `YYYY-MM-DD[T ]HH:MM:SS[.sss]` |
 * | `time` | `HH:MM:SS[.sss]` |
 * | `json` | the JSON text |
 * | `binary` | its length, as `{ byteLength }`, never its content |
 *
 * Missing is null in every type. A value larger than the bytes the run may
 * still read arrives as an `OversizeValue` instead, in any type.
 */
export type DriverValue = string | number | bigint | boolean | BinaryValue | OversizeValue | null;

/** A binary value as a driver hands it over: how long it is. (A `Uint8Array` has this shape too.) */
export interface BinaryValue {
  readonly byteLength: number;
}

/** What stands in for a value larger than the bytes a run may still read: about how large it is. */
export interface OversizeValue {
  readonly oversize: number;
}

export interface RunColumn {
  /** As the engine reports it. Statements compiled by Novi name their columns `c0`, `c1`, ... */
  name: string;
  databaseType: string;
  baseType: BaseType;
}

export interface RunHandle {
  columns: RunColumn[];
  /** Rows in order, each an array in the columns' order. */
  batches: AsyncIterable<DriverValue[][]>;
}

/** The drivers a server offers. */
export interface DriverRegistry {
  register(driver: Driver): void;
  get(id: string): Driver | undefined;
  list(): Driver[];
}
