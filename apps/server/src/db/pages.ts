import { NoviError } from "@novi/core";
import { and, or, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable, SelectedFields } from "drizzle-orm/pg-core";
import type { SecretBox } from "../platform/secret-box.ts";
import type { Executor } from "./database.ts";

/**
 * Lists read a part at a time, in a total order of a sort key, from where
 * the part before ended (keyset paging): a cursor is the key of the last
 * thing given, so things made or removed meanwhile never shift a list or
 * repeat what was given. Every cursor value is a bound parameter, and the
 * condition "after the cursor" is a row comparison an index on the key's
 * columns starts its scan at.
 *
 * A cursor leaves the server sealed (`CursorSeal`) and padded to one
 * length: the key it holds can be that of a thing the person may not see,
 * a list goes on only from a cursor it gave to that person, and its length
 * says nothing of the key.
 *
 * Lists of what a person may see decide access in their statements, so
 * that what the person may not see is not read (`access/statements.ts`),
 * and judge what they read again with the access module: candidates are
 * read in batches in the key's order and judged. A part ends when it holds
 * `limit` things and one more visible thing was found after them (then the
 * cursor is the last thing given), or when candidates run out (no cursor).
 * So what a part holds and where it stops depend only on what the person
 * may see: it holds the next `limit` of those, and its cursor says that
 * another follows. What a statement lets through and the judge leaves out
 * (a question reaching, through a foreign key, a table the person may not
 * see; one whose query this release cannot read) costs reading, and is
 * never a reason to stop.
 */

/** One value of a sort key: text (in byte order, as `COLLATE "C"` sorts) or a number. */
export type KeyValue = string | number;

/** One part of a sort key: its expression, and which way it sorts. */
export interface KeyPart {
  /**
   * The expression, as SQL. Text sorts as `COLLATE "C"` does (an
   * expression on text says so itself); a uuid sorts as its text does. An
   * instant is a `timestamptz` column, whose value in a cursor is its
   * microseconds since 1970.
   */
  expr: SQL;
  kind: "text" | "number" | "instant";
  direction: "asc" | "desc";
  /**
   * The value every row of this source has for this part (the rank of a
   * kind among several sources); it is compared here, not in the database.
   */
  constant?: number;
}

/** `text` as part of a LIKE pattern that matches it literally. */
export function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/** Candidates read at a time once a part's first read has not filled it. */
const BATCH = 200;

/** The ORDER BY terms of a key; constant parts order nothing within one source. */
function orderOf(parts: readonly KeyPart[]): SQL[] {
  return parts
    .filter((part) => part.constant === undefined)
    .map((part) => (part.direction === "asc" ? sql`${part.expr} asc` : sql`${part.expr} desc`));
}

/** A cursor's value as SQL, bound. */
function bound(part: KeyPart, value: KeyValue | undefined): SQL {
  if (part.kind === "instant") {
    return sql`(timestamptz 'epoch' + ${Number(value)}::bigint * interval '1 microsecond')`;
  }
  return sql`${value}`;
}

/** The value of a key part as a row gives it: an instant as microseconds since 1970. */
function selected(part: KeyPart): SQL {
  return part.kind === "instant"
    ? sql`(extract(epoch from ${part.expr}) * 1000000)::bigint`
    : part.expr;
}

/**
 * The condition "comes after `cursor`" in a key's order, its values bound;
 * null when every row comes after it, `false` when none does. Constant
 * parts are decided here: one that differs from the cursor's value says
 * where the rows equal to it in the parts before come, and what follows it
 * no longer matters. The others, when they sort one way, are one row
 * comparison, which an index on them in that order begins its scan at.
 */
export function after(parts: readonly KeyPart[], cursor: readonly KeyValue[]): SQL | null {
  const rest: { part: KeyPart; value: KeyValue | undefined }[] = [];
  // Whether a row equal to the cursor in all of `rest` comes after it.
  let withEqual = false;
  for (const [index, part] of parts.entries()) {
    const value = cursor[index];
    if (part.constant !== undefined) {
      const order = Math.sign(part.constant - Number(value));
      const beyond = part.direction === "asc" ? order : -order;
      if (beyond === 0) continue;
      // With nothing before it, rows of this source come wholly after the cursor, or before it.
      if (rest.length === 0) return beyond > 0 ? null : sql`false`;
      withEqual = beyond > 0;
      break;
    }
    rest.push({ part, value });
  }
  if (rest.length === 0) return sql`false`;
  const direction = rest[0]?.part.direction;
  if (rest.every(({ part }) => part.direction === direction)) {
    const columns = sql.join(
      rest.map(({ part }) => part.expr),
      sql`, `,
    );
    const values = sql.join(
      rest.map(({ part, value }) => bound(part, value)),
      sql`, `,
    );
    const beyond = sql.raw(`${direction === "asc" ? ">" : "<"}${withEqual ? "=" : ""}`);
    return sql`(${columns}) ${beyond} (${values})`;
  }
  const equals = rest.map(({ part, value }) => sql`${part.expr} = ${bound(part, value)}`);
  const terms = rest.map(({ part, value }, index) => {
    const beyond =
      part.direction === "asc"
        ? sql`${part.expr} > ${bound(part, value)}`
        : sql`${part.expr} < ${bound(part, value)}`;
    return and(...equals.slice(0, index), beyond);
  });
  return or(...terms, withEqual ? and(...equals) : undefined) ?? sql`false`;
}

/** Compares two keys as the database orders them. */
function compareKeys(
  parts: readonly KeyPart[],
  a: readonly KeyValue[],
  b: readonly KeyValue[],
): number {
  for (const [index, part] of parts.entries()) {
    const x = a[index];
    const y = b[index];
    const order =
      part.kind === "text"
        ? Buffer.compare(Buffer.from(String(x), "utf8"), Buffer.from(String(y), "utf8"))
        : Number(x) - Number(y);
    if (order !== 0) return part.direction === "asc" ? Math.sign(order) : -Math.sign(order);
  }
  return 0;
}

/**
 * What a list's cursors are sealed with. A cursor holds the key of the last
 * candidate read, which can be a thing the reader may not see (its name,
 * its id, when it changed), so it is encrypted with the installation's
 * key; and it is bound to the list it came from and to the reader it was
 * given to, so it goes on nowhere else and a changed one is refused.
 */
export interface CursorSeal {
  secrets: Pick<SecretBox, "seal" | "open">;
  /**
   * The list, with everything its order depends on (whose items, the sort,
   * the words a ranking reads): `items:<collection id>:name:asc`.
   */
  list: string;
  /** Who the list is read for. */
  reader: string;
}

/** The seal of the cursors of `list` as read by `reader`: a person, or the system. */
export function cursorSeal(
  secrets: CursorSeal["secrets"],
  reader: { type: "user"; userId: string } | { type: "system" },
  list: string,
): CursorSeal {
  return { secrets, list, reader: reader.type === "user" ? `user:${reader.userId}` : "system" };
}

const bindingOf = (seal: CursorSeal) => ({ entity: "cursor", id: seal.list, field: seal.reader });

/**
 * Bytes every cursor's key takes, as JSON padded with spaces, before it is
 * sealed. It holds any key a list makes (a sort key is at most
 * `MAX_SORT_KEY_BYTES`, twice that as JSON), and sealed it stays within
 * the 2,048 characters a cursor may have.
 */
const CURSOR_BYTES = 1440;

/** A key as the cursor the client sends back. */
export function encodeCursor(key: readonly KeyValue[], seal: CursorSeal): string {
  const json = JSON.stringify(key);
  const length = Buffer.byteLength(json, "utf8");
  if (length > CURSOR_BYTES) {
    throw new NoviError(
      "internal",
      "A list could not say where its next part starts: a name in it is too long.",
    );
  }
  return seal.secrets.seal(json + " ".repeat(CURSOR_BYTES - length), bindingOf(seal));
}

/** The key a cursor names; refused when it is not one this list gave this reader. */
export function decodeCursor(
  parts: readonly KeyPart[],
  cursor: string | undefined,
  seal: CursorSeal,
): KeyValue[] | null {
  if (cursor === undefined) return null;
  const refused = () =>
    new NoviError("invalid-request", "This list cannot go on from there. Start it again.");
  let key: unknown;
  try {
    key = JSON.parse(seal.secrets.open(cursor, bindingOf(seal)));
  } catch {
    throw refused();
  }
  if (!Array.isArray(key) || key.length !== parts.length) throw refused();
  return key.map((value: unknown, index) => {
    const kind = parts[index]?.kind;
    if (kind !== "text" && typeof value === "number" && Number.isSafeInteger(value)) return value;
    if (kind === "text" && typeof value === "string" && value.length <= CURSOR_BYTES) return value;
    throw refused();
  });
}

/** Where candidates come from: one table, read in the key's order after a cursor. */
export type CandidateSource<R> = (
  cursor: KeyValue[] | null,
  limit: number,
) => Promise<{ row: R; key: KeyValue[] }[]>;

/** One part of a list. */
export interface Part<I> {
  items: I[];
  /** Where the next part starts; null at the end. */
  nextCursor: string | null;
}

/**
 * One part of a list of what the person may see, from several sources in
 * one order: the next `limit` things `judge` lets through, after `cursor`.
 * `judge` answers, for each row, what to show of it, or null to leave it
 * out; each source's statement leaves out what it can decide the person
 * may not see, so that the judge reads little else. See the module
 * comment for when a part ends and what its cursor says.
 */
export async function judgedPart<R, I>(
  input: JudgedList<R, I> & { cursor: string | undefined; seal: CursorSeal },
): Promise<Part<I>> {
  const { parts, seal } = input;
  const from = decodeCursor(parts, input.cursor, seal);
  const { items, goesOn } = await readJudged(input, from, true);
  return { items, nextCursor: goesOn && encodeCursor(goesOn, seal) };
}

/**
 * The first `limit` things of a list that has no next part: reading stops
 * at the last of them, where `judgedPart` looks for one more, which can be
 * at the end of all there is.
 */
export const firstJudged = async <R, I>(input: JudgedList<R, I>): Promise<I[]> =>
  (await readJudged(input, null, false)).items;

/** Whether a list of what the person may see holds anything: read to the first thing `judge` lets through. */
export const holdsAny = async <R, I>(input: Omit<JudgedList<R, I>, "limit">): Promise<boolean> =>
  (await firstJudged({ ...input, limit: 1 })).length > 0;

/** A list of what the person may see, and how much of it to read. */
export interface JudgedList<R, I> {
  parts: readonly KeyPart[];
  sources: readonly CandidateSource<R>[];
  limit: number;
  judge: (rows: readonly R[]) => Promise<(I | null)[]>;
}

/**
 * Up to `limit` things after `from`, and, asked to look `further`, the key
 * the next part goes on from: that of the last thing given, once one more
 * is found after it.
 */
async function readJudged<R, I>(
  { parts, sources, limit, judge }: JudgedList<R, I>,
  from: KeyValue[] | null,
  further: boolean,
): Promise<{ items: I[]; goesOn: KeyValue[] | null }> {
  let cursor = from;
  const items: I[] = [];
  let lastGiven: KeyValue[] | null = null;
  // The first read is what is needed if everything is visible.
  let size = further ? limit + 1 : limit;
  for (;;) {
    const read = (await Promise.all(sources.map((source) => source(cursor, size)))).flat();
    const batch = read.sort((a, b) => compareKeys(parts, a.key, b.key)).slice(0, size);
    if (batch.length === 0) return { items, goesOn: null };
    // A source that gave fewer than asked has no more; together, fewer than asked is the end.
    const exhausted = batch.length < size;
    const shown = await judge(batch.map((candidate) => candidate.row));
    for (const [index, candidate] of batch.entries()) {
      const item = shown[index];
      if (item !== null && item !== undefined) {
        // One more visible thing follows the part: it goes on from the last thing given.
        if (items.length === limit) return { items, goesOn: lastGiven ?? candidate.key };
        items.push(item);
        lastGiven = candidate.key;
        if (!further && items.length === limit) return { items, goesOn: null };
      }
      cursor = candidate.key;
    }
    if (exhausted) return { items, goesOn: null };
    size = BATCH;
  }
}

/**
 * The ids of the first `limit` rows of `table` that `where` chooses, after
 * `cursor` in the key's order, as a statement. A list of rows that any of
 * several conditions chooses reads `id in` the union of theirs: each finds
 * its rows through its own index, where the conditions joined by "or"
 * would read the whole table.
 */
export function firstIds(
  table: PgTable,
  id: PgColumn,
  parts: readonly KeyPart[],
  where: SQL | undefined,
  cursor: readonly KeyValue[] | null,
  limit: number,
): SQL {
  const beyond = cursor === null ? undefined : (after(parts, cursor) ?? undefined);
  return sql`(select ${id} from ${table} where ${and(where, beyond) ?? sql`true`}
    order by ${sql.join(orderOf(parts), sql`, `)} limit ${limit})`;
}

/** A key part's value as the database gives it: numbers may come as text (a bigint). */
function keyValue(part: KeyPart, value: unknown): KeyValue {
  if (part.constant !== undefined) return part.constant;
  return part.kind === "text" ? String(value) : Number(value);
}

/** A table read beside a list's own, one row of it at most for each of the list's. */
export interface Beside {
  table: PgTable;
  on: SQL;
}

/**
 * Up to `limit` rows of `table` that `where` chooses, after `cursor` in the
 * key's order: the `columns` asked for, and each row's key. With `beside`,
 * only rows that have one there, whose columns the key may name.
 */
export async function readKeyed<R>(
  executor: Executor,
  table: PgTable,
  columns: SelectedFields,
  parts: readonly KeyPart[],
  where: SQL | undefined,
  cursor: readonly KeyValue[] | null,
  limit: number,
  beside?: Beside,
): Promise<{ row: R; key: KeyValue[] }[]> {
  const beyond = cursor === null ? null : after(parts, cursor);
  const keyed: SelectedFields = { ...columns };
  for (const [index, part] of parts.entries()) {
    if (part.constant === undefined) keyed[`key${index}`] = selected(part);
  }
  const from = executor.select(keyed).from(table).$dynamic();
  const rows = (await (beside ? from.innerJoin(beside.table, beside.on) : from)
    .where(and(where, beyond ?? undefined))
    .orderBy(...orderOf(parts))
    .limit(limit)) as Record<string, unknown>[];
  return rows.map((read) => {
    const row: Record<string, unknown> = {};
    for (const name of Object.keys(columns)) row[name] = read[name];
    return { row: row as R, key: parts.map((part, index) => keyValue(part, read[`key${index}`])) };
  });
}
