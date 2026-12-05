import { NoviError } from "@novi/core";
import { likePattern } from "../compile/functions.ts";
import type { Compiled, Dialect, TextMatch } from "../dialect.ts";
import { raw, type Sql, sql } from "../sql.ts";

/** Pieces several dialects share. */

/**
 * An identifier quoted with `quote`, doubling it inside. Names are written
 * exactly as the database reports them; a NUL character cannot be written
 * safely in any engine and is refused.
 */
export function quoteWith(quote: string): (name: string) => string {
  return (name) => {
    if (name.includes("\u0000")) {
      throw new NoviError(
        "invalid-query",
        "A table or column name contains a character that cannot be written.",
      );
    }
    return `${quote}${name.replaceAll(quote, quote + quote)}${quote}`;
  };
}

/** `LIKE` with `!` as the escape character, through `ILIKE` where the engine has it. */
export function likeMatch(
  dialect: Dialect,
  ilike: boolean,
  text: Sql,
  needle: Compiled,
  where: TextMatch,
  caseSensitive: boolean,
): Sql {
  const pattern = likePattern(needle, where, dialect);
  if (caseSensitive) return sql`(${text} LIKE ${pattern} ESCAPE '!')`;
  return ilike
    ? sql`(${text} ILIKE ${pattern} ESCAPE '!')`
    : sql`(LOWER(${text}) LIKE LOWER(${pattern}) ESCAPE '!')`;
}

/** A sort key with `NULLS LAST`, for engines that have it. */
export const nullsLast = (value: Sql, direction: "asc" | "desc"): Sql =>
  sql`${value} ${raw(direction === "asc" ? "ASC" : "DESC")} NULLS LAST`;

/** A checked `LIMIT`. */
export function limitClause(rows: number): Sql {
  if (!Number.isSafeInteger(rows) || rows < 0)
    throw new Error(`A row limit must be a whole number, not ${rows}.`);
  return raw(`LIMIT ${rows}`);
}

/** Wall-clock text as `YYYY-MM-DD HH:MM:SS.sss`, from the `YYYY-MM-DDTHH:MM:SS.sss` the compiler binds. */
export const spaced = (local: string): string => local.replace("T", " ");

/** A message for an engine error a person can act on, keeping the engine's error as the cause. */
export function engineError(
  code: "query-failed" | "query-timeout" | "query-cancelled" | "datasource-unavailable",
  error: unknown,
  details?: Record<string, string>,
): NoviError {
  const messages = {
    "query-failed": "The database could not run this query.",
    "query-timeout": "The query took too long and was stopped.",
    "query-cancelled": "The query was cancelled.",
    "datasource-unavailable":
      "The database could not be reached. Check the data source's connection.",
  } as const;
  return new NoviError(
    code,
    messages[code],
    details === undefined ? { cause: error } : { cause: error, details },
  );
}

/** A text property of an unknown error, if it has one. */
export function errorField(error: unknown, key: string): string | number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

/** A value in the final select list, for engines whose drivers read every type as it is. */
export const plainOutput = (dialect: Dialect, value: Compiled): Sql =>
  value.time === undefined ? value.sql : dialect.time.output(value.sql, value.time);
