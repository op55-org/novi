import { randomBytes } from "node:crypto";
import pg from "pg";
import { type DatabaseHandle, openPostgresDatabase } from "../../src/db/database.ts";
import type { Logger } from "../../src/platform/logger.ts";
import { POSTGRES_URL } from "./cluster.ts";

/**
 * Real sessions on the PostgreSQL server of the run, for tests of what
 * only concurrent sessions show (row locks, `SKIP LOCKED`, advisory
 * locks): PGlite runs one statement at a time, so there those tests pass
 * whatever the mechanism. Each `freshDatabase` is a database of its own,
 * dropped by `drop`.
 */

/** The title of a block of tests on real sessions, saying when it is skipped. */
export const ON_REAL_SESSIONS =
  POSTGRES_URL === null
    ? "on real PostgreSQL sessions (skipped: set NOVI_TEST_POSTGRES_URL to run)"
    : "on real PostgreSQL sessions";

/** Whether the run has a PostgreSQL server for those tests. */
export const hasPostgres = POSTGRES_URL !== null;

export interface FreshDatabase {
  url: string;
  /** Opens a server's pools on it, as `openPostgresDatabase` does. */
  open(options?: { poolSize?: number; logger?: Logger; name?: string }): Promise<DatabaseHandle>;
  /** Closes what `open` opened and drops the database. */
  drop(): Promise<void>;
}

/** An empty database on the run's PostgreSQL server. */
export async function freshDatabase(): Promise<FreshDatabase> {
  if (POSTGRES_URL === null) throw new Error("No PostgreSQL server: set NOVI_TEST_POSTGRES_URL.");
  const name = `novi_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: POSTGRES_URL });
  await admin.connect();
  // Made here of letters and digits; quoted as an identifier all the same.
  await admin.query(`create database "${name}"`);
  await admin.end();
  const target = new URL(POSTGRES_URL);
  target.pathname = `/${name}`;
  const url = target.toString();
  const opened: DatabaseHandle[] = [];
  return {
    url,
    async open(options = {}) {
      const handle = await openPostgresDatabase(url, {
        name: `${name}-${opened.length}`,
        ...options,
      });
      opened.push(handle);
      return handle;
    },
    async drop() {
      for (const handle of opened) await handle.close().catch(() => {});
      const client = new pg.Client({ connectionString: POSTGRES_URL as string });
      await client.connect();
      await client.query(`drop database if exists "${name}" with (force)`);
      await client.end();
    },
  };
}
