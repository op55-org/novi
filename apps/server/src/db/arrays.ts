import { type AnyColumn, type SQL, sql } from "drizzle-orm";

/**
 * Lists of ids in statements, as one bound array whatever their length:
 * a statement takes at most 65,535 parameters, and a list a person or the
 * size of the installation decides must never reach that. Use these
 * instead of `inArray` and `notInArray` for ids.
 */

/** `column` is one of `ids` (uuids). */
export function inIds(column: AnyColumn | SQL, ids: readonly string[]): SQL {
  return sql`${column} = any(${sql.param([...ids])}::uuid[])`;
}

/** `column` is none of `ids` (uuids). */
export function notInIds(column: AnyColumn | SQL, ids: readonly string[]): SQL {
  return sql`not (${column} = any(${sql.param([...ids])}::uuid[]))`;
}

/**
 * `written` is one of `ids`: the text of an id in a document or a column of
 * texts, which may be spelled as whoever saved it did. `ids` are spelled as
 * the database writes them.
 */
export function inWrittenIds(written: AnyColumn | SQL, ids: readonly string[]): SQL {
  return sql`lower(${written}) = any(${sql.param([...ids])}::text[])`;
}

/** `column` is one of `values` (text). */
export function inTexts(column: AnyColumn | SQL, values: readonly string[]): SQL {
  return sql`${column} = any(${sql.param([...values])}::text[])`;
}
