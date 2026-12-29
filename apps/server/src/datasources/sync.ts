import { isDeepStrictEqual } from "node:util";
import type {
  Connection,
  IntrospectedColumn,
  IntrospectedTable,
  IntrospectOptions,
} from "@novi/connectors";
import {
  baseTypeSchema,
  type FieldEdit,
  isNoviError,
  NoviError,
  newId,
  quotable,
  type SyncProgress,
  type TableEdit,
} from "@novi/core";
import { and, desc, eq, exists, inArray, or, sql } from "drizzle-orm";
import { inIds, inTexts, notInIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { insertRows } from "../db/insert.ts";
import { dataSources, fields, jobs, syncedCopies, tables, uploads } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { queueProfile } from "../pipeline/profile.ts";
import type { Services } from "../services.ts";
import { failFiles, finishPublishedFiles, UPLOAD_UNFINISHED } from "../uploads/copy.ts";
import { holdUploads } from "../uploads/files.ts";
import { wordsOf } from "./connections.ts";
import { uploadedFields } from "./field.ts";
import { addUntyped, asksKinds, readPageKinds, untypedWords } from "./kinds.ts";
import { type HeldTable, ListingWalk, leftAnyOut, leftOutWords } from "./listing.ts";
import { advanceMetadataGeneration, holdRound } from "./metadata.ts";
import { humanize, inferSemanticType } from "./naming.ts";

/**
 * Sync: read a data source's tables and columns from its driver and record
 * them. New tables and fields get a humanized display name and an inferred
 * semantic type. What an administrator edited is never overwritten.
 *
 * - **Rounds and passes.** A round reads every table of the source (of its
 *   chosen schemas), and may take several passes: a pass reads for at most
 *   `SYNC_PASS_MS`, and the next one, queued within a minute, goes on after
 *   the last table the round listed (a driver that cannot begin a listing
 *   there lists from the start). Each table records the round that last
 *   read it, so a pass skips what its round has already read and there is
 *   no limit on how many tables a source has.
 * - **A round ends unfinished** when a pass makes no progress or the round
 *   began more than `SYNC_ROUND_MS` ago: what it read stands, and the next
 *   sync reads every table from the start.
 * - **Gone means gone from a schema read in full.** The driver lists each
 *   schema's tables together (see the driver contract), so once a listing
 *   moves past a schema, that schema was read in full: its tables the round
 *   did not read are marked inactive then. When the listing ends, every
 *   table the round did not read is (including those of schemas no longer
 *   there, or no longer chosen). A table that returns under the same name
 *   is the same row, with its metadata and grants.
 * - **A table the driver found and could not read is neither gone nor
 *   changed** (`IntrospectedTable.unread`): what is recorded of it stays,
 *   however many syncs in a row cannot read it, but for the mark that says
 *   so (`tables.found`); one never recorded is not added, and one marked
 *   gone stays so. The round goes on and ends as any other, naming such
 *   tables in the source's outcome. A round that could read none of the
 *   tables it found has failed: that is the source's fault, not its tables'.
 * - **A name Novi's database cannot hold is left out and told**
 *   (`listing.ts`): what holds it was not read in full, so nothing in it is
 *   marked gone, and the round ends `unfinished` with how much was left
 *   out, since it did not record everything the source has.
 * - **A round reads one database, once.** It belongs to the connection and
 *   the schemas it began with, and it is over when it finishes, when either
 *   of those changes, or when the source is deleted; each of these raises
 *   `syncRound`. A pass holds the source's row while it writes and writes
 *   only for the round that is still the source's, so a pass that was
 *   reading when the connection changed, or one still running after another
 *   finished its round, records nothing more, and the next pass begins a
 *   round that reads every table through the source's connection as it is.
 * - **A pass that stops early** (its time ran out, it was stopped, or the
 *   database failed after some tables were read) leaves the source
 *   `incomplete`, with what the round has read and why it stopped, and
 *   everything it has not read as it was.
 * - **A pass may be held to a condition besides its round** (`SyncHold`):
 *   a database's while the run still has its job (`JobRun.holds`), and the
 *   tables of a synced source's copy while the sync that published it holds
 *   its claim, checked first in each transaction that writes, so a server
 *   whose sync was taken over records nothing.
 * - **A column typed by its values** (`IntrospectedColumn.typeAssumed`) is
 *   read before its table is recorded (`kinds.ts`), within the pass's time:
 *   a pass that runs out records the tables it has read, and the next goes
 *   on after them. A column that could not be read keeps its type, and the
 *   sync says which table it is of.
 * - **Each page is one transaction** that holds the source's row first,
 *   as every change to its tables and fields does (`holdSource`), and reads
 *   what it writes after, so an administrator's edit committed at any
 *   moment is seen and kept.
 */

/** How long one sync job may run before it is stopped. */
export const SYNC_JOB_TIMEOUT_MS = 15 * 60_000;

/**
 * How many syncs of different sources one server runs at a time, so that a
 * slow source does not hold up the others; a source's own are one after
 * another (`syncKey`), and so are those that write a copy (`registerJobs`).
 */
export const SYNCS_AT_ONCE = 2;

/** How long one pass reads before it stops and leaves the rest to the next. */
export const SYNC_PASS_MS = 10 * 60_000;

/**
 * How long a round may go on: one that began longer ago ends unfinished at
 * its next pass, and the next sync reads every table from the start.
 */
export const SYNC_ROUND_MS = 24 * 60 * 60_000;

/**
 * How many passes of a synced source's copy in a row may take its claim and
 * leave no outcome (their server died or stalled) before the next is not
 * run: one that died, and one more, which may have died for another reason.
 * A pass that kills its server (it runs out of memory on what the service
 * sends) would otherwise be handed from server to server, killing each.
 * See `synced_copies.unended_passes`.
 */
export const MAX_UNENDED_PASSES = 2;

/**
 * A condition a pass's writes are made under, besides its round: checked
 * first in each transaction that writes the source's sync state or its
 * tables, holding what it checked until that transaction ends; false, and
 * the pass records nothing more. A synced source's copy gives one, so the
 * tables of a copy are read only by the sync that still holds its claim; a
 * database's sync gives whether the job is still its run's.
 */
export type SyncHold = (tx: Executor) => Promise<boolean>;

/** How much one pass may do; the default unless a test sets less. */
export interface SyncLimits {
  /** Milliseconds of reading; a pass always records at least one page. */
  budgetMs: number;
}

/** What a round says of the tables it found and could not read. */
type Unread = NonNullable<SyncProgress["unread"]>;

/** How many of them a source's outcome names, and how much it says of each; the data model says the rest. */
const UNREAD_NAMED = 10;
const UNREAD_CHARACTERS = 200;

type TableRow = typeof tables.$inferSelect;
type FieldRow = typeof fields.$inferSelect;

/** Rows one statement inserts, which keeps it under the limits on a statement's parameters and its size. */
const INSERT_ROWS = 1000;

const edited = <T extends string>(list: readonly string[], property: T) => list.includes(property);
const tableKey = (schema: string | null, name: string) => JSON.stringify([schema, name]);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The start of `text` in one line. */
function startOf(text: string): string {
  const characters = [...text.replace(/\s+/g, " ").trim()];
  if (characters.length <= UNREAD_CHARACTERS) return characters.join("");
  return `${characters.slice(0, UNREAD_CHARACTERS).join("")}…`;
}

/** Whether a table's round is other than `round` (it was not read in this round). */
const notReadIn = (round: number) =>
  or(sql`${tables.seenRound} is null`, sql`${tables.seenRound} <> ${round}`);

/**
 * Records one page of a listing: upserts its tables and their columns,
 * marking each read in `round`, and skips the tables the round already
 * read. A table the driver could not read is only marked so, with why and
 * its names as `said` lets them be told. Run in the page's transaction after
 * `holdRound`: the source's row, which every change to its tables and fields
 * holds first (`holdSource`), keeps what it reads here as it is until it
 * commits. Columns of `uploaded` files are shown under their own names, and
 * keep their fields when only the case of their letters changes.
 */
async function applyPage(
  tx: Executor,
  now: Date,
  datasourceId: string,
  round: number,
  page: readonly HeldTable[],
  uploaded: boolean,
  said: (text: string) => string,
): Promise<PageResult> {
  if (page.length === 0) return { read: 0, marked: 0, unread: [], changed: false };
  const foundOf = (table: IntrospectedTable) => ({
    description: table.description,
    mainTime: table.mainTime,
  });
  const names = [...new Set(page.map(({ table }) => table.name))];
  const existing = await tx
    .select()
    .from(tables)
    .where(and(eq(tables.datasourceId, datasourceId), inTexts(tables.name, names)));
  const byKey = new Map(existing.map((row) => [tableKey(row.schema, row.name), row]));
  let changed = false;
  let marked = 0;
  const unread: PageResult["unread"] = [];
  const toRead: ({ tableId: string } & HeldTable)[] = [];
  const found: (typeof tables.$inferInsert)[] = [];
  /** Tables the listing gives as they are held: all of these are marked read together. */
  const asBefore: string[] = [];

  for (const held of page) {
    const { table } = held;
    const prior = byKey.get(tableKey(table.schema, table.name));
    const seen = prior?.seenRound === round;
    // Read in this round. One that could not be is taken if this pass's listing can read it.
    if (seen && prior.found.unread === undefined) continue;
    if (table.unread !== undefined) {
      const reason = quotable(said(table.unread));
      unread.push({
        schema: table.schema === null ? null : startOf(quotable(said(table.schema))),
        name: startOf(quotable(said(table.name))),
        reason: startOf(reason),
      });
      if (prior !== undefined && !seen) {
        marked += 1;
        await tx
          .update(tables)
          .set({ seenRound: round, found: { ...prior.found, unread: reason } })
          .where(eq(tables.id, prior.id));
      }
      continue;
    }
    const tableId = prior?.id ?? newId(now.getTime());
    toRead.push({ tableId, ...held });
    if (prior) {
      if (!prior.active || prior.kind !== table.kind) changed = true;
      const next: Partial<TableRow> = {
        kind: table.kind,
        rowEstimate: table.rowEstimate,
        partitionKey: table.partitionKey,
        sortKey: table.sortKey,
        active: true,
        ...(table.description !== null && !edited<TableEdit>(prior.edited, "description")
          ? { description: table.description }
          : {}),
        ...(edited<TableEdit>(prior.edited, "mainTime") ? {} : { mainTime: table.mainTime }),
        found: foundOf(table),
      };
      if (
        Object.entries(next).every(([key, value]) =>
          isDeepStrictEqual(prior[key as keyof TableRow], value),
        )
      ) {
        asBefore.push(tableId);
        continue;
      }
      await tx
        .update(tables)
        .set({ ...next, seenRound: round, updatedAt: now })
        .where(eq(tables.id, tableId));
    } else {
      changed = true;
      found.push({
        id: tableId,
        datasourceId,
        schema: table.schema,
        name: table.name,
        displayName: humanize(table.name),
        description: table.description,
        kind: table.kind,
        visible: true,
        active: true,
        rowEstimate: table.rowEstimate,
        partitionKey: table.partitionKey,
        sortKey: table.sortKey,
        mainTime: table.mainTime,
        seenRound: round,
        edited: [],
        found: foundOf(table),
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  if (toRead.length === 0) return { read: 0, marked, unread, changed };
  for (let i = 0; i < found.length; i += INSERT_ROWS)
    await tx.insert(tables).values(found.slice(i, i + INSERT_ROWS));
  if (asBefore.length > 0) {
    await tx
      .update(tables)
      .set({ seenRound: round, updatedAt: now })
      .where(inIds(tables.id, asBefore));
  }
  const fieldRows = await tx
    .select()
    .from(fields)
    .where(
      inIds(
        fields.tableId,
        toRead.map((entry) => entry.tableId),
      ),
    );
  const byTable = new Map<string, FieldRow[]>();
  for (const row of fieldRows) {
    const list = byTable.get(row.tableId) ?? [];
    list.push(row);
    byTable.set(row.tableId, list);
  }
  const inserts: FieldRow[] = [];
  const kept: string[] = [];
  const updates: (() => Promise<unknown>)[] = [];
  for (const { tableId, ...held } of toRead) {
    const rows = byTable.get(tableId) ?? [];
    if (applyColumns(tx, now, tableId, held, rows, uploaded, inserts, kept, updates)) {
      changed = true;
    }
  }
  for (const update of updates) await update();
  // Fields no longer there go before the new ones arrive, which are not in `kept`.
  const gone = await tx
    .update(fields)
    .set({ active: false, updatedAt: now })
    .where(
      and(
        inIds(
          fields.tableId,
          toRead.map((entry) => entry.tableId),
        ),
        eq(fields.active, true),
        ...(kept.length > 0 ? [notInIds(fields.id, kept)] : []),
      ),
    )
    .returning({ id: fields.id });
  if (gone.length > 0) changed = true;
  if (uploaded) for (const field of inserts) field.displayName = field.name;
  for (let i = 0; i < inserts.length; i += INSERT_ROWS)
    await insertRows(tx, fields, inserts.slice(i, i + INSERT_ROWS));
  return { read: toRead.length, marked, unread, changed };
}

/** What a page of a listing came to. */
interface PageResult {
  /** Tables read that the round had not. */
  read: number;
  /** Recorded tables found to be unreadable that the round had not come to. */
  marked: number;
  /** Every table of the page that could not be read, recorded or not. */
  unread: Unread["named"];
  /** Whether a table or a field appeared, went, or changed shape. */
  changed: boolean;
}

/** `before` with the unreadable tables of another page. */
function withUnread(before: Unread | undefined, page: PageResult["unread"]): Unread | undefined {
  if (page.length === 0) return before;
  const named = [...(before?.named ?? []), ...page].slice(0, UNREAD_NAMED);
  return { tables: (before?.tables ?? 0) + page.length, named };
}

/** What an administrator reads about a sync that could not read some tables, or `none` of those it found. */
function unreadMessage({ tables: count, named }: Unread, none = false): string {
  const many = `${count.toLocaleString("en-US")} tables`;
  const found = none
    ? count === 1
      ? "The one table found could not be read."
      : `None of the ${many} found could be read.`
    : `${count === 1 ? "1 table" : many} could not be read.`;
  const them = count === 1 ? "it" : "them";
  const kept = `${found} What Novi had of ${them} is kept as it was, and the next sync tries ${them} again.`;
  const each = named.map(
    ({ schema, name, reason }) => `"${schema === null ? "" : `${schema}.`}${name}": ${reason}`,
  );
  const left = count - named.length;
  if (left > 0) each.push(`and ${left.toLocaleString("en-US")} more.`);
  return `${kept} ${each.join(" · ")}`;
}

/**
 * Compares a table's columns with its fields: collects the new ones to
 * insert, the ids of those still there, and an update for each that
 * changed. In a table that was not read in full, a field the listing does
 * not name may be a column that was left out: it stays as it was, but in no
 * key, since the listing says which columns make those. Says whether any
 * field appeared or changed shape.
 */
function applyColumns(
  tx: Executor,
  now: Date,
  tableId: string,
  { table, whole, untold }: HeldTable,
  existing: readonly FieldRow[],
  uploaded: boolean,
  inserts: FieldRow[],
  kept: string[],
  pending: (() => Promise<unknown>)[],
): boolean {
  const byName = new Map(existing.map((row) => [row.name, row]));
  const held = uploaded ? uploadedFields(existing) : (name: string) => byName.get(name);
  const keys = new Map(table.foreignKeys.map((fk) => [fk.column, fk]));
  let changed = false;

  for (const column of table.columns) {
    const reference = keys.get(column.name);
    const foreignKey = reference
      ? {
          schema: reference.references.schema,
          table: reference.references.table,
          column: reference.references.column,
          declaredBy: "database" as const,
          enforced: reference.enforced,
        }
      : null;
    const prior = held(column.name);
    // No value told this type, so the one read when there were some stands.
    const known = baseTypeSchema.safeParse(prior?.baseType);
    const baseType =
      column.typeAssumed &&
      (untold.has(column.name) || prior?.databaseType === column.databaseType) &&
      known.success
        ? known.data
        : column.baseType;
    const inferred = inferSemanticType({
      name: column.name,
      baseType,
      // A key the engine only declares still names its rows.
      primaryKey: column.primaryKey || column.declaredPrimaryKey,
      foreignKey: reference !== undefined,
    });
    const found = {
      ...(prior && prior.name !== column.name ? { storedAs: column.name } : {}),
      ...(column.exactGrouping ? { exactGrouping: column.exactGrouping } : {}),
      description: column.description,
      temporalStorage: column.temporalStorage,
      foreignKey: reference ? { ...reference.references, enforced: reference.enforced } : null,
    };
    if (!prior) {
      changed = true;
      inserts.push(newField(now, tableId, column, inferred, foreignKey, found));
      continue;
    }
    kept.push(prior.id);
    const own = prior.edited;
    // Words that could not be held say nothing: those kept before stand while the kind is the same.
    const told = !untold.has(column.name) || prior.baseType !== baseType;
    const next: Partial<FieldRow> = {
      databaseType: told ? column.databaseType : prior.databaseType,
      baseType,
      nullable: column.nullable,
      primaryKey: column.primaryKey,
      declaredPrimaryKey: column.declaredPrimaryKey,
      position: column.position,
      active: true,
      ...(uploaded && !edited<FieldEdit>(own, "displayName") ? { displayName: column.name } : {}),
      ...(edited<FieldEdit>(own, "temporalStorage")
        ? {}
        : { temporalStorage: column.temporalStorage }),
      ...(edited<FieldEdit>(own, "semanticType") ? {} : { semanticType: inferred }),
      ...(edited<FieldEdit>(own, "foreignKey") ? {} : { foreignKey }),
      ...(column.description !== null && !edited<FieldEdit>(own, "description")
        ? { description: column.description }
        : {}),
      // What was learned of its values was learned of them as another type.
      ...(baseType === prior.baseType ? {} : { fingerprint: null }),
      found,
    };
    const differs = Object.entries(next).filter(
      ([key, value]) => !same(prior[key as keyof FieldRow], value),
    );
    if (differs.length === 0) continue;
    const shape = new Set([
      "active",
      "displayName",
      "databaseType",
      "baseType",
      "position",
      "nullable",
      "primaryKey",
      "declaredPrimaryKey",
      "temporalStorage",
      "foreignKey",
    ]);
    if (
      prior.found.exactGrouping !== found.exactGrouping ||
      prior.found.storedAs !== found.storedAs ||
      differs.some(([key]) => shape.has(key))
    )
      changed = true;
    pending.push(() =>
      tx
        .update(fields)
        .set({ ...next, updatedAt: now })
        .where(eq(fields.id, prior.id)),
    );
  }
  if (whole) return changed;
  const listed = new Set(kept);
  for (const field of existing) {
    if (!field.active || listed.has(field.id)) continue;
    kept.push(field.id);
    if (!field.primaryKey && !field.declaredPrimaryKey) continue;
    changed = true;
    pending.push(() =>
      tx
        .update(fields)
        .set({ primaryKey: false, declaredPrimaryKey: false, updatedAt: now })
        .where(eq(fields.id, field.id)),
    );
  }
  return changed;
}

function newField(
  now: Date,
  tableId: string,
  column: IntrospectedColumn,
  semanticType: string | null,
  foreignKey: FieldRow["foreignKey"],
  found: FieldRow["found"],
): FieldRow {
  return {
    id: newId(now.getTime()),
    tableId,
    name: column.name,
    displayName: humanize(column.name),
    description: column.description,
    databaseType: column.databaseType,
    baseType: column.baseType,
    semanticType,
    temporalStorage: column.temporalStorage,
    position: column.position,
    nullable: column.nullable,
    primaryKey: column.primaryKey,
    declaredPrimaryKey: column.declaredPrimaryKey,
    foreignKey,
    visibility: "visible",
    display: null,
    fingerprint: null,
    active: true,
    edited: [],
    found,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Marks inactive the tables the round has not read: of one schema read in
 * full, or (`schema` undefined) of the whole source once a listing ended.
 * Says whether any were.
 */
async function retireUnread(
  tx: Executor,
  now: Date,
  datasourceId: string,
  round: number,
  schema?: string | null,
): Promise<boolean> {
  const gone = await tx
    .update(tables)
    .set({ active: false, updatedAt: now })
    .where(
      and(
        eq(tables.datasourceId, datasourceId),
        eq(tables.active, true),
        notReadIn(round),
        ...(schema === undefined ? [] : [sql`${tables.schema} is not distinct from ${schema}`]),
      ),
    )
    .returning({ id: tables.id });
  return gone.length > 0;
}

/**
 * Counts the tables of a schema the round has not read as read in it: the
 * listing moved past the schema but left out a table of it, so none of them
 * is known to be gone, and each stays as it was.
 */
async function keepUnread(
  tx: Executor,
  datasourceId: string,
  round: number,
  schema: string | null,
): Promise<void> {
  await tx
    .update(tables)
    .set({ seenRound: round })
    .where(
      and(
        eq(tables.datasourceId, datasourceId),
        eq(tables.active, true),
        notReadIn(round),
        sql`${tables.schema} is not distinct from ${schema}`,
      ),
    );
}

/**
 * A source's listing, page by page. A page with columns to be typed by their
 * values is given once its listing is closed, so that reading them never
 * waits for a connection the listing holds, and the listing goes on after it.
 */
async function* listed(
  connection: Connection,
  options: IntrospectOptions,
  resumes: boolean,
): AsyncGenerator<IntrospectedTable[]> {
  let from = options;
  for (;;) {
    let asking: IntrospectedTable[] = [];
    for await (const page of connection.introspect(from)) {
      if (resumes && page.some(asksKinds)) {
        asking = page;
        break;
      }
      yield page;
    }
    const last = asking.at(-1);
    if (!last) return;
    yield asking;
    from = { ...options, after: { schema: last.schema, name: last.name } };
  }
}

/** What an administrator reads about a sync that stopped before it read every table. */
function stoppedMessage(stoppedBy: SyncProgress["stoppedBy"], error: unknown): string {
  switch (stoppedBy) {
    case "time-limit":
      return "This data source has more tables than Novi reads in one pass. The next pass continues where this one stopped; choosing the schemas Novi reads makes each sync shorter.";
    case "stopped":
    case "requested":
      return "The sync was stopped before it read every table. The next pass continues where it stopped.";
    case "error":
      return `${failureWords(error)} The tables it had not read yet are kept as they were.`;
  }
}

/** A pass's failure in an administrator's words: the driver's own, or Novi's when it gave none. */
const failureWords = (error: unknown): string =>
  isNoviError(error)
    ? quotable(error.message)
    : "The sync stopped unexpectedly; the server log has details.";

/** What an administrator reads about a round that ended before it read every table. */
function unfinishedMessage(why: "no-progress" | "too-old", error: unknown): string {
  const after =
    "The tables it read are kept as it read them, and the next sync reads every table from the start.";
  if (why === "too-old") {
    return `It was still reading after ${Math.round(SYNC_ROUND_MS / 3_600_000)} hours. ${after}`;
  }
  return error === null
    ? `Its last pass read no table it had not read. ${after}`
    : `Its last pass read no table it had not read: ${failureWords(error)} ${after}`;
}

/**
 * One pass of a source's sync: begins a round unless one is unfinished,
 * reads the listing page by page within `limits.budgetMs` (from where the
 * round stopped, when the driver can begin a listing there), and records
 * the source as synced, incomplete, unfinished, or failed. A failure is
 * rethrown, so the job is retried. A pass whose round ended under it
 * records nothing and returns.
 *
 * A round ends unfinished, keeping what it read, when a pass makes no
 * progress (its listing neither ended nor gave a table the round had not
 * read), or when it began more than `SYNC_ROUND_MS` ago: the next sync
 * reads every table from the start, so a round that ends `ok` has read
 * every table once since it began. A round whose listing ended but left out
 * names that cannot be held ends unfinished too, saying what it left out.
 */
export async function syncDatasource(
  services: Services,
  datasourceId: string,
  options: { signal?: AbortSignal; limits?: SyncLimits; hold?: SyncHold } = {},
): Promise<void> {
  const { signal, hold } = options;
  /** Whether the pass may write: its `hold`, checked first in each transaction that writes. */
  const holds = async (tx: Executor) => hold === undefined || (await hold(tx));
  const budgetMs = options.limits?.budgetMs ?? SYNC_PASS_MS;
  const begun = services.clock.now();
  const fresh = sql`${dataSources.syncProgress} is null`;
  const began = await transaction(services.db, async (tx) => {
    if (!(await holds(tx))) return null;
    const [row] = await tx
      .update(dataSources)
      .set({
        syncStatus: "running",
        // When its round began: a new round begins now.
        syncStartedAt: sql`case when ${fresh} or ${dataSources.syncStartedAt} is null then ${begun.toISOString()}::timestamptz else ${dataSources.syncStartedAt} end`,
        syncRound: sql`case when ${fresh} then ${dataSources.syncRound} + 1 else ${dataSources.syncRound} end`,
      })
      .where(eq(dataSources.id, datasourceId))
      .returning({
        round: dataSources.syncRound,
        engine: dataSources.engine,
        schemas: dataSources.schemas,
        secrets: dataSources.secrets,
        progress: dataSources.syncProgress,
        startedAt: dataSources.syncStartedAt,
      });
    return { source: row };
  });
  if (began === null) {
    services.logger.info("A sync pass recorded nothing: another sync of the source holds it.", {
      datasourceId,
    });
    return;
  }
  const { source } = began;
  if (!source) return; // Deleted since the job was queued.
  const { round, schemas: chosen } = source;
  const files = services.syncedKinds.get(source.engine)?.managedFiles;
  const engine = services.engines.get(source.engine);
  const resumes = engine?.driver.capabilities.resumesListing === true;
  const tooOld =
    source.startedAt !== null && begun.getTime() - source.startedAt.getTime() >= SYNC_ROUND_MS;
  const until = Date.now() + budgetMs;
  const before = source.progress;
  /** Tables the round has read, this pass's included. */
  let read = before?.tables ?? 0;
  /** Tables this pass came to, read or not, that the round had not. */
  let gained = 0;
  /**
   * Tables found that could not be read: the round's so far where the
   * listing goes on after them, and none where it comes to them again.
   */
  let unread = resumes ? before?.unread : undefined;
  /** The last table listed: a listing that resumes begins after it. */
  let through = before?.through ?? null;
  /** Schemas read in full before this pass: earlier passes' when this one goes on after them. */
  const passedBefore = resumes ? (before?.schemas ?? 0) : 0;
  /** Where a listing that resumes begins; any other lists from the start, and counts from it. */
  const resumesAt = resumes && before?.through ? before.through : null;
  const walk = new ListingWalk(
    resumesAt === null ? null : { schema: resumesAt.schema, leftOut: before?.leftOut },
  );
  /** The schemas moved past and what was left out, as of the last page recorded (as `through` is). */
  let past = { schemas: passedBefore, leftOut: walk.leftOut };
  let stoppedBy: SyncProgress["stoppedBy"] | null = null;
  let failure: unknown = null;
  /** The tables of the round with a column whose values could not be read, and why, where the source said. */
  let untyped = before?.untyped;
  let refused: string | null = null;
  /** Set when a write found the round over: nothing more is recorded. */
  let ended = false;
  const roundEnded = () => {
    services.logger.info(
      "A sync pass stopped: its data source's connection or schemas changed, it was deleted, or another sync of it took over.",
      { datasourceId, tables: read },
    );
  };
  const progressNow = (why: SyncProgress["stoppedBy"]): SyncProgress => ({
    tables: read,
    schemas: past.schemas,
    through,
    stoppedBy: why,
    ...(unread === undefined ? {} : { unread }),
    ...(leftAnyOut(past.leftOut) ? { leftOut: past.leftOut } : {}),
    ...(untyped ? { untyped } : {}),
  });

  let pool: Awaited<ReturnType<Services["connections"]["lease"]>> | null = null;
  try {
    if (tooOld) throw new RoundTooOld();
    pool = await services.connections.lease(datasourceId);
    const said = wordsOf(services.secrets, { id: datasourceId, secrets: source.secrets });
    const listing = listed(
      pool.connection,
      {
        ...(chosen !== null ? { schemas: chosen } : {}),
        ...(resumesAt === null ? {} : { after: resumesAt }),
        ...(signal ? { signal } : {}),
      },
      resumes,
    );
    let timeUp = false;
    for await (const batch of listing) {
      // Out of time, and the listing goes on: this pass ends here. (A listing that ends instead is complete.)
      if (timeUp) {
        stoppedBy = "time-limit";
        break;
      }
      // What their values say of columns the database names no type for, before they are recorded.
      const wanted = batch.filter(
        (table) => chosen === null || (table.schema !== null && chosen.includes(table.schema)),
      );
      const kinds = await readPageKinds(services, datasourceId, engine?.dialect, wanted, {
        until,
        signal,
      });
      untyped = addUntyped(untyped, kinds.untyped);
      refused = kinds.refused ?? refused;
      const typed = new Map(kinds.tables.map((table, at) => [wanted[at], table]));
      // Time ran out among its tables: the rest are the next pass's.
      const cut = typed.size < wanted.length;
      const page = walk.page(
        cut ? kinds.tables : batch.map((table) => typed.get(table) ?? table),
        chosen,
      );
      const reached = page.last ?? through;
      const after = { schemas: passedBefore + walk.passed.size, leftOut: walk.leftOut };
      const now = services.clock.now();
      const applied = await transaction(services.db, async (tx) => {
        if (!(await holds(tx)) || !(await holdRound(tx, datasourceId, round))) return null;
        const result = await applyPage(
          tx,
          now,
          datasourceId,
          round,
          page.tables,
          services.syncedKinds.get(source.engine)?.managedFiles === true,
          said,
        );
        let changed = result.changed;
        for (const { schema, whole } of page.passed) {
          if (!whole) await keepUnread(tx, datasourceId, round, schema);
          else if (await retireUnread(tx, now, datasourceId, round, schema)) changed = true;
        }
        const all = withUnread(unread, result.unread);
        // Kept as it goes, so a pass that ends without a word still leaves its round to continue.
        const { schemas, leftOut } = after;
        const progress: SyncProgress = {
          tables: read + result.read,
          schemas,
          through: reached,
          stoppedBy: before?.stoppedBy ?? "time-limit",
          ...(leftAnyOut(leftOut) ? { leftOut } : {}),
          ...(untyped ? { untyped } : {}),
        };
        await tx
          .update(dataSources)
          .set({ syncProgress: { ...progress, ...(all === undefined ? {} : { unread: all }) } })
          .where(eq(dataSources.id, datasourceId));
        if (changed) {
          await advanceMetadataGeneration(services, tx, datasourceId);
        }
        return { ...result, all };
      });
      if (applied === null) {
        ended = true;
        break;
      }
      read += applied.read;
      unread = applied.all;
      // A listing that goes on after a table never comes to it again, recorded or not.
      const advanced = applied.read + (resumes ? applied.unread.length : applied.marked);
      gained += advanced;
      through = reached;
      past = after;
      if (signal?.aborted) {
        stoppedBy = "stopped";
        break;
      }
      if (cut) {
        stoppedBy = "time-limit";
        break;
      }
      if (advanced > 0 && Date.now() >= until) timeUp = true;
    }
  } catch (error) {
    failure = error instanceof RoundTooOld ? null : error;
    stoppedBy = signal?.aborted ? "stopped" : "error";
  } finally {
    pool?.release();
  }

  if (ended) return roundEnded();
  /** What the source's state says where the round found tables and could read none. */
  let noneRead: string | null = null;
  if (stoppedBy === null && read === 0 && unread !== undefined) {
    stoppedBy = "error";
    noneRead = unreadMessage(unread, true);
    // Why holds the engine's words, which are for the state and not for the log.
    failure = new NoviError("datasource-unavailable", "None of the tables found could be read.");
  }
  const now = services.clock.now();
  if (stoppedBy === null) {
    // The listing ended: every table of the chosen schemas was read, or could not be, but for
    // what it left out.
    const passed = walk.end();
    const { leftOut } = walk;
    const partly = leftAnyOut(leftOut);
    const told = [
      ...(partly ? [leftOutWords(leftOut)] : []),
      ...(unread === undefined ? [] : [unreadMessage(unread)]),
      ...(untyped ? [quotable(untypedWords(untyped, refused))] : []),
    ];
    const outcome: Partial<typeof dataSources.$inferInsert> = {
      ...(partly ? { syncStatus: "unfinished" } : { syncStatus: "ok", lastSyncedAt: now }),
      lastSyncError: told.length === 0 ? null : told.join(" "),
    };
    const finished = await transaction(services.db, async (tx) => {
      if (!(await holds(tx)) || !(await holdRound(tx, datasourceId, round))) return false;
      let changed = false;
      for (const { schema, whole } of passed) {
        if (!whole) await keepUnread(tx, datasourceId, round, schema);
        else if (await retireUnread(tx, now, datasourceId, round, schema)) changed = true;
      }
      // What is in no schema it listed is gone, unless one of those it could not name holds it.
      if (leftOut.schemas === 0 && (await retireUnread(tx, now, datasourceId, round))) {
        changed = true;
      }
      if (changed) await advanceMetadataGeneration(services, tx, datasourceId);
      await tx
        .update(dataSources)
        .set({
          ...outcome,
          syncProgress: null,
          // The round is over: a pass of it still running elsewhere records nothing more.
          syncRound: round + 1,
        })
        .where(eq(dataSources.id, datasourceId));
      if (files) await finishPublishedFiles(tx, datasourceId);
      return true;
    });
    if (!finished) return roundEnded();
    // How many alone: why a table could not be read holds the engine's words.
    const facts = {
      datasourceId,
      tables: read,
      ...(unread === undefined ? {} : { unread: unread.tables }),
    };
    if (partly) {
      const { schemas, tables: without, columns } = leftOut;
      services.logger.warn(
        "A sync left out names that hold characters Novi's database cannot hold.",
        { ...facts, leftOut: { schemas, tables: without, columns } },
      );
    } else services.logger.info("Synced a data source.", facts);
    await queueProfile(services, services.db, datasourceId);
    return;
  }

  // What a round whose time is over failed at is not the source's state, and is not tried again.
  const stillThisRound = and(eq(dataSources.id, datasourceId), eq(dataSources.syncRound, round));
  /** Records how the pass ended, if its round is still the source's and it still holds; says whether. */
  const end = (state: Partial<typeof dataSources.$inferInsert>) =>
    transaction(services.db, async (tx) => {
      if (!(await holds(tx))) return false;
      const recorded = await tx
        .update(dataSources)
        .set(state)
        .where(stillThisRound)
        .returning({ id: dataSources.id });
      if (
        files &&
        recorded.length &&
        !signal?.aborted &&
        (state.syncStatus === "failed" || state.syncStatus === "unfinished")
      )
        await finishPublishedFiles(tx, datasourceId, true);
      return recorded.length > 0;
    });
  if (read === 0 && failure !== null) {
    // Nothing of this round was read: the source could not be listed, or no table of it read.
    const recorded = await end({
      syncStatus: "failed",
      lastSyncError: noneRead ?? failureWords(failure),
      syncProgress: null,
    });
    if (!recorded) return roundEnded();
    throw failure;
  }
  if (tooOld || gained === 0) {
    // The round goes no further: what it read stands, and the next sync begins another.
    const recorded = await end({
      syncStatus: "unfinished",
      lastSyncError: unfinishedMessage(tooOld ? "too-old" : "no-progress", failure),
      syncProgress: null,
      syncRound: round + 1,
    });
    if (!recorded) return roundEnded();
    services.logger.warn("A sync ended before it read every table; the next one starts over.", {
      datasourceId,
      tables: read,
      why: tooOld ? "too-old" : "no-progress",
    });
    if (failure !== null) throw failure;
    return;
  }
  const recorded = await end({
    syncStatus: "incomplete",
    lastSyncError: stoppedMessage(stoppedBy, failure),
    syncProgress: progressNow(stoppedBy),
  });
  if (!recorded) return roundEnded();
  services.logger.warn("A sync stopped before it read every table; the next pass continues.", {
    datasourceId,
    tables: read,
    stoppedBy,
  });
  if (failure !== null) throw failure;
}

/** A round that began too long ago: the pass ends it without reading. */
class RoundTooOld extends Error {}

/**
 * Queues a sync for each source whose interval has passed since its last
 * attempt, and at once for one whose last pass ran out of time or was
 * stopped by its server, so a large source is read in passes one after
 * another, and for one that has not begun a sync since it was added or its
 * connection or schemas changed. A synced source whose service asked Novi
 * to wait is not queued until the wait is over; one an administrator
 * stopped waits for its interval; one whose passes stopped their servers
 * (`MAX_UNENDED_PASSES`) waits for an administrator to sync it.
 */
export async function queueDueSyncs(services: Services): Promise<void> {
  const now = services.clock.now().getTime();
  await endLeftSyncs(services);
  const sources = await services.db
    .select({
      id: dataSources.id,
      engine: dataSources.engine,
      interval: dataSources.syncIntervalMinutes,
      startedAt: dataSources.syncStartedAt,
      progress: dataSources.syncProgress,
      waitUntil: syncedCopies.waitUntil,
      claim: syncedCopies.claim,
      unendedPasses: syncedCopies.unendedPasses,
    })
    .from(dataSources)
    .leftJoin(syncedCopies, eq(syncedCopies.datasourceId, dataSources.id));
  for (const source of sources) {
    if (source.waitUntil !== null && source.waitUntil.getTime() > now) continue;
    // Its passes stopped their servers: it waits for an administrator (`syncAgain`). One whose
    // last pass still holds the claim is queued, so the next pass ends its round in words.
    const held = (source.unendedPasses ?? 0) >= MAX_UNENDED_PASSES && source.claim === null;
    if (held) continue;
    const continuing =
      source.progress?.stoppedBy === "time-limit" || source.progress?.stoppedBy === "stopped";
    if (!continuing && services.syncedKinds.get(source.engine)?.managedFiles) continue;
    const due =
      continuing ||
      source.startedAt === null ||
      source.startedAt.getTime() + source.interval * 60_000 <= now;
    if (due) await queueSync(services, services.db, source.id);
  }
}

/**
 * Ends what is said to be under way though the last job for it failed: its
 * last try could not record how it ended, as where its server died. The
 * files it was to bring in fail with it, or no other could be added. A pass
 * that is to be followed by another ends its job as done, and is left alone.
 */
async function endLeftSyncs({ db }: Pick<Services, "db">): Promise<void> {
  const filesOf = db
    .select({ id: uploads.id })
    .from(uploads)
    .where(
      and(eq(uploads.source, dataSources.id), inArray(uploads.stage, ["reading", "published"])),
    );
  // One that waits or runs comes first: it has not finished.
  const lastJobOf = db
    .select({ status: jobs.status })
    .from(jobs)
    .where(eq(jobs.dedupeKey, sql`${syncKey("")}::text || ${dataSources.id}::text`))
    .orderBy(desc(jobs.finishedAt), desc(jobs.createdAt))
    .limit(1);
  const isLeft = and(
    or(eq(dataSources.syncStatus, "running"), exists(filesOf)),
    // Of one that failed long ago, before a server that was away came back, the row may be gone.
    eq(sql`coalesce((${lastJobOf}), 'failed')`, "failed"),
  );
  const left = db.select({ id: dataSources.id }).from(dataSources).where(isLeft);
  if ((await left).length === 0) return;
  await transaction(db, async (tx) => {
    // Nobody confirms a file meanwhile, and none of the sources changes from here on: a server
    // held up in the last try may have ended it just now, which the next statement sees.
    await holdUploads(tx);
    const held = await tx
      .select({ id: dataSources.id })
      .from(dataSources)
      .where(isLeft)
      .for("update");
    const ended = await tx
      .update(dataSources)
      .set({
        syncStatus: "failed",
        lastSyncError:
          "This sync ended without saying how: its server stopped, or could not record it. Sync now to try again.",
        syncProgress: null,
      })
      .where(
        and(
          inIds(
            dataSources.id,
            held.map(({ id }) => id),
          ),
          isLeft,
        ),
      )
      .returning({ id: dataSources.id });
    for (const { id } of ended) {
      await failFiles(tx, id, UPLOAD_UNFINISHED);
      // That server may go on where it was: it writes nothing without the claim, and no other pass
      // goes on with the file it may still write.
      await tx
        .update(syncedCopies)
        .set({ claim: null, working: null })
        .where(eq(syncedCopies.datasourceId, id));
    }
  });
}

/** The key that keeps one sync of a source waiting or running at a time. */
export const syncKey = (datasourceId: string) => `sync:${datasourceId}`;

/**
 * Queues a sync of one source now, unless one is already waiting or
 * running; `sooner` (a person asked, or changed what it failed for) brings
 * one that waits to be tried again forward to now, and forgets a stop asked
 * of it before. Returns the new job's id, or null when one was already there.
 */
export async function queueSync(
  services: Pick<Services, "jobs">,
  executor: Executor,
  datasourceId: string,
  { sooner = false }: { sooner?: boolean } = {},
): Promise<string | null> {
  if (sooner) {
    // First, so that a server that takes the job once it is due finds the stop gone.
    const waiting = executor
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.dedupeKey, syncKey(datasourceId)), eq(jobs.status, "queued")));
    await executor
      .update(syncedCopies)
      .set({ stopJobId: null })
      .where(
        and(eq(syncedCopies.datasourceId, datasourceId), inArray(syncedCopies.stopJobId, waiting)),
      );
  }
  return services.jobs.enqueue(executor, {
    kind: "sync",
    payload: { datasourceId },
    dedupeKey: syncKey(datasourceId),
    sooner,
  });
}
