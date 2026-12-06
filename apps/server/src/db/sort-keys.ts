import { nameSortKey } from "@novi/core";
import { sql } from "drizzle-orm";
import type { Executor } from "./database.ts";

/**
 * Sort keys for rows that have none yet: those a migration added the
 * column to. Keys are made by `core`'s `nameSortKey`, which the database
 * cannot run, so the server writes them after migrating and before it
 * answers its first request, in batches, on the connection that holds the
 * migration lock. Every other writer of a name writes its key with it.
 */

/** The tables whose rows are listed by name, each with a `sort_key` beside its `name`. */
const NAMED = ["collections", "dashboards", "questions", "users"] as const;

/** Rows keyed per statement. */
const BATCH = 1000;

/** Writes the sort key of every row that has none; returns how many it wrote. */
export async function fillSortKeys(executor: Executor): Promise<number> {
  let written = 0;
  for (const table of NAMED) {
    const name = sql.identifier(table);
    for (;;) {
      const result = await executor.execute(
        sql`select id::text as id, name from ${name} where sort_key = '' limit ${BATCH}`,
      );
      const rows = (result as unknown as { rows: { id: unknown; name: unknown }[] }).rows;
      if (rows.length === 0) break;
      const ids = rows.map((row) => String(row.id));
      const keys = rows.map((row) => nameSortKey(String(row.name)));
      // Two arrays, whatever the batch's size: one parameter each.
      await executor.execute(sql`
        update ${name} set sort_key = keyed.key
        from unnest(${sql.param(ids)}::uuid[], ${sql.param(keys)}::text[]) as keyed(id, key)
        where ${name}.id = keyed.id`);
      written += rows.length;
    }
  }
  return written;
}
