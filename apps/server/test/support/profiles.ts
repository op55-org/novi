import type { Fingerprint } from "@novi/core";
import { and, eq } from "drizzle-orm";
import { fields, tables } from "../../src/db/schema.ts";
import type { SampleWorld } from "./sample-world.ts";

/** Has a column of the sample source profiled as `change` says; gives what puts its profile back. */
export async function profiled(
  world: SampleWorld,
  table: string,
  column: string,
  change: Partial<Fingerprint>,
): Promise<() => Promise<void>> {
  const { db } = world.server.services;
  const [field] = await db
    .select({ id: fields.id, fingerprint: fields.fingerprint })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(
      and(
        eq(tables.datasourceId, world.ids.source),
        eq(tables.name, table),
        eq(fields.name, column),
      ),
    );
  if (!field?.fingerprint) throw new Error(`${table}.${column} has no profile.`);
  const { fingerprint } = field;
  const say = async (next: Fingerprint) => {
    await db.update(fields).set({ fingerprint: next }).where(eq(fields.id, field.id));
  };
  await say({ ...fingerprint, ...change });
  return () => say(fingerprint);
}

/** Has a time's profile say, of the whole table, that it goes on for `days` from `first`. */
export function profiledOver(
  world: SampleWorld,
  table: string,
  column: string,
  first: string,
  days: number,
): Promise<() => Promise<void>> {
  const min = Date.parse(first);
  return profiled(world, table, column, { min, max: min + days * 86_400_000, complete: true });
}
