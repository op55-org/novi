import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { queueSync } from "../../src/datasources/sync.ts";
import { installationId } from "../../src/datasources/sync-folder.ts";
import { rowsOf } from "../../src/db/database.ts";
import type { LedgerWorld } from "./ledger-cluster.ts";

/** What the tests of copies written on each server's own disk, and of finished ones, look at. */

export const JOB = (n: number) => `0193b000-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;
export const signal = () => new AbortController().signal;

export const databaseNow = async (w: LedgerWorld): Promise<number> => {
  const [row] = rowsOf(await w.on.db.execute(sql`select clock_timestamp()::text as now`));
  return Date.parse(String(row?.now));
};

/** The source's folder on a server's own disk. */
export const ownFolder = async (w: LedgerWorld, server: number) =>
  join(w.disks[server] ?? "", await installationId(w.on.db), w.id);

export const listing = (folder: string) => (existsSync(folder) ? readdirSync(folder).sort() : []);

export async function queued(w: LedgerWorld): Promise<string> {
  const id = await queueSync(w.services(1), w.on.db, w.id);
  if (id === null) throw new Error("A sync was queued already.");
  return id;
}
