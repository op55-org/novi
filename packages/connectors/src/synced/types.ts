import type { FileReading, FormSpec, FormValue, Json } from "@novi/core";
import type { ListChoices } from "../types.ts";

/**
 * The synced source contract: a service Novi cannot ask its questions of
 * (no joins, few functions, an allowance of requests every dashboard view
 * would spend), copied into a store of Novi's own and queried there.
 *
 * A **kind** of synced source (Azure DevOps Boards, a DynamoDB table, a
 * spreadsheet someone uploads) declares its connection form and connects;
 * a connection says which tables the service has now and pulls each one.
 * The store (`store.ts`) writes what a pull gives into a DuckDB file of
 * the data source's own, and questions run on that file through the DuckDB
 * engine (`driver.ts`), so nothing past this contract knows a synced
 * source from a database.
 *
 * Rules every kind keeps, which `test/synced.test.ts` holds the store and
 * the sync to:
 *
 * - **Tables are declared or discovered.** `tables` says what the service
 *   has now: a fixed model with the fields it has today (custom fields
 *   included), or what a look at the service found (`openColumns`, for
 *   items of several shapes). A column a table no longer declares is
 *   dropped from the copy; one it newly declares (or declares with another
 *   type) makes the store read that table again in full, since rows already
 *   copied have no value for it.
 * - **A pull says what its rows replace** (`Pull.replaces`): the whole
 *   table (a full read), only the rows it names by key (changes since a
 *   mark, with the keys of rows that are gone), or every row from a value
 *   of one column on (the days since a date). A kind decides which on each
 *   pull: given a mark it cannot continue from, it reads in full.
 * - **Every batch says where to go on from** (`PullBatch.resume`). The
 *   store writes it with the batch's rows, so a pull that stopped (the
 *   server stopped, an administrator stopped it, the service asked Novi to
 *   wait) goes on from the last batch written, with the same `replaces`.
 * - **A pull ends with a mark** (`PullEnd.mark`): where the next pull of
 *   the table starts. Marks and resume points are the kind's own JSON; the
 *   store keeps them and never reads them.
 * - **Batches are bounded.** A kind yields rows as the service sends them,
 *   a page at a time, never a whole table: what the sync holds at once is
 *   one batch, whatever the size of the source. A kind asks the service for
 *   pages of a size it names, and an answer with more than it asked for is
 *   the service's failure, not rows. The store refuses a batch past its
 *   bounds whatever the kind (`MAX_BATCH_VALUES`, `MAX_BATCH_CELLS`, `MAX_BATCH_BYTES` in
 *   `store.ts`), naming the table.
 * - **Places to go on from move on.** A batch's `resume` and a pull's
 *   `mark` are checked when they are handed over (size, depth, characters);
 *   a pull that gives a `resume` it gave before is going in circles and
 *   fails.
 * - **Names are the service's.** A kind names tables and columns as the
 *   service does; the store gives each a name people's SQL can use, distinct
 *   in its table, and keeps the service's own as its label (`names.ts`).
 * - **The network is reached only through `SyncedContext.fetch`**, which
 *   holds every request to the operator's rules and honors the service's
 *   requests to wait. A kind built on a service's SDK gives the SDK a
 *   request handler that sends through `fetch`; nothing else of a kind opens
 *   a connection. A kind that learns of a wait another way reports it by
 *   throwing `throttled` (`errors.ts`), and the sync stops where it is and
 *   goes on once the wait is over (at most a day).
 * - **Credentials come from the form.** A kind never falls back to what the
 *   server's environment or its cloud role offers because a field was left
 *   empty; using the server's own role is a choice its form offers by name.
 * - **Errors are `NoviError`s a person can act on**: the token was refused
 *   and what scope it needs, the organization does not exist. Never a
 *   secret, never a row. The server takes the form's secrets out of what
 *   it keeps or shows of an error, and bounds its length, whatever the kind.
 */

/**
 * The types a column of a synced table holds, and how a row gives a value
 * of each:
 *
 * | Type | Value in a row | In the copy |
 * | --- | --- | --- |
 * | `text` | a string | `VARCHAR` |
 * | `integer` | a whole number, a `bigint`, or a string of digits | `BIGINT` |
 * | `number` | a number | `DOUBLE` |
 * | `decimal` | a string in decimal notation (exact), or a number | `DECIMAL(38, scale)` |
 * | `boolean` | a boolean | `BOOLEAN` |
 * | `date` | `YYYY-MM-DD`: a calendar day | `DATE` |
 * | `instant` | ISO 8601 text with `Z` or an offset, or epoch milliseconds | `TIMESTAMPTZ` |
 * | `json` | any JSON value, or its text | `JSON` |
 *
 * Missing is null (or the column left out of the row) in every type. A
 * value the type cannot hold fails the batch, with the table and column.
 */
export type SyncedType =
  | "text"
  | "integer"
  | "number"
  | "decimal"
  | "boolean"
  | "date"
  | "local"
  | "instant"
  | "json";

/** A value in a row of a pull (see `SyncedType` for what each type takes). */
export type SyncedValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | readonly SyncedValue[]
  | { readonly [key: string]: SyncedValue };

/** A row of a pull: values by column name. A column left out is missing. */
export type SyncedRow = Readonly<Record<string, SyncedValue>>;

/** The key of a row that is gone: the values of the table's key columns. */
export type SyncedKey = Readonly<Record<string, SyncedValue>>;

export interface SyncedColumn {
  /**
   * Its name, as the service names it: rows give its value under this
   * name. The store makes it a name people's SQL can use (`names.ts`);
   * words in lower case joined by `_` are kept as they are and read best
   * (Novi shows `assigned_to` as "Assigned to").
   */
  name: string;
  /**
   * Set by the store, never by a kind: the service's own name, where the
   * copy names the column otherwise.
   */
  label?: string | undefined;
  type: SyncedType;
  /** For `decimal`: digits after the point, 0 to 38. */
  scale?: number | undefined;
  /** What it holds, for people, as the service describes it. */
  description?: string | null | undefined;
  /**
   * Filled by the store, after every sync, from a related table instead of
   * from the service: the row this table's relation on `via` refers to,
   * and its `column`. So a name kept on another table (a person's, an area
   * path) reads on this one, and stays current when the related row
   * changes and this one does not. Rows never give a value for it.
   */
  lookup?: { via: string; column: string } | undefined;
}

/** A column that holds another table's key. */
export interface SyncedRelation {
  /** This table's column. */
  column: string;
  /** The table it refers to, and that table's key column (of a key of one column). */
  table: string;
  references: string;
  /**
   * The row it refers to owns this one: when that row is gone, so is this
   * one (the revisions of a deleted work item). The store removes such rows
   * when it finishes a copy; a row whose column is null names no owner and
   * stays. A row with several owners goes with any of them.
   */
  owner?: boolean | undefined;
}

export interface SyncedTable {
  /**
   * Keeps every row it is given, duplicates too, and has no key: a pull
   * replaces the whole table, or adds to it (`{ kind: "nothing" }`).
   */
  allRows?: boolean;
  /** Its name, as for a column. */
  name: string;
  /** Set by the store, as for a column. */
  label?: string | undefined;
  description?: string | null | undefined;
  columns: SyncedColumn[];
  /**
   * The columns that identify a row. The store keeps one row per key: a
   * row whose key is already there replaces it, and a full read that gives
   * a key twice keeps the last. People's questions trust it to be unique.
   */
  key: string[];
  /** Columns that refer to other tables of the copy, so the builder offers those joins. */
  relations?: SyncedRelation[] | undefined;
  /**
   * Whether rows may hold columns `columns` does not declare (items of
   * several shapes): a pull adds them as it finds them
   * (`PullBatch.columns`), and a full read keeps only those it found
   * holding a value, with the types it found them with. A table without it
   * has exactly `columns`.
   */
  openColumns?: boolean | undefined;
  /**
   * Keep the table as several, one for each value of this column: one read
   * of a service's table that holds several kinds of row (a DynamoDB table
   * of customers, orders, and their lines, told apart by a `type`
   * attribute). Each part is a table of the copy named `<table> <value>`
   * (`<table> without <column>` for rows without a value), with the
   * table's key and the columns its own rows hold, and the table itself is
   * not kept. Only a full read (`{ kind: "table" }`) of the table may be
   * split; the column may be one the table declares or one it finds, but
   * not one of its key. More than `MAX_PARTS` values fail the sync, naming
   * the table and the column.
   */
  splitBy?: string | undefined;
  /**
   * Set by the store, never by a kind: for a part of a split table, the
   * copy's name of the table it was split from.
   */
  partOf?: string | undefined;
  /**
   * Set by the store with `partOf`: the value (as text) of the column the
   * table was split by that this part's rows hold, or for a value longer
   * than 200 characters `sha256:` and its SHA-256 in hex; null for the
   * part of rows without one. A part is known by this from one read to the
   * next, never by its name or label.
   */
  partValue?: string | null | undefined;
}

/** What a pull of one table starts from. */
export interface PullRequest {
  /**
   * Where the last pull of this table that finished left off
   * (`PullEnd.mark`); null for a table never read, or one the store reads
   * again in full (its columns changed).
   */
  mark: Json | null;
  /**
   * Where an unfinished pull of this table stopped: the `resume` of the
   * last batch the store wrote. Null to begin a pull. A pull given one
   * goes on with the pull it belongs to, which replaces what that pull
   * replaced (`resumes`).
   */
  resume: Json | null;
  /** What the unfinished pull `resume` belongs to replaces; null when none is under way. */
  resumes: Replaces | null;
  /** For a table that keeps every row (`allRows`) and has a mark: the rows the copy holds of it. */
  rows?: number | undefined;
  /** Aborts when the sync stops: the pull ends at once, with an error or without its end. */
  signal: AbortSignal;
}

/**
 * What the rows of a pull replace in the copy:
 *
 * | Value | Means |
 * | --- | --- |
 * | `{ kind: "table" }` | A full read: the table becomes exactly its rows. |
 * | `{ kind: "rows" }` | Changes: its rows replace those of the same key, and the keys it deletes are gone; the rest stays. |
 * | `{ kind: "rows", sweep: true }` | Changes, and every key the service still has (`PullBatch.keys`): a row whose key it did not list is gone. For a service that says what changed but not what was deleted. |
 * | `{ kind: "from", column, value }` | Every row whose `column` is at or after `value` is replaced by its rows (the days since a date); the rows before stay. |
 * | `{ kind: "nothing" }` | Its files' rows are added after those there, which all stay. Only for a table that keeps every row (`allRows`). |
 */
export type Replaces =
  | { kind: "table" }
  | { kind: "rows"; sweep?: boolean | undefined }
  | { kind: "from"; column: string; value: SyncedValue }
  | { kind: "nothing" };

/** A server-authorized file. A pull never names a path. */
export interface DelimitedInput {
  id: string;
  reading: FileReading;
}

/** A table made of files: their rows, in the files' order. */
export interface FileTable {
  name: string;
  inputs: DelimitedInput[];
  /** The order of its columns, where it is not the first file's. */
  columnOrder?: string[] | undefined;
}

export interface PullBatch {
  /** Instead of rows, one file read by the writer in native chunks. */
  file?: DelimitedInput;
  /** Rows, in any number the service sent at once. */
  rows: SyncedRow[];
  /** Keys of rows that are gone. Only a pull that replaces `rows` deletes. */
  deletes?: SyncedKey[] | undefined;
  /**
   * For a pull that sweeps: keys the service still has, in any number of
   * batches. Rows whose key no batch listed are gone when the pull ends.
   */
  keys?: SyncedKey[] | undefined;
  /**
   * Columns these rows hold that the table does not have yet (an open
   * table), or one it has with another type: the store adds them, or
   * widens the column to a type that holds both the values it holds and
   * these rows' (`widerType` in `store.ts`: a decimal with the larger
   * scale where the whole digits of both still fit 38 digits beside it,
   * `integer` within such a decimal, `text` for any other two), never
   * narrowing it or changing a value it holds. So a pull that went on from
   * a `resume` may start its own reckoning of types over, knowing less
   * than the pull before it: what the store holds stands. Rows give values
   * in the form of the type given here or wider (`text` takes a number or
   * a boolean as its text). At most `MAX_COLUMNS` columns in all: a batch
   * that would take a table past it is refused before anything is added.
   */
  columns?: SyncedColumn[] | undefined;
  /** Where the pull goes on from after this batch, should it stop here. Written with the batch. */
  resume: Json;
}

export interface PullEnd {
  /** Where the next pull of the table starts (`PullRequest.mark`). */
  mark: Json | null;
}

/** A pull of one table: what its rows replace, then its batches. */
export interface Pull {
  replaces: Replaces;
  /** Batches until the table is read, then how it ended. */
  batches: AsyncIterator<PullBatch, PullEnd>;
}

/** How often a kind's sources sync, in minutes. */
export interface SyncedLimits {
  /** Unless an administrator sets another interval. */
  defaultIntervalMinutes: number;
  /** The shortest interval an administrator may set: the service's allowance bears no more. */
  minIntervalMinutes: number;
}

/** A request to the service through `SyncedContext.fetch`. */
export interface ServiceRequest {
  method?: "GET" | "POST" | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
  /** A body to send, as text. */
  body?: string | undefined;
  signal: AbortSignal;
  /** The most bytes of the body to read; past it the request fails. 64 MB when absent. */
  maxBytes?: number | undefined;
  /**
   * What an answer means that its status alone does not say: a service
   * that refuses for its allowance, or is busy, with an answer of its own
   * (DynamoDB's throttling is a `400` naming it in the body). `allowance`
   * and `busy` are waited for and sent again as a `429` and a `503` are;
   * null leaves the answer to the kind.
   */
  waitFor?: ((answer: ServiceResponse) => "allowance" | "busy" | null) | undefined;
}

/** What the service answered: its status, headers (lower case), and the body's text. */
export interface ServiceResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  text: string;
}

/**
 * What a kind's connection may reach. The server makes it from the same
 * rules database hosts follow.
 */
export interface SyncedContext {
  /** The installation's confirmed inputs for a kind managed by file uploads. */
  files?: FileTable[];
  /**
   * Sends one request to the service: to an address the operator's host
   * rules allow (checked on the address it resolves to), over `https` (plain
   * `http` only to a loopback address, where the operator allows it), with
   * redirects never followed, a time limit, and a bound on the body. It
   * honors the service's requests to wait: a `Retry-After` on any answer
   * delays the next request; a `429` or `503` is sent again after the wait,
   * and a wait longer than the sync may take is thrown as `throttled`.
   * Other statuses are returned for the kind to explain.
   */
  fetch(url: string, request: ServiceRequest): Promise<ServiceResponse>;
  /**
   * Whether the operator lets a source sign in as the server itself
   * (`NOVI_SYNC_SERVER_CREDENTIALS`): its cloud role, or the credentials
   * its environment holds. Absent or false: a kind refuses a form that
   * chooses it, and uses only the credentials the form holds.
   */
  serverCredentials?: boolean | undefined;
  /**
   * Tells Novi of a value the connection holds that is as secret as the
   * form's but is not in it: a token it exchanged a credential for, a
   * role's temporary key, secret, and session token. It is taken out of
   * every error and log of the connection as the form's secrets are
   * (`withoutSecrets`). Call it as soon as the value is had, before using
   * it.
   */
  heldSecret?(value: string): void;
}

/** A kind of synced source, registered under its id like an engine. */
export interface SyncedKind {
  /** One installation-managed source, fed by confirmed files instead of a connection form. */
  managedFiles?: boolean;
  /** Its registry id, stored on each data source of the kind; unique among engines too. */
  id: string;
  /** Its name in the list of engines ("Azure DevOps Boards"). */
  displayName: string;
  /** Whether it has never read the service itself, only a stand-in for it (`Driver.experimental`). */
  experimental: boolean;
  /** The connection form. Controls of kind `secret` are stored encrypted, never returned or logged. */
  form: FormSpec;
  /** Names offered before the form is complete, through the service alone. */
  listChoices?: ListChoices<SyncedContext>;
  limits: SyncedLimits;
  /**
   * What the data of a copy depends on in a form's value: the account and
   * what it reads, never the credentials. When it changes, the next sync
   * starts the copy over; replacing a token keeps the published copy and
   * its marks.
   */
  scope(config: FormValue): Json;
  /**
   * The keys of form controls (not secrets) that `scope` does not follow
   * and that are how the source signs in, or whose access it reads with (a
   * way of signing in, a key's id, a role, a tenant), or whose change the
   * kind handles in its marks: a change of one ends the round in progress.
   * Its working copy goes, questions read the published copy, and the next
   * sync begins a round from it, so no copy holds what two sign-ins read.
   * A replaced secret always does this; secrets are not named here.
   */
  endsRound?: readonly string[] | undefined;
  /**
   * The keys of form controls (not secrets) that change nothing of what is
   * read (a rate ceiling): a change of one leaves the round in progress as
   * it is. A secret is never one.
   *
   * Every control that is not a secret is in `scope` (its value changes
   * the scope), in `endsRound`, or here: `syncedDriver` refuses a kind
   * where one is in none, or a secret is named (`checkScope` in
   * `scope.ts`). What a round was begun with is every setting and secret
   * but these (`roundSettings`).
   */
  readsAlike?: readonly string[] | undefined;
  /**
   * For a kind fed by files: of the published copy's marks (by its tables'
   * names there), those the next pulls add to, given the files of now. A
   * table left out is one to read whole, or gone, and none of its rows
   * reach the next copy (`WorkingCopyOptions.base`).
   */
  addsTo?(marks: Readonly<Record<string, Json>>, files: readonly FileTable[]): Record<string, Json>;
  /** Opens a connection for one sync or test. `config` is the form's value with secrets in place. */
  connect(config: FormValue, context: SyncedContext): Promise<SyncedConnection>;
}

export interface SyncedConnection {
  /**
   * Reaches the service and signs in, and says what it reached. Failures
   * are `NoviError`s of code `datasource-unavailable` saying what to check.
   */
  test(signal: AbortSignal): Promise<{ version: string }>;
  /** The tables as the service has them now. */
  tables(signal: AbortSignal): Promise<SyncedTable[]>;
  /** Starts a pull of one of the tables `tables` gave. */
  pull(table: SyncedTable, request: PullRequest): Promise<Pull>;
  /** Releases what the connection holds. */
  close(): Promise<void>;
}
