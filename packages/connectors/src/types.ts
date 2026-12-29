import type {
  BaseType,
  ColumnDecoding,
  ColumnInfo,
  FormChoices,
  FormList,
  FormSpec,
  FormValue,
  NativeSyntax,
  ParamKind,
  SessionNeeds,
  TemporalStorage,
} from "@novi/core";
import type { HostGroup } from "./host/slots.ts";
import type { KeptColumn } from "./keep.ts";
import type { RunRoom } from "./room.ts";
import type { SyncedSourceContext } from "./synced/driver.ts";

/**
 * The driver contract: what a data source engine implements, and what the
 * server calls. A driver is registered under an id; `connect` opens a pool
 * for one data source.
 *
 * Rules every driver keeps, which the conformance suite
 * (`test/support/conformance.ts`) checks:
 *
 * - **One statement, reading only.** `run` takes one statement and refuses
 *   more, and refuses what writes where it can tell. `capabilities.readOnly`
 *   says how firmly the engine itself keeps a run from writing; the account
 *   in the connection form is the last layer.
 * - **Values are bound, never written into text.** A driver whose engine
 *   binds values declares `binds`; one whose engine takes only text runs
 *   native queries without tags, and the server refuses everything else.
 *   `RunRequest.kinds` says what each value is, so an engine with typed
 *   parameters declares them from what the compiler knew.
 * - **A run has an identity in the engine.** `RunOptions.runId` is given to
 *   the engine as the statement's id, label, or comment where it has one,
 *   and `RunHandle.engineId` says what the engine called it.
 * - **Limits are stated, and the engine enforces what it can.** The time,
 *   row, and byte limits of `RunOptions` (and the most a statement may read)
 *   are also set as the engine's own where it has them
 *   (`capabilities.limits` says which). Novi's own measure is what cuts a
 *   result; an engine's limit is a backstop, set no tighter than Novi's,
 *   that either fails the run with an error the driver recognizes or ends
 *   the rows saying they were cut (`RunEnd`). Whatever the engine does,
 *   `collect` enforces Novi's limits on what arrives.
 * - **Cancelling works at every point**: before a run's columns have
 *   arrived (the promise of `run` rejects), while rows arrive, and when the
 *   caller stops reading early (`return()` on `batches`), which stops the
 *   rest of the work in the engine where the engine can be stopped.
 *   `capabilities.cancellation` says how firmly; nothing promises more.
 * - **A stop is answered at once and accounted for until it is done.** The
 *   caller is answered as soon as it cancels; every stop the driver sends
 *   the engine is handed to `RunOptions.lingering`, which settles once the
 *   engine confirmed the statement ended or a stated bound passed, and says
 *   which (`StopOutcome`): the engine's own time limit for the statement,
 *   or, for an engine that has none, the run's own with its margin. The
 *   request that stops a statement has capacity of its own, apart from the
 *   connections statements hold, and a fixed size.
 * - **The run's room bounds what the driver holds** (`RunOptions.room`,
 *   `room.ts`). A driver takes its room's first grant together with its
 *   connection, or neither, before it sends its engine anything
 *   (`RunControl.leased`), counts
 *   every row it takes in, read ahead or not, and gives it back as it
 *   hands it over (`RunRoom.take`); beyond what it counts it holds
 *   `READ_SLACK` at most of its own, what its client library buffers
 *   beneath it, the head of a message that is not a row
 *   (`MESSAGE_BYTES`), and one row its engine's library hands over
 *   whole before it can be measured, until it is measured. A row it can
 *   see before taking it in waits at the engine while the driver asks for
 *   its room (`RunRoom.ask`); a row in hand that the room cannot take is
 *   dropped and handed over as an `OversizeValue`, its size kept, and the
 *   rows end. A row larger than what the run may still read
 *   (`RunOptions.maxBytes`) plus `READ_SLACK` is not taken in either: the
 *   rows end cut by bytes. Every driver reports what it holds read ahead
 *   (`RunHandle.readAhead`). What arrives in pieces is scanned once. An
 *   engine in a host process (`host/`) holds its rows there, outside the
 *   server's memory: the server counts a batch's rows as they arrive.
 * - **A result is complete only when the engine said it reached the end.**
 *   `batches` ends with a `RunEnd`: complete when the engine said there are
 *   no more rows, else why the rows were cut. There is no way to end them
 *   early without saying so. An error that arrives after rows did ends
 *   `batches` with that error.
 * - **What a run read is reported however it ends**, where the engine
 *   says (`RunOptions.reportRead`): before columns arrive, while rows
 *   arrive, and its totals once the statement has ended, whether its rows
 *   were complete, cut, stopped, or failed.
 * - **A listing says what it covered by its order.** `introspect` gives the
 *   tables of each schema together, in order of schema and then name as the
 *   engine sorts them, and ends only once it has listed every table of its
 *   schemas. A caller that stops early has therefore listed in full each
 *   schema it has moved past, and only those.
 * - **One table that cannot be read does not end a listing.** The driver
 *   lists it where it stands with why (`IntrospectedTable.unread`) in place
 *   of its columns, and goes on. What it cannot read is never listed as a
 *   table without columns, which says that they are gone, nor left out,
 *   which says that the table is. `introspect` rejects where the catalog, a
 *   schema of it, or the way there fails.
 * - **Keys are reported as the engine keeps them.** `primaryKey` marks only
 *   a key the engine enforces as unique; a key it only declares is
 *   `declaredPrimaryKey`, and a sort key that is not unique is neither
 *   (it is `sortKey`).
 * - **A main time column is one the engine keeps the table by**
 *   (`mainTime`): a time in its partition or sort key, never a guess from a
 *   column's name.
 * - **No connection is left behind** by a run that ends, fails, or is
 *   stopped, and connections return to the pool with their session reset.
 */

/**
 * How cancelling a run reaches the engine:
 *
 * | Value | Means |
 * | --- | --- |
 * | `confirmed` | The engine is told to stop the statement and confirms it stopped (the statement fails as cancelled, or the engine answers the request to stop it). Every stop is confirmed, or reported as not (`StopOutcome`). |
 * | `disconnect` | The connection running it is destroyed, and the engine is expected to stop when it notices. |
 * | `abandon` | Novi stops waiting for the statement; the engine may run it to its end. |
 */
export type Cancellation = "confirmed" | "disconnect" | "abandon";

/**
 * How a statement a run stopped ended in the engine, as the driver could
 * tell: confirmed (the engine said it ended, or nothing of it was running),
 * or not, with why in words for an administrator (the request to stop it
 * failed, or went unanswered and the engine's own time limit for the
 * statement was waited out). An engine with no time limit of its own
 * (`limits.time` false) that cannot confirm a stop settles it, not
 * confirmed, once the run's own time limit with its margin has passed
 * (`RunControl.engineLimit`): the longest Novi would have let the
 * statement run. The run's place is held until then. The server writes
 * `reason` into its log, so it is a sentence of the driver's own for each
 * cause and never holds what the engine said.
 */
export type StopOutcome = { confirmed: true } | { confirmed: false; reason: string };

/** The run limits an engine enforces itself, besides Novi's own on what arrives. */
export interface EngineLimits {
  /** A time limit for the statement (`RunOptions.timeoutMs`, with a margin). */
  time: boolean;
  /** A limit on the rows of the result (`RunOptions.maxRows`). */
  rows: boolean;
  /**
   * A limit on the bytes of the result (`RunOptions.maxBytes`) that the
   * driver tells apart from the end of the rows: false where the engine's
   * count of bytes cannot be related to Novi's.
   */
  bytes: boolean;
  /** A limit on the data a statement reads (`RunOptions.maxReadBytes`). */
  read: boolean;
}

export interface DriverCapabilities {
  /** Whether it runs SQL compiled from structured queries. */
  structured: boolean;
  /** Whether people may write queries in its own language. */
  native: boolean;
  /** Whether tables live in schemas. */
  schemas: boolean;
  /** Whether it reports foreign keys. */
  foreignKeys: boolean;
  /** How cancelling a run reaches the engine. */
  cancellation: Cancellation;
  /**
   * How firmly it keeps a run from writing: each statement in a read-only
   * transaction that is rolled back; a connection the engine opened
   * read-only; each statement in the engine's own read-only mode, which
   * refuses writes and changes to its schema whatever the account may do;
   * or not at all (the credentials are then the only limit).
   */
  readOnly: "transaction" | "connection" | "statement" | "none";
  /**
   * Whether the engine takes bound values. Without them, only native
   * queries without tags run: Novi never writes a value into a statement's
   * text to make up for it.
   */
  binds: boolean;
  /** Which of a run's limits the engine itself enforces. */
  limits: EngineLimits;
  /**
   * Whether the engine bills by the data a statement reads. Profiling is
   * then off by default for its data sources.
   */
  billsByRead: boolean;
  /**
   * Whether `introspect` can begin after a given table
   * (`IntrospectOptions.after`), each page in time proportional to the
   * page rather than to the catalog, so a sync that stopped goes on from
   * there. Without it, each pass of a sync lists from the start.
   */
  resumesListing: boolean;
}

/**
 * How a process a driver ran its engine in ended, when no run's or pool's ordinary end asked
 * for it. Holds no statement and no value.
 */
export interface EngineEnd {
  /**
   * `ended`: on its own, by its own watch on its memory, or by the system. `memory`: by the
   * system, which had no memory left (told on Linux alone). `unresponsive`: by the server,
   * which had waited for an answer as long as it waits.
   */
  cause: "ended" | "memory" | "unresponsive";
  /** The process's exit code; null when a signal ended it. */
  code: number | null;
  /** The signal that ended it; null when it exited. */
  signal: string | null;
  /** Calls waiting for its answer, each of which failed: statements, their next rows, a test. */
  waiting: number;
}

/** Statements in a data source's engine at exit, including open cursors between pulls. */
export interface SourceEngineEnd extends EngineEnd {
  shared: boolean;
  apart: boolean;
  runIds: readonly string[];
}

/** A restart delay belongs to one piece of work. Neither field goes to the engine. */
export interface EngineWork {
  of: string;
  ended?: ((end: EngineEnd) => void) | undefined;
}

/** What the operator allows connections to reach. The server supplies it; drivers must use it. */
export interface ConnectContext {
  /**
   * Checks that a host may be connected to, on the address it resolves to,
   * and returns that address to connect to. Throws a `NoviError` otherwise.
   * With `privateAllowed: false` (requests to a service), an address on a
   * private network or this machine is refused unless the operator's rules
   * name it, by host or by address. Request alternatives for the other
   * approved addresses from the same lookup.
   */
  resolveHost(
    host: string,
    port: number,
    options?: { privateAllowed?: boolean; alternatives?: boolean },
  ): Promise<{
    address: string;
    family: 4 | 6;
    alternatives?: { address: string; family: 4 | 6 }[];
  }>;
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
  /**
   * What the engine's dialect needs on every connection or statement:
   * functions to register, settings to send. The driver applies exactly
   * this, and refuses (in `test`, and in `run`) a name it does not know.
   */
  session: SessionNeeds;
  /**
   * How a language of the engine (`sql`, or one of its own) writes strings,
   * quoted names, and comments, as the engine's dialect declares it
   * (`NativeSyntax`): what the driver's check of a statement reads, so the
   * check and the template reader read one declaration. Throws a
   * `NoviError` where the server gave none for the language: a statement
   * is refused, never read by rules of the driver's own.
   */
  syntax(language: string): NativeSyntax;
  /**
   * A folder of this data source's own under Novi's data directory, for
   * drivers that let an engine write temporary files (DuckDB's spill
   * space). Each call makes it if needed and returns its path; it is
   * removed when the data source is deleted. A shared engine gets a folder
   * per host member, so opening one cannot empty another's. Absent where
   * the server has none to give.
   */
  workDirectory?: ((member?: number) => Promise<string>) | undefined;
  /**
   * Told when a process the driver runs its engine in ended without a run or the pool ending
   * it: what was running in it failed. For the operator's log.
   */
  engineEnded?: ((end: SourceEngineEnd) => void) | undefined;
  /** Shared by all pools of one source, including a pool finishing work on an older copy. */
  hosts?: HostGroup | undefined;
  /**
   * The opaque key on a run's lease. Only runs with that key may share
   * its host. Read at admission, including after a wait or a room refusal.
   * No key uses the ordinary host. Exclusive engines need no key.
   */
  engineKey?: (runId: string) => string | undefined;
  /** Stable across overlapping leases of one starter. Never sent to the engine. */
  engineOwner?: (runId: string) => symbol | undefined;
  /** The run's own time may expire while waiting for a separate host. */
  waitingForEngine?: (runId: string, message: string | undefined) => void;
  /**
   * For a synced source's driver (`synced/driver.ts`): the copy its
   * questions read, and how its kind reaches the service. Absent for every
   * other engine.
   */
  synced?: SyncedSourceContext | undefined;
}

/** How many statements a source runs at once where nothing says otherwise (`Driver.defaultStatementLimit`). */
export const DEFAULT_STATEMENT_LIMIT = 16;

/** Lists at most `limit` names from a partial form. Pass the signal through to every request. */
export type ListChoices<Context> = (
  config: FormValue,
  context: Context,
  request: {
    list: string;
    search: string;
    limit: number;
    signal: AbortSignal;
    heldSecret: (value: string) => void;
  },
) => Promise<FormChoices>;

export interface Driver {
  /** Its registry id, stored on each data source (`postgres`, `sqlite`). */
  id: string;
  /** Its name in the list of engines ("PostgreSQL"), which never says its status. */
  displayName: string;
  /**
   * Whether it has never run against the engine or service itself, only
   * against documentation, a relative, or a stand-in: it is offered as
   * experimental until its suites have.
   */
  experimental: boolean;
  /** The connection form. Controls of kind `secret` are stored encrypted. */
  form: FormSpec;
  /** The sync's schema filter, where the engine can suggest names. */
  schemaChoices?: FormList;
  /** Names offered by the connection form or its schema filter. */
  listChoices?: ListChoices<ConnectContext>;
  capabilities: DriverCapabilities;
  /**
   * How many statements a data source of this engine runs at once, all of
   * an installation's servers together, unless an administrator sets
   * another number for the source: `DEFAULT_STATEMENT_LIMIT`, or fewer for
   * a warehouse with a fixed number of slots.
   */
  defaultStatementLimit: number;
  /**
   * Whether each server reads its own copy of a source's data (a synced
   * source's copy, on that server's disk), so the statement limit holds on
   * each server instead of being divided among them: nothing they share is
   * protected by dividing it. False where the servers read one database.
   */
  statementLimitPerServer: boolean;
  /**
   * The revision of how this engine's values are read, 1 where left out. A
   * saved result holds values as the driver of its day read them, so the
   * server makes the revision part of what every saved result and every
   * input of a question over several data sources is known by: one read
   * under another revision is never found.
   *
   * Raise it by one in the change that makes any stored value arrive as
   * something else than before: as other text, another number or time, or
   * as missing, refused, or taken in where it was not; or that reports
   * another type for a column. It covers whatever reads through this
   * driver's files (a combiner of the same engine, a synced source's copy).
   * Not for a change of the SQL a dialect writes, which is part of what a
   * result is known by already, nor of `collect` or `keep`, which read
   * every engine's values alike: the server's cache has a version for those.
   */
  readingRevision?: number | undefined;
  /**
   * The version of an engine that comes with Novi and computes the answers
   * itself: an answer kept for as long as its data stays the same is known
   * by it, as another version may compute another.
   */
  engineVersion?: string | undefined;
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
  /**
   * The tables and views people can read, a batch at a time: each schema's
   * together, in order of schema and then name, so that a listing cut short
   * has covered in full the schemas it moved past. Ending means every
   * table of the schemas asked for was listed.
   */
  introspect(options?: IntrospectOptions): AsyncIterable<IntrospectedTable[]>;
  /**
   * Runs one statement. Resolves once the engine has accepted it and its
   * columns are known; rows then arrive through `batches`.
   *
   * - More than one statement is refused (`invalid-query`), and so is a
   *   statement that would write or change the session, where the driver
   *   can tell (`capabilities.readOnly` says how firmly it can).
   * - Aborting `options.signal` stops the work in the database as
   *   `capabilities.cancellation` says, and ends the run with a `NoviError`
   *   of code `query-cancelled`: the promise rejects when it comes before
   *   the columns, `batches` ends with it after. `timeoutMs` does the same
   *   with `query-timeout`.
   * - Not finishing `batches` must not leak: the caller calls `return()` on
   *   the iterator (as `for await` does on `break`), which releases the
   *   connection and stops what is left of the statement in the engine.
   */
  run(request: RunRequest, options: RunOptions): Promise<RunHandle>;
  /** Releases the pool. Runs in flight are cancelled. */
  close(): Promise<void>;
}

export interface IntrospectOptions {
  /** Only these schemas; every schema people's tables live in when absent. */
  schemas?: readonly string[];
  /**
   * Only the tables after this one in the listing's order (schema, then
   * name, as the engine sorts them), whether or not it still exists: a
   * listing that stopped there goes on. Drivers that declare
   * `resumesListing` honour it; others are not given it.
   */
  after?: { schema: string | null; name: string };
  signal?: AbortSignal;
}

export interface IntrospectedColumn {
  /** Exactly as the database reports it. */
  name: string;
  /** The type as the database names it. */
  databaseType: string;
  /** The catalog proves that grouping this text column preserves exact equality. */
  exactGrouping?: ColumnInfo["exactGrouping"];
  baseType: BaseType;
  /**
   * Set where the type the database names says nothing of the column's
   * values: `baseType` is then what the engine takes such a column for. A
   * listing reads no rows, so it says no more; the sync reads what the
   * column holds with the statement the dialect declares
   * (`Dialect.readKinds`). It closes the listing meanwhile and goes on after
   * the page, so a driver that sets this declares `resumesListing`.
   */
  typeAssumed?: true;
  /** For temporal columns, how the time is stored. */
  temporalStorage: TemporalStorage | null;
  nullable: boolean;
  /**
   * Part of the table's primary key, which the engine enforces as unique.
   * Only such a key is trusted to match one row (the query library's
   * warning that a join repeats rows relies on it).
   */
  primaryKey: boolean;
  /**
   * Part of a primary key the table declares and the engine does not
   * enforce (warehouses): it may hold repeats, so it is shown as declared
   * and never trusted as unique.
   */
  declaredPrimaryKey: boolean;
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
    /** Whether the engine checks that each value exists in the referenced column. */
    enforced: boolean;
  }[];
  /**
   * The columns the engine partitions the table by, in the order its
   * partition key reads them; empty when it has none or does not say.
   */
  partitionKey: string[];
  /**
   * The columns the engine keeps the table sorted by (a sort key,
   * clustering, or index order), in order; empty when it has none or does
   * not say. Filters on its first columns read the least.
   */
  sortKey: string[];
  /**
   * The table's main time column: the one the engine keeps its rows by in
   * time, so a filter on a recent period of it reads the least (a time it
   * partitions by, or else sorts by; `timeOfKeys` finds it among the keys).
   * One of the table's columns that hold dates or dates and times; null
   * where the engine keeps the table by none, or does not say. A large
   * table opens on a recent period of it.
   */
  mainTime: string | null;
  /**
   * Why the table could not be read, where the catalog names it and the
   * engine does not give its columns: the engine's words, bounded and with
   * the form's secrets taken out as those of an error are
   * (`databaseDetails`), or the driver's own where it gives none. Only
   * `schema` and `name` are then read of the rest: a sync keeps the table as
   * it has it, and goes on.
   */
  unread?: string;
}

/** A parameter of a statement, in the form the dialect bound it (see `ParamKind`). */
export type SqlParam = string | number | boolean | null;

/**
 * What to run. `sql` is a statement with positional parameters in the
 * dialect's placeholder style, and the kind of each (`kinds[i]` for
 * `params[i]`), so an engine with typed parameters declares each from what
 * the compiler knew rather than from the value. Engines that are not SQL
 * define kinds of their own.
 */
export type RunRequest =
  | {
      kind: "sql";
      text: string;
      params: readonly SqlParam[];
      kinds: readonly ParamKind[];
      /** Schema revisions that must still hold for grouping by a stored key. */
      groupingRevisions?: readonly string[];
      /**
       * The text is a person's own, not one Novi compiled from tables and
       * fields. An engine whose columns can hold values of another kind than
       * their declared type refuses such a value here (`strayValue`): whoever
       * wrote the SQL can convert the column. In a compiled statement the
       * value reads as missing where it cannot be read as its type, and the
       * compiler has the dialect check what it reads of a SQL question.
       */
      byHand?: true;
      /** A dialect whose driver describes before running may ask it to stop after the description. */
      describeOnly?: true;
    }
  | { kind: string; [key: string]: unknown };

/** A source place the run can return while waiting, keeping its person's place. */
export interface StatementPlace {
  /** Order at the source, carried through a wait for room or for a different pool. */
  readonly order?: number;
  giveBack(): void;
  /** A source whose limit fell may require another turn before dispatch. */
  current?(): boolean;
  /** Charge a pending engine stop to the turn, until the returned function is called. */
  waitForStop?(expired: (error: unknown) => void): () => void;
  /** The statement has been sent, after all its waits. */
  started?(): void;
  /** Takes it now, or waits in the source's queue. Only one ask at a time. */
  take(signal: AbortSignal): void | Promise<void>;
}

/** What a run whose rows go into a file says of it (`RunOptions.file`). */
export interface FileRows {
  /** The statement's decoding of each column, where it has one. */
  decoding: readonly ColumnDecoding[] | null;
  /** The most rows the file may hold. */
  maxRows: number;
  /** For JSON lines: each column's key, as JSON. A CSV without them. */
  keys?: readonly string[] | undefined;
}

export interface RunOptions {
  /** Shared pools give this back when their turn, host or first room is missing. */
  place?: StatementPlace | undefined;
  /**
   * Novi's id for the run. The driver gives it to the engine as the
   * statement's id, label, or comment where the engine has one, so an
   * administrator finds the run in the engine's own log, and cancelling
   * reaches exactly that statement.
   */
  runId: string;
  signal: AbortSignal;
  /** Stop after this long, in milliseconds. */
  timeoutMs: number;
  /**
   * Given by a reader that writes the rows into a file and takes
   * `RowBatch.fileText`: a driver may then write them where they arrive.
   * Without it a batch never carries text.
   */
  file?: FileRows | undefined;
  /**
   * At most this many rows are wanted; unlimited when absent. Where the
   * engine has a result limit that stops rather than fails, the driver sets
   * it to at least this, so the engine stops producing rows Novi would not
   * keep, and ends the rows as cut (`RunEnd`) once this many have arrived,
   * since the engine does not say whether it stopped early. Rows past it
   * may still arrive: `collect` keeps only what it may.
   */
  maxRows?: number | undefined;
  /**
   * About how many bytes (as `valueBytes` counts them) the run may still
   * read; unlimited when absent. A value larger than what remains is not
   * handed over: an `OversizeValue` stands in for it, and the rows end
   * there, cut by bytes. Each batch also ends at about `BATCH_BYTES`,
   * whatever its row count.
   */
  maxBytes?: number | undefined;
  /**
   * The most bytes (as `valueBytes` counts them) one row may hold;
   * unlimited when absent. A row past it is treated as a row past
   * `maxBytes`: the value that passes it is not handed over, an
   * `OversizeValue` stands in for it, and the rows end there, cut by
   * bytes. It keeps a reader with a large budget (a download) from taking
   * in a value longer than the runtime's longest string.
   */
  maxRowBytes?: number | undefined;
  /**
   * The most data the statement may read in the engine, in bytes as the
   * engine counts them; unlimited when absent. Only engines that enforce
   * it (`capabilities.limits.read`) use it: the statement then fails rather
   * than read more.
   */
  maxReadBytes?: number | undefined;
  /**
   * Called once for each stop the driver sends the engine (a cancel, the
   * time limit, the caller stopping early, closing) with how it ended:
   * `stopped` settles once the engine confirmed the statement ended, or a
   * stated bound passed (the engine's own time limit for the statement),
   * and never rejects. The caller is answered at once and counts the run
   * against its limits until `stopped` settles.
   */
  lingering?: ((stopped: Promise<StopOutcome>) => void) | undefined;
  /**
   * Told what the statement has read, by the engine's own account, however
   * the run ends: before its columns arrive, while rows arrive, and after a
   * stop, a limit, or an error. Each call replaces the one before. The last
   * has `final: true` once the engine's totals are known, which may come
   * after `batches` has ended, or after `run` failed (an engine that
   * records a statement's totals only once it has ended). Never called
   * where the engine does not say.
   */
  reportRead?: ReadReport | undefined;
  /**
   * Room in the server's memory for the run's rows, which bounds what the
   * driver takes in (`room.ts`); a room that never runs out when absent.
   */
  room?: RunRoom | undefined;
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
  /** As the engine reports it. Compiler aliases can have a prefix. Match outputs by position. */
  name: string;
  databaseType: string;
  baseType: BaseType;
  /** No declaration. Infer from all retained values unless the compiler supplies a decoding.
   * Integers arrive as bigint or safe numbers. Text is always text, including digits. */
  inferFromValues?: true;
}

/**
 * What a statement has read in the engine, by the engine's own account. One
 * shape for every engine; what an engine does not say is null.
 */
export interface RunRead {
  /** Rows read from tables. */
  rows: number | null;
  /** Bytes read from tables, as the engine counts them (uncompressed, for most). */
  bytes: number | null;
  /** Bytes the engine bills for, where it bills by data read. */
  billedBytes: number | null;
  /** True once the statement has ended and these are its totals. */
  final: boolean;
}

/** Told what a statement has read (`RunOptions.reportRead`). */
export type ReadReport = (read: RunRead) => void;

/**
 * How a run's rows ended: complete, or cut, and by what. A driver says it
 * as the value `batches` ends with.
 *
 * | Value | Means |
 * | --- | --- |
 * | `{ complete: true }` | The engine said there are no more rows. |
 * | `{ complete: false, cut: "rows" }` | A row limit ended them: `RunOptions.maxRows` rows arrived, or an engine's row limit set at it. |
 * | `{ complete: false, cut: "bytes" }` | What the run may still read (`RunOptions.maxBytes`) ran out, or an engine's byte limit ended them. |
 * | `{ complete: false, cut: "stopped" }` | The caller stopped reading (`return()` on `batches`). |
 */
export type RunEnd = { complete: true } | { complete: false; cut: "rows" | "bytes" | "stopped" };

export interface RunHandle {
  columns: RunColumn[];
  /**
   * Rows in order, each an array in the columns' order. They end with how
   * they ended (`RunEnd`), or with an error. A batch and its rows are the
   * reader's once handed over, which may empty them: a driver neither hands
   * them over again nor reads them after.
   */
  batches: AsyncIterable<RowBatch, RunEnd>;
  /**
   * What the engine calls the statement (its query id, statement id, or
   * the label it shows); null where it names none.
   */
  engineId: string | null;
  /**
   * What the driver holds now of rows it has taken in from the engine and
   * not yet handed over, by its own account: what it counts in its room
   * (`RunRoom.take`) and has not given back.
   */
  readAhead: () => ReadAhead;
}

/** Rows as a file's text, and how many they are. */
export interface FileText {
  text: string;
  rows: number;
}

/**
 * Rows, in order. Of a run for a file (`RunOptions.file`) some may have been
 * written already: `fileText` is theirs, and the array holds the rows that
 * come after them, if any.
 */
export type RowBatch = DriverValue[][] & { fileText?: FileText };

/** Rows a driver has read ahead of its reader: how many, and the bytes it counts for them. */
export interface ReadAhead {
  rows: number;
  bytes: number;
}

/**
 * An engine that combines the inputs of a question over several data
 * sources: each run of the rest of such a question opens a database of its
 * own, loads the inputs into it, runs one statement, and closes it. Declared
 * by the engine's own files and registered once with it; the server reads
 * "the engine that combines" and names none.
 */
export interface Combiner {
  /** The collation of text in the input tables the combiner creates preserves exact equality. */
  exactTextGrouping?: true;
  /** Expected type before the values are available. The actual load determines the final type. */
  inputType(base: BaseType, time: ColumnDecoding["time"]): string;
  /** The engine and its version, as the cache's keys hold it: an answer computed by another is not reused. */
  version(ended?: (end: EngineEnd) => void): Promise<string>;
  /** A database for one combining step, nothing else in it and nothing outside reachable from it. */
  open(options: CombiningOptions): Promise<CombiningDatabase>;
}

/** What a combining step's database may use. */
export interface CombiningOptions {
  /** The question's key for a delay on failure to open, and notice of an unexpected end. */
  host?: EngineWork;
  /** The most memory the database may take, in bytes; a step that needs more fails. */
  memoryBytes: number;
  /** The threads it may use. */
  threads: number;
}

/** A column of an input to load: its values kept, and what a person calls it, for a refusal. */
export interface LoadColumn {
  column: KeptColumn;
  /** As people read it ("Total from Orders"). */
  label: string;
}

export interface LoadOptions {
  /** Whether to add a column of each row's position, for an input whose order the rest keeps. */
  position: boolean;
  signal?: AbortSignal | undefined;
}

/** How a column of an input was loaded: its type there, and how it reads as a time. */
export interface LoadedColumn {
  databaseType: string;
  time?: ColumnDecoding["time"] | undefined;
}

/** The database of one combining step (`Combiner.open`). */
export interface CombiningDatabase {
  /**
   * Loads an input into the table `table` (`i1`, `i2`, …), its columns `c0`,
   * `c1`, … in order, and, where `options.position` is set, one more holding
   * each row's position, from 1. Refuses a value its column cannot hold
   * exactly. Says how each column was loaded, the position's last.
   */
  load(
    table: string,
    columns: readonly LoadColumn[],
    rowCount: number,
    options: LoadOptions,
  ): Promise<LoadedColumn[]>;
  /** Runs the rest's statement over what was loaded, as a connection runs one. */
  run(request: RunRequest, options: RunOptions): Promise<RunHandle>;
  /** Drops everything: called once, whether the step ended, failed, or was stopped. */
  close(): void;
}
