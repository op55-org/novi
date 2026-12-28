import { getTableColumns, getTableName, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Executor } from "./database.ts";

/**
 * Inserts many whole rows as one array for each column. A statement that
 * binds each value by itself has as many parameters as there are values,
 * and most of a large insert's time is spent writing, sending, and reading
 * them. Every value is checked and written as its column does for an
 * ordinary insert, and sent as text, which the database reads as the
 * column's type; for tables no column of which is itself an array. A row
 * gives every column: none is left to its default.
 */
export async function insertRows<T extends PgTable>(
  executor: Executor,
  table: T,
  rows: readonly T["$inferSelect"][],
): Promise<void> {
  if (rows.length === 0) return;
  const names: SQL[] = [];
  const arrays: SQL[] = [];
  for (const [key, column] of Object.entries(getTableColumns(table))) {
    const values = rows.map((row) => {
      const value: unknown = (row as Record<string, unknown>)[key];
      if (value === undefined)
        throw new Error(`A row of ${getTableName(table)} has no ${column.name}.`);
      return value === null ? null : String(column.mapToDriverValue(value));
    });
    names.push(sql`${sql.identifier(column.name)}`);
    arrays.push(sql`${sql.param(values)}::text[]::${sql.raw(column.getSQLType())}[]`);
  }
  await executor.execute(
    sql`insert into ${table} (${sql.join(names, sql`, `)}) select * from unnest(${sql.join(arrays, sql`, `)})`,
  );
}
