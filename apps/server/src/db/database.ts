import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import { migrate as migrateNodePg } from "drizzle-orm/node-postgres/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import pg from "pg";
import * as schema from "./schema.ts";

/**
 * The application database in either mode, behind one Drizzle type, so every
 * service runs the same code on PGlite and on PostgreSQL.
 */

export type Schema = typeof schema;

/** The database as services use it. */
export type Database = PgDatabase<PgQueryResultHKT, Schema>;

/** A transaction, or the database itself: what a service writes through. */
export type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface DatabaseHandle {
  db: Database;
  mode: "embedded" | "postgres";
  /** Applies the migrations this release has that the database lacks. */
  migrate(): Promise<void>;
  /** Whether the database answers and has the schema this release expects. */
  ready(): Promise<{ ok: true } | { ok: false; reason: string }>;
  close(): Promise<void>;
}

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/**
 * Held while migrating, so servers starting together migrate one at a time.
 * An arbitrary constant; any other user of advisory locks must avoid it.
 */
const MIGRATION_LOCK = 7_366_840_111;

/** The tag of the newest migration this release ships. */
function expectedMigration(): { count: number; when: number } {
  const journal = JSON.parse(readFileSync(`${MIGRATIONS_FOLDER}/meta/_journal.json`, "utf8")) as {
    entries: { when: number }[];
  };
  const last = journal.entries.at(-1);
  return { count: journal.entries.length, when: last?.when ?? 0 };
}

/** Rows of a raw statement's result, whichever driver ran it. */
export function rowsOf(result: unknown): Record<string, unknown>[] {
  if (typeof result === "object" && result !== null && "rows" in result) {
    const rows = (result as { rows: unknown }).rows;
    if (Array.isArray(rows)) return rows as Record<string, unknown>[];
  }
  return [];
}

async function schemaState(db: Database): Promise<{ ok: true } | { ok: false; reason: string }> {
  const expected = expectedMigration();
  try {
    const result = await db.execute(
      sql`select max(created_at)::text as latest from drizzle.__drizzle_migrations`,
    );
    const latest = Number(rowsOf(result)[0]?.latest ?? 0);
    if (latest < expected.when) {
      return {
        ok: false,
        reason: "The database schema is older than this release: run migrations.",
      };
    }
    if (latest > expected.when) {
      return {
        ok: false,
        reason: "The database schema is newer than this release: run the newer release.",
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "The database has no Novi schema yet: run migrations." };
  }
}

/**
 * Opens PGlite: in `dataDir`, or in memory when it is null (tests).
 */
export async function openEmbeddedDatabase(dataDir: string | null): Promise<DatabaseHandle> {
  const client = dataDir === null ? new PGlite() : new PGlite(dataDir);
  await client.waitReady;
  const db = drizzlePglite({ client, schema }) as unknown as Database;
  return {
    db,
    mode: "embedded",
    // PGlite serves one process, which holds the data directory's lock: no advisory lock needed.
    migrate: () =>
      migratePglite(drizzlePglite({ client, schema }), { migrationsFolder: MIGRATIONS_FOLDER }),
    ready: () => schemaState(db),
    close: () => client.close(),
  };
}

/**
 * Connects to PostgreSQL. Migrations run on one connection holding an
 * advisory lock, so servers starting at once apply them one at a time; the
 * second finds nothing left to do.
 */
export async function openPostgresDatabase(
  url: string,
  options: { poolSize?: number } = {},
): Promise<DatabaseHandle> {
  const pool = new pg.Pool({
    connectionString: url,
    max: options.poolSize ?? 10,
    application_name: "novi",
  });
  const db = drizzleNodePg({ client: pool, schema }) as unknown as Database;
  return {
    db,
    mode: "postgres",
    async migrate() {
      const connection = await pool.connect();
      try {
        await connection.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
        try {
          await migrateNodePg(drizzleNodePg({ client: connection, schema }), {
            migrationsFolder: MIGRATIONS_FOLDER,
          });
        } finally {
          await connection.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK]);
        }
      } finally {
        connection.release();
      }
    },
    ready: () => schemaState(db),
    close: () => pool.end(),
  };
}
