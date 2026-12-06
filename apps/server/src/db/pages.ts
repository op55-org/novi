import { NoviError } from "@novi/core";
import { and, or, type SQL, sql } from "drizzle-orm";
import type { PgTable, SelectedFields } from "drizzle-orm/pg-core";
import type { Executor } from "./database.ts";

/**
 * Lists read a part at a time, in a total order of a sort key, from where
 * the part before ended (keyset paging): a cursor is the key of the last
 * thing given, so things made or removed meanwhile never shift a list or
 * repeat what was given. Every cursor value is a bound parameter.
 *
 * Lists of what a person may see judge access after reading: candidates
 * are read in batches in the key's order, judged, and the part ends when
 * it holds `limit` things, when candidates run out, or after a bounded
 * number of batches, so one request costs the same whatever the size of
 * the installation. A part may then hold fewer things than asked, none
 * even, with a `nextCursor`: the list ends only when that is null.
 */

/** One value of a sort key: text (in byte order, as `COLLATE "C"` sorts) or a number. */
export type KeyValue = string | number;

/** One part of a sort key: its expression, and which way it sorts. */
export interface KeyPart {
  /**
   * The expression, as SQL. Text sorts as `COLLATE "C"` does (an
   * expression on text says so itself); a uuid sorts as its text does.
   */
  expr: SQL;
  kind: "text" | "number";
  direction: "asc" | "desc";
}

/** `text` as part of a LIKE pattern that matches it literally. */
export function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/** Candidates judged at a time. */
const BATCH = 200;
/** Batches judged for one part at most. */
const ROUNDS = 5;

/** The ORDER BY terms of a key. */
export function orderOf(parts: readonly KeyPart[]): SQL[] {
  return parts.map((part) =>
    part.direction === "asc" ? sql`${part.expr} asc` : sql`${part.expr} desc`,
  );
}

/** The condition "comes after `cursor`" in a key's order, its values bound. */
export function after(parts: readonly KeyPart[], cursor: readonly KeyValue[]): SQL {
  const terms = parts.map((part, index) => {
    const value = cursor[index];
    const beyond =
      part.direction === "asc" ? sql`${part.expr} > ${value}` : sql`${part.expr} < ${value}`;
    const equal = parts.slice(0, index).map((before, j) => sql`${before.expr} = ${cursor[j]}`);
    return and(...equal, beyond);
  });
  return or(...terms) ?? sql`false`;
}

/** Compares two keys as the database orders them. */
export function compareKeys(
  parts: readonly KeyPart[],
  a: readonly KeyValue[],
  b: readonly KeyValue[],
): number {
  for (const [index, part] of parts.entries()) {
    const x = a[index];
    const y = b[index];
    const order =
      part.kind === "number"
        ? Number(x) - Number(y)
        : Buffer.compare(Buffer.from(String(x), "utf8"), Buffer.from(String(y), "utf8"));
    if (order !== 0) return part.direction === "asc" ? Math.sign(order) : -Math.sign(order);
  }
  return 0;
}

/**
 * A key as the cursor the client sends back. A list that comes in more
 * than one order names the order it was given in (`order`), so a cursor
 * goes on only in that order.
 */
export function encodeCursor(key: readonly KeyValue[], order?: string): string {
  const named = order === undefined ? key : [order, ...key];
  return Buffer.from(JSON.stringify(named), "utf8").toString("base64url");
}

/** The key a cursor names; refused when it is not one of this list's, in `order`. */
export function decodeCursor(
  parts: readonly KeyPart[],
  cursor: string | undefined,
  order?: string,
): KeyValue[] | null {
  if (cursor === undefined) return null;
  const refused = () =>
    new NoviError("invalid-request", "This list cannot go on from there. Start it again.");
  let read: unknown;
  try {
    read = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw refused();
  }
  if (!Array.isArray(read)) throw refused();
  if (order !== undefined && read[0] !== order) throw refused();
  const key: unknown[] = order === undefined ? read : read.slice(1);
  if (key.length !== parts.length) throw refused();
  return key.map((value: unknown, index) => {
    const kind = parts[index]?.kind;
    if (kind === "number" && typeof value === "number" && Number.isFinite(value)) return value;
    if (kind === "text" && typeof value === "string" && value.length <= 1000) return value;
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
 * one order: up to `limit` things `judge` lets through, after `cursor`.
 * `judge` answers, for each row, what to show of it, or null to leave it
 * out.
 */
export async function judgedPart<R, I>(input: {
  parts: readonly KeyPart[];
  sources: readonly CandidateSource<R>[];
  cursor: string | undefined;
  limit: number;
  judge: (rows: readonly R[]) => Promise<(I | null)[]>;
  /** The order's name, for a list that comes in more than one: its cursors carry it. */
  order?: string;
}): Promise<Part<I>> {
  const { parts, sources, limit, order } = input;
  let cursor = decodeCursor(parts, input.cursor, order);
  const items: I[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const read = (await Promise.all(sources.map((source) => source(cursor, BATCH)))).flat();
    const batch = read.sort((a, b) => compareKeys(parts, a.key, b.key)).slice(0, BATCH);
    // A source that gave fewer than asked has no more; together, fewer than a batch is the end.
    const exhausted = batch.length < BATCH;
    if (batch.length === 0) return { items, nextCursor: null };
    const judged = await input.judge(batch.map((candidate) => candidate.row));
    for (const [index, candidate] of batch.entries()) {
      cursor = candidate.key;
      const item = judged[index];
      if (item === null || item === undefined) continue;
      items.push(item);
      if (items.length === limit) {
        const last = exhausted && index === batch.length - 1;
        return { items, nextCursor: last ? null : encodeCursor(candidate.key, order) };
      }
    }
    if (exhausted) return { items, nextCursor: null };
  }
  return { items, nextCursor: cursor === null ? null : encodeCursor(cursor, order) };
}

/** A key part's value as the database gives it: numbers may come as text (a bigint). */
export function keyValue(part: KeyPart, value: unknown): KeyValue {
  return part.kind === "number" ? Number(value) : String(value);
}

/**
 * Up to `limit` rows of `table` that `where` chooses, after `cursor` in the
 * key's order: the `columns` asked for, and each row's key.
 */
export async function readKeyed<R>(
  executor: Executor,
  table: PgTable,
  columns: SelectedFields,
  parts: readonly KeyPart[],
  where: SQL | undefined,
  cursor: readonly KeyValue[] | null,
  limit: number,
): Promise<{ row: R; key: KeyValue[] }[]> {
  const keyed: SelectedFields = { ...columns };
  for (const [index, part] of parts.entries()) keyed[`key${index}`] = part.expr;
  const rows = (await executor
    .select(keyed)
    .from(table)
    .where(and(where, cursor === null ? undefined : after(parts, cursor)))
    .orderBy(...orderOf(parts))
    .limit(limit)) as Record<string, unknown>[];
  return rows.map((read) => {
    const row: Record<string, unknown> = {};
    for (const name of Object.keys(columns)) row[name] = read[name];
    return { row: row as R, key: parts.map((part, index) => keyValue(part, read[`key${index}`])) };
  });
}
