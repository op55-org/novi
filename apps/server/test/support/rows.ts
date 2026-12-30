import { DEFAULT_ADMISSION, nameSortKey, newId } from "@novi/core";
import { sql } from "drizzle-orm";
import type { Executor } from "../../src/db/database.ts";

/** A sign-in provider's row, as an administrator would configure one. */
export function providerRow(name: string) {
  const now = new Date("2026-03-02T09:00:00Z");
  return {
    id: newId(),
    type: "oidc",
    name,
    slug: name.toLowerCase().replace(/[^a-z]+/g, "-"),
    enabled: true,
    settings: {},
    admission: { version: 1 as const, rules: DEFAULT_ADMISSION },
    groupMappings: { version: 1 as const, mappings: [] },
    attributeMappings: { version: 1 as const, mappings: [] },
    createdAt: now,
    updatedAt: now,
  };
}

/** A collection to insert as a row. */
export interface CollectionRowInput {
  id: string;
  parentId: string;
  personalOwnerId: string | null;
  name: string;
}

/**
 * Collections inserted as rows, each with its key and its path made as the
 * server makes them (a parent's path, then itself). Parents come before
 * what they hold, in `rows` or in the database already.
 */
export async function insertCollections(
  db: Executor,
  rows: readonly CollectionRowInput[],
  at: Date,
): Promise<void> {
  const paths = new Map<string, string[]>();
  const pathOf = async (id: string): Promise<string[]> => {
    const known = paths.get(id);
    if (known) return known;
    const result = await db.execute(
      sql`select path::text[] as path from collections where id = ${id}::uuid`,
    );
    const [row] = (result as unknown as { rows: { path: string[] }[] }).rows;
    paths.set(id, row?.path ?? []);
    return row?.path ?? [];
  };
  for (const row of rows) paths.set(row.id, [...(await pathOf(row.parentId)), row.id]);
  for (let start = 0; start < rows.length; start += 10_000) {
    const slice = rows.slice(start, start + 10_000);
    await db.execute(sql`
      insert into collections (id, parent_id, owner_id, personal_owner_id, path, name, sort_key, created_at, updated_at)
      select r.id, r.parent_id, null, r.personal_owner_id, r.path::uuid[], r.name, r.sort_key, ${at}, ${at}
      from unnest(
        ${sql.param(slice.map((row) => row.id))}::uuid[],
        ${sql.param(slice.map((row) => row.parentId))}::uuid[],
        ${sql.param(slice.map((row) => row.personalOwnerId))}::uuid[],
        ${sql.param(slice.map((row) => `{${paths.get(row.id)?.join(",")}}`))}::text[],
        ${sql.param(slice.map((row) => row.name))}::text[],
        ${sql.param(slice.map((row) => nameSortKey(row.name)))}::text[]
      ) as r(id, parent_id, personal_owner_id, path, name, sort_key)`);
  }
}
