import { sql } from "drizzle-orm";
import { type Executor, rowsOf } from "./database.ts";

/** Questions, dashboards, and collections by id. */
export interface ContentIds {
  questions?: readonly string[];
  dashboards?: readonly string[];
  collections?: readonly string[];
}

const TABLES = [
  ["questions", sql`questions`],
  ["dashboards", sql`dashboards`],
  ["collections", sql`collections`],
] as const;

/**
 * Keeps these from being deleted for good until `tx` ends, and answers
 * which of them are there. For a change that writes a reference no foreign
 * key guards (a subscription's item, an agent's draft) without holding the
 * collection tree's lock, which a deletion takes alone
 * (`content/deletion.ts`): either the deletion waits and finds what was
 * written, or this finds the thing gone.
 */
export async function holdContent(tx: Executor, ids: ContentIds): Promise<Set<string>> {
  const there = new Set<string>();
  for (const [kind, table] of TABLES) {
    const wanted = [...new Set(ids[kind] ?? [])];
    if (wanted.length === 0) continue;
    const rows = rowsOf(
      await tx.execute(sql`
        select id::text as id from ${table} where id = any(${sql.param(wanted)}::uuid[])
        order by id for key share`),
    );
    for (const row of rows) there.add(String(row.id));
  }
  return there;
}
