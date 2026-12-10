import { nameSortKey, SORT_KEY_VERSION } from "@novi/core";
import { sql } from "drizzle-orm";
import type { Executor } from "./database.ts";

/**
 * Sort keys written by the server: for rows that have none yet (those a
 * migration added the column to), and for every row when the database's
 * keys were written by another version of `core`'s rules
 * (`SORT_KEY_VERSION`). Keys are made by `core`'s `nameSortKey`, which the
 * database cannot run, so the server writes them after migrating and
 * before it answers its first request, in batches, inside the upgrade's
 * transaction on the connection that holds the migration lock: servers
 * starting at once write them one at a time, and the next finds them
 * written. Every other writer of a name writes its key with it.
 */

/** The tables whose rows are listed by name, each with a `sort_key` beside its `name`. */
const NAMED = ["collections", "dashboards", "questions", "users"] as const;

/** Rows read per statement. */
const BATCH = 1000;

/** The setting that records the version of the rules the database's keys were written with. */
const VERSION_SETTING = "sort-keys";

/**
 * Writes the sort key of every row that has none, or of every row whose
 * key differs from its name's when the database's keys are of another
 * version, then records this version; returns how many keys it wrote.
 * Rows are read in order of id from where the batch before ended, so each
 * is read once.
 */
export async function fillSortKeys(executor: Executor): Promise<number> {
  const [setting] = rowsOf<{ version: unknown }>(
    await executor.execute(
      sql`select value->'version' as version from settings where key = ${VERSION_SETTING}`,
    ),
  );
  const current = setting?.version === SORT_KEY_VERSION;
  let written = 0;
  for (const table of NAMED) {
    const name = sql.identifier(table);
    let after: string | null = null;
    for (;;) {
      const rows: KeyedRow[] = rowsOf<KeyedRow>(
        await executor.execute(sql`
          select id::text as id, name, sort_key from ${name}
          where (${after}::uuid is null or id > ${after}::uuid)
            ${current ? sql`and sort_key = ''` : sql``}
          order by id limit ${BATCH}`),
      );
      const last: KeyedRow | undefined = rows.at(-1);
      if (last === undefined) break;
      after = String(last.id);
      const changed = rows
        .map((row) => ({
          id: String(row.id),
          key: nameSortKey(String(row.name)),
          was: row.sort_key,
        }))
        .filter((row) => row.key !== row.was);
      if (changed.length > 0) {
        // Two arrays, whatever the batch's size: one parameter each.
        await executor.execute(sql`
          update ${name} set sort_key = keyed.key
          from unnest(${sql.param(changed.map((row) => row.id))}::uuid[],
                      ${sql.param(changed.map((row) => row.key))}::text[]) as keyed(id, key)
          where ${name}.id = keyed.id`);
        written += changed.length;
      }
      if (rows.length < BATCH) break;
    }
  }
  if (!current) {
    const value = JSON.stringify({ version: SORT_KEY_VERSION });
    await executor.execute(
      sql`insert into settings (key, value, updated_at) values (${VERSION_SETTING}, ${value}::jsonb, now())
          on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
    );
  }
  return written;
}

/** A named row as the batches read it. */
type KeyedRow = { id: unknown; name: unknown; sort_key: unknown };

/** The rows of a raw statement's result. */
function rowsOf<Row>(result: unknown): Row[] {
  return (result as { rows: Row[] }).rows;
}
