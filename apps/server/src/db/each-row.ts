import type { NoviError } from "@novi/core";
import { type Column, getTableColumns, type InferSelectModel, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Executor } from "./database.ts";
import { isUnreadableDocument } from "./documents.ts";

/**
 * Rows read together and checked apart. A statement that reads many rows
 * checks each one's documents as it gives them, so one that this version
 * cannot read (`documents.ts`) would refuse all of them. Here it refuses
 * that row alone, whose other columns still say what it is and where; the
 * rest cost nothing more for it.
 */
export type ReadRow<T extends PgTable> =
  | { row: InferSelectModel<T>; known: InferSelectModel<T>; error: null }
  /** `known` is what of the row could be read. */
  | { row: null; known: Partial<InferSelectModel<T>>; error: NoviError };

/** A column's value, or the refusal of its document. */
type Value = { value: unknown } | { error: NoviError };

const apart = (column: Column) =>
  sql`${column}`.mapWith((raw: unknown): Value => {
    try {
      return { value: column.mapFromDriverValue(raw) };
    } catch (error) {
      if (isUnreadableDocument(error)) return { error: error as NoviError };
      throw error;
    }
  });

/** The rows of `table` that `where` chooses, in `orderBy`'s order, each checked alone. */
export async function readEachRow<T extends PgTable>(
  executor: Executor,
  table: T,
  where: SQL | undefined,
  orderBy: readonly (PgColumn | SQL)[] = [],
): Promise<ReadRow<T>[]> {
  const columns = Object.entries(getTableColumns(table));
  const fields = Object.fromEntries(columns.map(([name, column]) => [name, apart(column)]));
  const rows = (await executor
    .select(fields)
    .from(table as PgTable)
    .where(where)
    .orderBy(...orderBy)) as Record<string, Value | null>[];
  return rows.map((read) => {
    const known: Record<string, unknown> = {};
    let error: NoviError | null = null;
    for (const [name] of columns) {
      const each = read[name] ?? null;
      if (each === null) known[name] = null;
      else if ("value" in each) known[name] = each.value;
      else error ??= each.error;
    }
    const found = error ? { row: null, known, error } : { row: known, known, error };
    return found as unknown as ReadRow<T>;
  });
}
