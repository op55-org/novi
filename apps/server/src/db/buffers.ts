import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { memoryLimit } from "@novi/connectors";

const MB = 1024 ** 2;
/**
 * What the embedded database keeps of its tables in memory, in MB: 16 for a
 * new one, whose tables take 11, and never more than PostgreSQL's own
 * default. PGlite holds all of it from its start until it closes.
 */
const BUFFERS = { least: 16, most: 128, step: 16 };

/**
 * The part of the memory this server may use that they take at most, over
 * all of the above: 8 MB of 256, and PostgreSQL's default from 4 GB on.
 */
const SHARE = 1 / 32;

/**
 * PGlite is one session. By its own settings PostgreSQL 19 makes room at
 * its start for 128, helpers and copies included, and for 128 locks each; by
 * these for 13, and for as many locks in all. The room for predicate locks
 * is a tenth of its own: only serializable transactions take those, and
 * Novi has none.
 */
const ONE_SESSION = {
  max_connections: 10,
  autovacuum_worker_slots: 1,
  max_wal_senders: 0,
  max_replication_slots: 0,
  max_locks_per_transaction: 1280,
};

/**
 * How many times a table these buffers must be for PostgreSQL to keep the
 * whole of it: one that takes more than a quarter is read through a small
 * ring of them, and again by the next statement that reads all of it.
 */
const TIMES_A_TABLE = 4;

/** The sizes in bytes of the files in `folder`; none where it cannot be read, which is PGlite's to say. */
async function sizesIn(folder: string): Promise<number[]> {
  try {
    const files = await readdir(folder);
    return await Promise.all(files.map(async (name) => (await stat(join(folder, name))).size));
  } catch {
    return [];
  }
}

/**
 * How PGlite is to start on the database in `dataDir`: with room in memory
 * for all of it as it is now, up to PostgreSQL's default and to its share of
 * the `memory` (bytes) this server may use, so a statement over the whole of
 * it reads no file twice where that is room enough. One that grows past that
 * room before the next start reads some again. A folder with no database in
 * it yet gets the least.
 */
export async function startParams(dataDir: string, memory = memoryLimit()): Promise<string[]> {
  const databases = join(dataDir, "base");
  // Beside the one Novi uses are PostgreSQL's two templates, which nothing reads: the smaller ones.
  const names = await readdir(databases).catch(() => []);
  const rooms = names.map(async (name) => {
    const sizes = await sizesIn(join(databases, name));
    const all = sizes.reduce((sum, size) => sum + size, 0);
    // Each table and each index is a file of its own.
    return Math.max(all, TIMES_A_TABLE * Math.max(0, ...sizes));
  });
  const { least, most, step } = BUFFERS;
  const needed = Math.ceil(Math.max(0, ...(await Promise.all(rooms))) / MB / step) * step;
  const share = Math.max(1, Math.floor((memory * SHARE) / MB));
  const buffers = Math.min(Math.max(needed, least), most, share);
  const settings = { ...ONE_SESSION, shared_buffers: `${buffers}MB` };
  return [
    ...PGlite.defaultStartParams,
    ...Object.entries(settings).flatMap(([name, value]) => ["-c", `${name}=${value}`]),
  ];
}
