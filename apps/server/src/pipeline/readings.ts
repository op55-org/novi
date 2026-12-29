import { createHash } from "node:crypto";
import { plainData } from "@novi/connectors";
import {
  BASE_TYPES,
  type BaseType,
  NoviError,
  ofPivot,
  PIVOT_KEYS_TOO_LONG,
  pivotColumns,
  pivotShape,
  type Query,
  type QueryColumn,
  queryColumnSchema,
  type ResultSet,
  SEALED_COLUMNS_LENGTH,
  SQL_LANGUAGE,
  TABLE_VIEW_VERSION,
  type TableAccess,
  type TableSource,
  type TableView,
  VIEW_PIVOT_BLOCK,
  VIEW_PIVOT_KEY_TEXT,
  type ViewGroupValue,
  type ViewReading,
  type ViewSort,
  type ViewWindow,
  type ViewWindowEnd,
  valueAt,
} from "@novi/core";
import {
  GROUP_CHILDREN,
  GROUP_ROWS,
  GROUP_VALUE,
  isViewRefusal,
  type Place,
  placeAfter,
  placeStands,
  type ReadingOrder,
  type ResolvedQuery,
  readingOrder,
  type ViewEngine,
  type WindowQuery,
  wholeTable,
} from "@novi/query";
import { z } from "zod";
import { seesAllRows } from "../access/checker.ts";
import type { SecretBox } from "../platform/secret-box.ts";
import type { HeldResultSet } from "./stream.ts";

/**
 * Readings of a table and their places ("Large tables" in the
 * architecture): what the server seals into a reading's token and a
 * place, what it checks when they come back, and a window's answer made
 * from its result. A window runs through the pipeline as any run
 * (`run.ts`); this is what is particular to it.
 *
 * - A reading's token is sealed with the installation's key and bound to
 *   the person and to what is read: a question at a revision with its
 *   values, a card under its filters at its revisions, or a query with its
 *   values. It holds the instant the answer's relative periods are computed
 *   from, and what the rows are of, so a reading expires when they change.
 * - A place is sealed and bound to its reading and its list: the part (rows
 *   or groups), the open group, and the order. Anywhere else it does not
 *   open.
 */

/** A reading as its token holds it. */
export interface Reading {
  id: string;
  /** When its first window was read, in epoch milliseconds. */
  startedAt: number;
  /** The instant its relative periods are computed from, in epoch milliseconds. */
  now: number;
  /** The source's settings and metadata as they were: a change expires it. */
  settingsVersion: number;
  metadataGeneration: number;
  /** For a synced source, when the copy read was taken; a newer copy expires it. */
  asOf: number | null;
  /** The engine's estimate of the answer's rows; null where it has none. */
  estimate: number | null;
  /** For a query written in SQL: a digest of its columns as its first window took them. */
  columns: string | null;
  /**
   * A digest of what its question stands on (`basisDigest`): the questions
   * it is built on as they ask, and the units of time and widths of bins
   * chosen in all of them. A nested question saved again, or a profile made
   * since, expires it: rows grouped or selected otherwise do not go on from
   * these, even where the answer's columns look the same.
   */
  basis: string;
  /**
   * A digest of the row policies its first window applied, with the
   * person's attributes: a change to them (a grant's policy, an attribute)
   * expires it, so no table shows rows read under two policies.
   */
  policies: string;
  /** The pivot it reads, and the keys across it gave out. */
  pivot?: PivotKeys;
}

/**
 * The keys across a reading gave out, as its token holds them: not the
 * keys, which the page sends back a block at a time, but a digest of each
 * block (`VIEW_PIVOT_BLOCK`). A block's digest begins with the key before
 * it, so it says where the block stands as well as what it holds.
 */
export interface PivotKeys {
  /** A digest of the pivot but for its order of rows (`pivotShape`). */
  shape: string;
  /** How many keys were given out. */
  count: number;
  /** The digests of the blocks that are whole; and of the last, once the list is. */
  blocks: string[];
  /** The digest of the block the next key goes to, and the text it holds; null once the list is whole. */
  open: { digest: string; text: number } | null;
  /** A digest of the place the list goes on from; null once it is whole. */
  next: string | null;
  /** Whether the answer holds keys past the list. */
  more: boolean;
}

/** What a window run reads, beside what the run reads. */
export interface WindowRun {
  view: TableView;
  window: ViewWindow;
  /**
   * The token of the reading the window belongs to, as the client sent it;
   * null for a reading's first window. The run opens it once authorized.
   */
  token: string | null;
  /**
   * For a question written in SQL: its columns as the run that answered
   * the page read them, sealed (`sealColumns`), as the client sent them;
   * null when not sent.
   */
  columns: string | null;
  /** What the reading is bound to: its token is sealed for it. */
  binding: ReadingBinding;
}

/**
 * A download in the order of the table on screen (`RunSpec.order`): the
 * sort a person gave the table, and for a question written in SQL its
 * columns sealed (`sealColumns`) as the client sent them, null when not
 * sent. The person's reader opens them (`readerOf`).
 */
export interface DownloadOrder {
  sort: readonly ViewSort[];
  columns: string | null;
  reader: string;
}

/**
 * What a reading is for: the person (`reader`) and what is read (`target`,
 * made by `readingTarget`). A token opens only for the same.
 */
export interface ReadingBinding {
  reader: string;
  target: string;
}

const READING_VERSION = 1;
/**
 * Bytes a place's values may take as JSON. Sealed, a place stays within
 * the 4,096 characters the contract allows it.
 */
const PLACE_BYTES = 2_900;

/** JSON with every object's keys in order, so the same value is the same text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, each]) => each !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonical(each)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** A digest of values, the same for the same values whatever the order of their keys. */
export function digestOf(...values: unknown[]): string {
  return createHash("sha256").update(canonical(values)).digest("hex");
}

/** What a reading of a saved question, a card, or a composed query is bound to. */
export function readingTarget(
  target:
    | { type: "question"; questionId: string; revision: number; values: unknown }
    | {
        type: "card";
        dashboardId: string;
        cardId: string;
        revision: number;
        questionRevision: number;
        values: unknown;
      }
    | { type: "query"; query: unknown; values: unknown },
): string {
  switch (target.type) {
    case "question":
      return `question:${target.questionId}:${target.revision}:${digestOf(target.values)}`;
    case "card":
      return `card:${target.dashboardId}:${target.cardId}:${target.revision}:${target.questionRevision}:${digestOf(target.values)}`;
    case "query":
      return `query:${digestOf(target.query, target.values)}`;
  }
}

const readingSeal = (binding: ReadingBinding) => ({
  entity: "table-reading",
  id: binding.reader,
  field: binding.target,
});

/** The refusal of a window of a reading that no longer stands: the table reads again. */
export function expired(): NoviError {
  return new NoviError(
    "conflict",
    "The data this table reads changed since it was read. Refresh the table to read it again.",
    { details: { reading: "expired" } },
  );
}

/**
 * The refusal of a window of a question or dashboard saved again since
 * the page read it: as an expired reading's, out of date, so Refresh
 * reads it as it is now. `what` names it ("This question").
 */
export function changedSince(what: string): NoviError {
  return new NoviError(
    "conflict",
    `${what} changed since you opened it. Refresh the table to read it as it is now.`,
    { details: { reading: "expired" } },
  );
}

/** Who reads a table, as a reading and its columns are bound to them. */
export const readerOf = (userId: string): string => `user:${userId}`;

/**
 * What a statement written in SQL is, as its columns are bound to it: its
 * data source, its text, and the values its tags were given. A window of
 * the same reads it again.
 */
export const writtenStatement = (
  datasourceId: string,
  query: Query,
  tagValues: Record<string, unknown>,
): string => digestOf(datasourceId, query, tagValues);

const columnsSeal = (reader: string, statement: string) => ({
  entity: "table-columns",
  id: reader,
  field: statement,
});

const sealedColumnsSchema = z.array(queryColumnSchema).min(1).max(1000);

/**
 * The columns a run of SQL read, sealed for the person and the statement
 * (`writtenStatement`): what its table's windows read them as. Null where
 * they are too many or too long to send.
 */
export function sealColumns(
  secrets: Pick<SecretBox, "seal">,
  reader: string,
  statement: string,
  columns: readonly QueryColumn[],
): string | null {
  if (!sealedColumnsSchema.safeParse(columns).success) return null;
  const sealed = secrets.seal(JSON.stringify(columns), columnsSeal(reader, statement));
  return sealed.length > SEALED_COLUMNS_LENGTH ? null : sealed;
}

/** The columns sealed for this person and statement; null where they were sealed for others. */
export function openColumns(
  secrets: Pick<SecretBox, "open">,
  reader: string,
  statement: string,
  sealed: string,
): QueryColumn[] | null {
  try {
    const held = sealedColumnsSchema.safeParse(
      JSON.parse(secrets.open(sealed, columnsSeal(reader, statement))),
    );
    return held.success ? held.data : null;
  } catch {
    return null;
  }
}

/** A reading as its token, for the person and target it is bound to. */
export function sealReading(
  secrets: Pick<SecretBox, "seal">,
  binding: ReadingBinding,
  reading: Reading,
): string {
  return secrets.seal(JSON.stringify({ v: READING_VERSION, ...reading }), readingSeal(binding));
}

/**
 * The reading a token holds. A token that does not open for this person
 * and target, or that holds what this release does not read, is refused as
 * expired: the table reads again, and nothing says why it did not open.
 */
export function openReading(
  secrets: Pick<SecretBox, "open">,
  binding: ReadingBinding,
  token: string,
): Reading {
  let held: unknown;
  try {
    held = JSON.parse(secrets.open(token, readingSeal(binding)));
  } catch {
    throw expired();
  }
  if (typeof held !== "object" || held === null) throw expired();
  const record = held as Record<string, unknown>;
  const whole = (key: string) => {
    const value = record[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value)) throw expired();
    return value;
  };
  const maybe = (key: string): number | null => (record[key] === null ? null : whole(key));
  if (record.v !== READING_VERSION || typeof record.id !== "string") throw expired();
  const { columns, basis, policies } = record;
  if (columns !== null && typeof columns !== "string") throw expired();
  if (typeof basis !== "string" || typeof policies !== "string") throw expired();
  return {
    id: record.id,
    startedAt: whole("startedAt"),
    now: whole("now"),
    settingsVersion: whole("settingsVersion"),
    metadataGeneration: whole("metadataGeneration"),
    asOf: maybe("asOf"),
    estimate: maybe("estimate"),
    columns,
    basis,
    policies,
    ...(record.pivot === undefined ? {} : { pivot: pivotKeysOf(record.pivot) }),
  };
}

const pivotKeysSchema: z.ZodType<PivotKeys> = z.strictObject({
  shape: z.string(),
  count: z.number().int().min(0),
  blocks: z.array(z.string()),
  open: z.strictObject({ digest: z.string(), text: z.number() }).nullable(),
  next: z.string().nullable(),
  more: z.boolean(),
});

/** What a token says of a pivot's keys; one that says it otherwise is of another release. */
function pivotKeysOf(held: unknown): PivotKeys {
  const keys = pivotKeysSchema.safeParse(held);
  if (!keys.success) throw expired();
  return keys.data;
}

/**
 * The longest a reading stands, in milliseconds, whatever its source
 * keeps: a day. A reading holds the instant its relative periods are
 * computed from ("the last 30 days" as of its first window), which a page
 * left open must not hold in the past for good.
 */
export const READING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * How far ahead of `now` a reading may have begun and stand: servers'
 * clocks differ a little, so one begun a moment "after" `now` on another
 * server stands. Past it, the clock was moved back, and the reading's age
 * would hold it for good.
 */
export const READING_CLOCK_SKEW_MS = 60 * 1000;

/**
 * Whether a reading no longer stands for its source as it is: its
 * settings or metadata changed, its cache lifetime (seconds; null or 0
 * when the source keeps nothing) has passed since the reading began, it
 * is older than `READING_MAX_AGE_MS`, or it began further ahead of `now`
 * than `READING_CLOCK_SKEW_MS`.
 */
export function readingExpired(
  reading: Reading,
  source: { settingsVersion: number; metadataGeneration: number; cacheTtlSeconds: number | null },
  now: number,
): boolean {
  if (reading.settingsVersion !== source.settingsVersion) return true;
  if (reading.metadataGeneration !== source.metadataGeneration) return true;
  const age = now - reading.startedAt;
  if (age > READING_MAX_AGE_MS || age < -READING_CLOCK_SKEW_MS) return true;
  const ttl = source.cacheTtlSeconds ?? 0;
  return ttl > 0 && age > ttl * 1000;
}

/** A reading as an answer carries it, with the most rows a window may skip (`maxSkipRows`). */
export function readingOf(token: string, reading: Reading, maxSkipRows: number): ViewReading {
  return {
    token,
    startedAt: new Date(reading.startedAt).toISOString(),
    ...(reading.asOf === null ? {} : { asOf: new Date(reading.asOf).toISOString() }),
    estimate: reading.estimate,
    maxSkip: maxSkipRows,
  };
}

/**
 * The list a window is part of, as its places are bound to it: the part,
 * the open group and the groupings its path is of, and everything its
 * order depends on (the reading's keys for rows; the view's groups for
 * groups). A path is values only: the same values under other groupings
 * are another group.
 */
export function listOf(view: TableView, window: ViewWindow, order: ReadingOrder): string {
  if (window.part === "totals") return "totals";
  if (ofPivot(window)) return `${window.part}:${digestOf(view.pivot)}`;
  if (window.part === "groups") return `groups:${digestOf(window.parent, view.groups ?? null)}`;
  const groupings = (view.groups?.by ?? []).slice(0, window.parent.length);
  return `rows:${digestOf(window.parent, order.keys, groupings)}`;
}

const placeSeal = (readingId: string, list: string) => ({
  entity: "table-place",
  id: readingId,
  field: list,
});

/** A place as the client is given it; null where its values are too long to hold. */
export function sealPlace(
  secrets: Pick<SecretBox, "seal">,
  readingId: string,
  list: string,
  place: Place,
): string | null {
  const text = JSON.stringify(place);
  if (Buffer.byteLength(text, "utf8") > PLACE_BYTES) return null;
  return secrets.seal(text, placeSeal(readingId, list));
}

const KNOWN_TYPES: ReadonlySet<string> = new Set(BASE_TYPES);

/** The place a window starts after; refused where it is not one this reading gave for this list. */
export function openPlace(
  secrets: Pick<SecretBox, "open">,
  readingId: string,
  list: string,
  sealed: string,
): Place {
  const refused = () =>
    new NoviError(
      "invalid-request",
      "This table cannot go on from there: its sort, groups, or reading changed. Refresh the table.",
    );
  let held: unknown;
  try {
    held = JSON.parse(secrets.open(sealed, placeSeal(readingId, list)));
  } catch {
    throw refused();
  }
  if (typeof held !== "object" || held === null) throw refused();
  const { values, types, equal, exact } = held as Record<string, unknown>;
  if (!Array.isArray(values) || !Array.isArray(types) || values.length !== types.length)
    throw refused();
  if (typeof equal !== "number" || !Number.isSafeInteger(equal) || equal < 0) throw refused();
  if (exact !== undefined && exact !== true) throw refused();
  const known = (type: unknown): type is BaseType =>
    typeof type === "string" && KNOWN_TYPES.has(type);
  const value = (each: unknown): each is string | number | boolean | null =>
    each === null || ["string", "number", "boolean"].includes(typeof each);
  if (!types.every(known) || !values.every(value)) throw refused();
  return { values, types, equal, ...(exact === true ? { exact } : {}) };
}

/** The refusal of a window that would skip more rows than the server's setting allows. */
export function tooFar(maxSkipRows: number): NoviError {
  return new NoviError(
    "invalid-request",
    `These rows are more than ${maxSkipRows.toLocaleString("en-US")} rows past the last ones read. Scroll to them from the rows above, sort the other way, or filter the table.`,
    { details: { reading: "too-far" } },
  );
}

/**
 * The refusal of a window the data source could not reach within what it
 * gives one statement (`isExhausted`): skipping to it needed more memory or
 * disk than the engine has. Said as a jump past the server's bound is, since
 * the way on is the same, and in the reading's words alone: the engine's
 * are left out, whoever asks.
 */
export function outOfReach(): NoviError {
  return new NoviError(
    "invalid-request",
    "The data source cannot reach these rows from the last ones read. Scroll to them from the rows above, sort the other way, or filter the table.",
    { details: { reading: "too-far" } },
  );
}

/**
 * Why a list stops where the rows after it are alike in everything it is
 * sorted by, past the server's bound: nothing tells them apart, so reading
 * on through them costs their depth.
 */
export const INDISTINCT =
  "This table cannot read on past these rows: the rows after them are alike in everything it is sorted by, so nothing tells them apart. Add a column that tells them apart, or summarize the table.";

/**
 * Why a list stops where a window ends at the place it was read from
 * (`placeStands`): the database finds rows alike that Novi does not, so
 * reading on would read the same rows again.
 */
export const UNTOLD =
  "This table cannot read on past these rows: the database finds some of them alike, so they cannot be told apart. Filter the table, or download it.";

/**
 * The order a window's list is read in, or why a table cannot read on: of
 * `part` of `view`. A download in the order on screen is a list of rows.
 * A window of groups or totals needs no order of rows: only a question
 * whose rows a limit of its own picks in no particular order refuses those.
 */
export function windowOrder(
  view: TableView,
  part: ViewWindow["part"],
  subject: {
    resolved: ResolvedQuery | null;
    columns: readonly QueryColumn[];
    unconditioned: boolean;
  },
  engine: ViewEngine,
): ReadingOrder {
  const order = readingOrder(subject, view, engine);
  if (!isViewRefusal(order)) return order;
  if (part !== "rows" && order.code !== "limited") return { keys: [], unique: true };
  throw new NoviError("unsupported", order.message, { details: { reading: order.code } });
}

/**
 * Whether the table of a run's answer reads on past the rows it holds, in
 * the order they came in (`ResultSet.readsOn`): the reading order of the
 * question with no view of its own, or why there is none. `resolved` is
 * null for a question written by hand, `language` its language's id.
 */
export function readsOnOf(
  subject: {
    resolved: ResolvedQuery | null;
    columns: readonly QueryColumn[];
    unconditioned: boolean;
  },
  engine: ViewEngine,
  language: string | null,
): NonNullable<ResultSet["readsOn"]> {
  if (subject.resolved === null && language !== SQL_LANGUAGE) {
    return { code: "language", message: NOT_SQL };
  }
  const order = readingOrder(subject, { version: TABLE_VIEW_VERSION, sort: [] }, engine);
  return isViewRefusal(order) ? { code: order.code, message: order.message } : true;
}

/**
 * Why the table of a question over several data sources does not read on:
 * its answer is combined in the server's memory under a cap, and each
 * window would read every input again.
 */
export const SEVERAL_SOURCES =
  "This question combines several data sources, so its table shows its first rows and does not read on past them.";

/** Whether a table of a question over several data sources reads on: it does not (`SEVERAL_SOURCES`). */
export const SEVERAL_SOURCES_READS_ON = { code: "several-sources", message: SEVERAL_SOURCES };

/** The refusal of a window of a question over several data sources, in the words its result gives. */
export function severalSources(): NoviError {
  return new NoviError("unsupported", SEVERAL_SOURCES, {
    details: { reading: SEVERAL_SOURCES_READS_ON.code },
  });
}

/** Why a question written in another language than SQL does not read on. */
export const NOT_SQL =
  "Only a table of a question written in SQL reads on in the database; this one shows its first rows.";

/**
 * The engine's estimate of how many rows an answer has, where it may be
 * told: the answer is one table whole (`wholeTable`: no filter of the
 * question's, a dashboard's, or a drill's, no join, summary, limit, or later
 * step), and the person sees every row of that table (`seesAllRows`, which
 * decides it for metadata too). Null otherwise: an estimate tells a table's
 * size. `accessOf` gives the person's access to a table of the run's source.
 */
export function wholeTableEstimate(
  resolved: ResolvedQuery,
  accessOf: (table: TableSource) => TableAccess | undefined,
): number | null {
  const whole = wholeTable(resolved);
  if (whole === undefined) return null;
  const access = accessOf(whole.table);
  if (access === undefined || !seesAllRows(access)) return null;
  return whole.relation.rowEstimate ?? null;
}

/** A block of keys across begun after `past`, as `withKey` goes on with it. */
const blockAfter = (past?: ViewGroupValue): string =>
  past === undefined ? digestOf("block") : digestOf("block", past);

const withKey = (block: string, key: ViewGroupValue): string => digestOf(block, key);

/**
 * Whether a window is of the pivot its reading is of, and names keys across
 * the reading gave out. The page sends the block's keys: they are bound to
 * the statement, so they are checked against the digest the token holds of
 * the block, in order and after the key before it. Keys nobody was given
 * are refused alike, whether the source holds them, a policy hides them, or
 * they are nowhere, before anything is asked of it. The list of keys goes
 * on only from the place its last window gave.
 */
export function checkPivotReading(reading: Reading, run: WindowRun): void {
  const {
    view: { pivot },
    window,
  } = run;
  const held = reading.pivot;
  if (!pivot && !ofPivot(window) && held === undefined) return;
  if (!pivot || "parent" in window) throw anotherPivot();
  if (window.part === "across") {
    if (window.skip !== 0 || window.limit !== pivot.maxKeys - (held?.count ?? 0))
      throw anotherPivot();
    if (run.token === null && window.after === null) return;
  }
  if (run.token === null || held === undefined || held.shape !== digestOf(pivotShape(pivot)))
    throw anotherPivot();
  if (window.part === "across") {
    if (held.next === null || held.next !== digestOf(window.after)) throw anotherPivot();
    return;
  }
  if (held.next !== null) throw anotherPivot();
  if (window.part === "totals") return;
  const at = held.blocks.indexOf(window.keys.reduce(withKey, blockAfter(window.past)));
  if (at < 0 || (window.last === true) !== (at === held.blocks.length - 1 && !held.more))
    throw anotherPivot();
}

const anotherPivot = () =>
  new NoviError("invalid-request", "This window does not belong to this pivot. Refresh the table.");

/**
 * Bind what follows to the keys across a window gave out and, until the
 * list is whole, to its place. A block too long to travel with each window
 * of it is refused here, before the pivot is drawn: its reader draws the
 * rows it has, and says why.
 */
export function keepPivotKeys(
  reading: Reading,
  run: WindowRun,
  result: HeldResultSet,
  end: Omit<ViewWindowEnd, "reading">,
): void {
  const {
    view: { pivot },
    window,
  } = run;
  if (!pivot || window.part !== "across") return;
  const at = result.columns.findIndex(({ name }) => name === pivotColumns.key);
  const keys = columnValues(result, at);
  const held = reading.pivot;
  const blocks = [...(held?.blocks ?? [])];
  let digest = held?.open?.digest ?? blockAfter();
  let text = held?.open?.text ?? 0;
  let count = held?.count ?? 0;
  for (const key of keys) {
    digest = withKey(digest, key);
    text += typeof key === "string" ? key.length : 0;
    if (text > VIEW_PIVOT_KEY_TEXT)
      throw new NoviError("invalid-query", PIVOT_KEYS_TOO_LONG, {
        details: { reading: "too-large" },
      });
    count++;
    if (count % VIEW_PIVOT_BLOCK > 0) continue;
    blocks.push(digest);
    digest = blockAfter(key);
    text = 0;
  }
  const goesOn = end.more && count < pivot.maxKeys && end.next !== null;
  if (!goesOn && (count % VIEW_PIVOT_BLOCK > 0 || count === 0)) blocks.push(digest);
  reading.pivot = {
    shape: digestOf(pivotShape(pivot)),
    count,
    blocks,
    open: goesOn ? { digest, text } : null,
    next: goesOn ? digestOf(end.next) : null,
    more: end.more,
  };
}

/** What `windowAnswer` needs of a window's run. */
export interface WindowAnswerInput {
  run: WindowRun;
  built: WindowQuery;
  /** The columns of the question the view is of. */
  columns: readonly QueryColumn[];
  list: string;
  readingId: string;
  place: Place | null;
  secrets: Pick<SecretBox, "seal">;
  /** The most rows a window may skip (`PipelineLimits.maxSkipRows`): a place counts no more. */
  maxSkipRows: number;
}

/** The values of the column at `at`, read from however it is held: for as long as they are worked with. */
function columnValues(result: HeldResultSet, at: number): ReturnType<typeof valueAt>[] {
  const data = plainData(result.data[at] ?? []);
  return Array.from({ length: result.rowCount }, (_, row) => valueAt(data, row));
}

/** A result without the columns a window's place alone reads (`WindowQuery.hidden`). */
function withoutHidden(result: HeldResultSet, hidden: readonly string[]): HeldResultSet {
  if (hidden.length === 0) return result;
  const kept = result.columns.flatMap((column, at) =>
    hidden.includes(column.name) ? [] : [{ column, data: result.data[at] ?? [] }],
  );
  return {
    ...result,
    columns: kept.map(({ column }) => column),
    data: kept.map(({ data }) => data),
  };
}

/**
 * A window's result as its answer carries it, and where it leaves its
 * list: whether more follow, the place after it (sealed), and for a window
 * of groups, each group's counts, taken out of the result. The columns its
 * place alone reads are taken out too. A place that would count more rows
 * alike in every key than a window may skip ends the list in words of its
 * own (`INDISTINCT`), as does a window that ends where it was read from
 * (`UNTOLD`): a list always moves on, or says why it cannot. The columns
 * it carries are the run's own, as they are held: runs sharing a result
 * share them, so it is in memory once however many read it.
 */
export function windowAnswer(
  input: WindowAnswerInput,
  read: HeldResultSet,
): { result: HeldResultSet; end: Omit<ViewWindowEnd, "reading"> } {
  const { run, built } = input;
  const window = run.window;
  // Decimal projections are text only on the wire. Places need the
  // original column name and type so the next comparison is numeric.
  const names = built.decimals;
  if (names?.size) {
    read = {
      ...read,
      columns: read.columns.map((column) => {
        const name = names.get(column.name);
        return name === undefined ? column : { ...column, name, baseType: "decimal" as const };
      }),
    };
  }
  // Neither has a place. Cells the run's limits cut are asked for again by the rows not there.
  if (window.part === "totals" || window.part === "cells")
    return { result: read, end: { more: read.truncated, next: null } };
  const more = read.truncated;
  let next: string | null = null;
  let stop: string | undefined;
  // The last visible heading has no continuation, even with omitted keys.
  const headingsFull = window.part === "across" && read.rowCount === window.limit;
  if (more && read.rowCount > 0 && !headingsFull) {
    const indexOf = (name: string) => read.columns.findIndex((column) => column.name === name);
    const keyAt = built.keys.map((key) => indexOf(key.column));
    const at = built.placeColumns.map((name) => indexOf(names?.get(name) ?? name));
    const lossy = keyAt.some((index) => read.columns[index]?.lossy === true);
    if (lossy || keyAt.some((index) => index < 0) || at.some((index) => index < 0)) {
      stop =
        "This table cannot read on past these rows: a number it is sorted by has more digits than Novi can compare exactly. Sort by another column, or filter the table.";
    } else {
      const types = keyAt.map((index) => read.columns[index]?.baseType ?? "unknown");
      const placed = at.map((index) => columnValues(read, index));
      const rows = Array.from({ length: read.rowCount }, (_, row) =>
        placed.map((values) => values[row] ?? null),
      );
      const place = placeAfter(rows, types, input.place, window.skip, built.exact);
      // Each pivot key is unique. A jump ending in a single row has
      // passed exactly one equal row, even if the run kept only one.
      const unique = run.view.pivot !== undefined && rows.length > 0;
      const nextPlace = place ?? (unique ? placeAfter(rows, types, null, 0, built.exact) : null);
      if (placeStands(rows, types, input.place, built.exact)) stop = UNTOLD;
      else if (nextPlace !== null && nextPlace.equal > input.maxSkipRows) stop = INDISTINCT;
      else if (nextPlace !== null) {
        next = sealPlace(input.secrets, input.readingId, input.list, nextPlace);
        if (next === null)
          stop =
            "This table cannot read on past these rows: the values it is sorted by are too long to mark where it stopped. Sort by another column, or filter the table.";
      }
    }
  }
  const end = { more, next, ...(stop === undefined ? {} : { stop }) };
  const result = withoutHidden(read, built.hidden);
  if (window.part !== "groups") return { result, end };

  // A level of groups: its counts go to the answer, and its value under the grouping's name.
  const index = (name: string) => result.columns.findIndex((column) => column.name === name);
  const rowsAt = index(GROUP_ROWS);
  const childrenAt = index(GROUP_CHILDREN);
  const counts = (at: number) => columnValues(result, at).map((value) => Number(value ?? 0));
  const rows = rowsAt < 0 ? [] : counts(rowsAt);
  const children = childrenAt < 0 ? rows : counts(childrenAt);
  const grouping = run.view.groups?.by[window.parent.length]?.column;
  const described = input.columns.find((column) => column.name === grouping);
  const kept = result.columns.flatMap((column, at) =>
    at === rowsAt || at === childrenAt ? [] : [{ column, data: result.data[at] ?? [] }],
  );
  return {
    result: {
      ...result,
      columns: kept.map(({ column }) =>
        column.name === GROUP_VALUE && described !== undefined
          ? {
              ...described,
              encoding: column.encoding,
              ...(column.lossy ? { lossy: true } : {}),
              ...(column.unread ? { unread: true } : {}),
              ...(column.nonFinite ? { nonFinite: true } : {}),
            }
          : column,
      ),
      data: kept.map(({ data }) => data),
    },
    end: { ...end, groups: { rows, children } },
  };
}
