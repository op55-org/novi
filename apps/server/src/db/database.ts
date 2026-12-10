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
import type { Logger } from "../platform/logger.ts";
import { DATABASE_LIMITS } from "./limits.ts";
import * as schema from "./schema.ts";
import { noSignals, postgresSignals, type Signals } from "./signals.ts";
import { fillSortKeys } from "./sort-keys.ts";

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
  /**
   * Where this server's heartbeat is written: a connection of its own in
   * PostgreSQL mode, opened when first used, so that a pool busy with
   * requests, chunk writes, or a statement waiting for a lock never delays
   * it; the database itself in embedded mode, where one server is alone.
   */
  heartbeat: Database;
  mode: "embedded" | "postgres";
  /**
   * Applies the migrations this release has that the database lacks, and
   * records this release as the one that brought the schema to where it
   * is. Refuses (`SchemaError`) a database a newer release has upgraded,
   * having changed nothing.
   */
  migrate(): Promise<void>;
  /** Whether the database answers and has the schema this release expects. */
  ready(): Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * Signals between the servers on this database (`signals.ts`): `LISTEN`
   * on a connection of its own in PostgreSQL mode, none in embedded mode.
   * The caller closes them before the database.
   */
  signals(logger: Logger): Signals;
  close(): Promise<void>;
}

/** Thrown when the database's schema is not one this release may use; the message says what to do. */
export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/**
 * Held while migrating, so servers starting together migrate one at a time.
 * An arbitrary constant; any other user of advisory locks must avoid it.
 */
const MIGRATION_LOCK = 7_366_840_111;

/** This server's release, from its package. */
export const RELEASE: string = (() => {
  const text = readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8");
  const version = (JSON.parse(text) as { version?: unknown }).version;
  return typeof version === "string" ? version : "unknown";
})();

/**
 * The `settings` key naming the release that last migrated the database and
 * its newest migration, so a server of an older release can say which
 * release the database needs.
 */
const SCHEMA_RELEASE_KEY = "schema-release";

/** The newest migration this release ships: its tag, and its time, which the database records. */
function expectedMigration(): { tag: string; when: number } {
  const journal = JSON.parse(readFileSync(`${MIGRATIONS_FOLDER}/meta/_journal.json`, "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const last = journal.entries.at(-1);
  return { tag: last?.tag ?? "none", when: last?.when ?? 0 };
}

/** Rows of a raw statement's result, whichever driver ran it. */
export function rowsOf(result: unknown): Record<string, unknown>[] {
  if (typeof result === "object" && result !== null && "rows" in result) {
    const rows = (result as { rows: unknown }).rows;
    if (Array.isArray(rows)) return rows as Record<string, unknown>[];
  }
  return [];
}

/** Where a database's schema stands against this release. */
type SchemaState =
  | { state: "current" }
  | { state: "older" }
  | { state: "missing" }
  /** A newer release migrated it; who, when the database says. */
  | { state: "newer"; upgradedBy: { release: string; migration: string } | null };

async function inspectSchema(db: Executor): Promise<SchemaState> {
  const expected = expectedMigration();
  let latest: number;
  try {
    const result = await db.execute(
      sql`select max(created_at)::text as latest from drizzle.__drizzle_migrations`,
    );
    latest = Number(rowsOf(result)[0]?.latest ?? 0);
  } catch {
    return { state: "missing" };
  }
  if (latest < expected.when) return { state: "older" };
  if (latest === expected.when) return { state: "current" };
  let upgradedBy: { release: string; migration: string } | null = null;
  try {
    const result = await db.execute(
      sql`select value from settings where key = ${SCHEMA_RELEASE_KEY}`,
    );
    const value = rowsOf(result)[0]?.value;
    if (typeof value === "object" && value !== null) {
      const { release, migration } = value as Record<string, unknown>;
      if (typeof release === "string" && typeof migration === "string") {
        upgradedBy = { release, migration };
      }
    }
  } catch {
    // A newer schema need not keep this record where this release looks for it.
  }
  return { state: "newer", upgradedBy };
}

/** What to tell the operator of a server whose database a newer release has upgraded. */
function newerSchemaMessage(upgradedBy: { release: string; migration: string } | null): string {
  const ours = `Novi ${RELEASE}, whose newest database schema is ${expectedMigration().tag}`;
  const theirs =
    upgradedBy === null
      ? "a newer release of Novi"
      : `Novi ${upgradedBy.release} (schema ${upgradedBy.migration})`;
  const need = upgradedBy === null ? "the release that upgraded it" : `Novi ${upgradedBy.release}`;
  return `The database was upgraded by ${theirs}; this server is ${ours}. Start ${need} or a later one. To go back to this release, restore the backup taken before the upgrade.`;
}

async function schemaState(db: Database): Promise<{ ok: true } | { ok: false; reason: string }> {
  const found = await inspectSchema(db);
  switch (found.state) {
    case "current":
      return { ok: true };
    case "older":
      return {
        ok: false,
        reason: "The database schema is older than this release: run migrations.",
      };
    case "missing":
      return { ok: false, reason: "The database has no Novi schema yet: run migrations." };
    case "newer":
      return { ok: false, reason: newerSchemaMessage(found.upgradedBy) };
  }
}

/**
 * Migrates through `run` unless a newer release has upgraded the database,
 * writes the sort keys of rows that have none, then records this release as
 * the one the schema is at. `executor` is
 * where the check and the record are made: the connection holding the
 * migration lock, in PostgreSQL mode.
 */
async function migrateChecked(executor: Executor, run: () => Promise<void>): Promise<void> {
  const before = await inspectSchema(executor);
  if (before.state === "newer") throw new SchemaError(newerSchemaMessage(before.upgradedBy));
  await run();
  // Rows the migrations gave a sort key column get their keys before anything reads them.
  await fillSortKeys(executor);
  const value = JSON.stringify({ release: RELEASE, migration: expectedMigration().tag });
  await executor.execute(
    sql`insert into settings (key, value, updated_at) values (${SCHEMA_RELEASE_KEY}, ${value}::jsonb, now())
        on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
  );
}

/**
 * Opens PGlite: in `dataDir`, or in memory when it is null (tests). With
 * `held`, every statement and transaction waits for it first and fails
 * when it rejects: the data directory's lock (`DataDirectory.held`), so a
 * process that lost the directory writes nothing more to it.
 */
export async function openEmbeddedDatabase(
  dataDir: string | null,
  options: { held?: () => Promise<void> } = {},
): Promise<DatabaseHandle> {
  const client = dataDir === null ? new PGlite() : new PGlite(dataDir);
  await client.waitReady;
  return embeddedDatabase(options.held ? guarded(client, options.held) : client);
}

/** `client`, whose statements and transactions each wait for `held` first. */
function guarded(client: PGlite, held: () => Promise<void>): PGlite {
  return new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      if (property === "query" || property === "exec" || property === "transaction") {
        return async (...args: unknown[]) => {
          await held();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}

/** The application database over a PGlite instance that is ready; closing the handle closes it. */
export function embeddedDatabase(client: PGlite): DatabaseHandle {
  const db = drizzlePglite({ client, schema }) as unknown as Database;
  return {
    db,
    heartbeat: db,
    mode: "embedded",
    // PGlite serves one process, which holds the data directory's lock: no advisory lock needed.
    migrate: () =>
      migrateChecked(db, () =>
        migratePglite(drizzlePglite({ client, schema }), { migrationsFolder: MIGRATIONS_FOLDER }),
      ),
    ready: () => schemaState(db),
    signals: () => noSignals,
    close: () => client.close(),
  };
}

/** What opening a pool needs beyond its URL. */
interface PoolOptions {
  max: number;
  /** As the database lists the connection (`pg_stat_activity.application_name`). */
  name: string;
  statementMs: number;
  /** A limit kept by the client too, for a connection whose database stopped answering. */
  queryMs?: number;
  logger: Logger | undefined;
}

/** A pool whose every connection keeps alive and carries the session limits of `DATABASE_LIMITS`. */
function limitedPool(url: string, options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: options.max,
    application_name: options.name,
    connectionTimeoutMillis: DATABASE_LIMITS.connectMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: DATABASE_LIMITS.keepAliveMs,
    ...(options.queryMs === undefined ? {} : { query_timeout: options.queryMs }),
    // Set by a statement rather than as connection parameters, which a connection pooler in
    // front of PostgreSQL may refuse.
    onConnect: async (client) => {
      await client.query(
        "select set_config('statement_timeout', $1, false), set_config('idle_in_transaction_session_timeout', $2, false)",
        [String(options.statementMs), String(DATABASE_LIMITS.idleInTransactionMs)],
      );
    },
  });
  // A connection the pool holds idle is still open to the database, and says so when the
  // database goes away (a restart, a failover, a proxy that ends idle connections). The pool
  // drops it and opens another when one is next needed; with nobody listening, the event
  // would end the process, and every statement it runs at the warehouses with it.
  pool.on("error", (error) => {
    options.logger?.warn(
      "A connection to the application database was lost while idle. Another is opened when one is needed.",
      { error },
    );
  });
  return pool;
}

/**
 * Connects to PostgreSQL. Migrations run on one connection holding an
 * advisory lock, so servers starting at once apply them one at a time; the
 * second finds nothing left to do. Losing an idle connection is logged to
 * `logger` and never ends the process. `name` is how the database lists the
 * server's connections (`novi` unless given); its heartbeat's and its
 * listener's add `-heartbeat` and `-listen`.
 */
export async function openPostgresDatabase(
  url: string,
  options: { poolSize?: number; logger?: Logger; name?: string } = {},
): Promise<DatabaseHandle> {
  const name = options.name ?? "novi";
  const pool = limitedPool(url, {
    max: options.poolSize ?? 10,
    name,
    statementMs: DATABASE_LIMITS.statementMs,
    logger: options.logger,
  });
  // Its one connection opens with the first heartbeat. A heartbeat that does not answer in
  // time fails, and the pool drops the connection for a new one.
  const heartbeatPool = limitedPool(url, {
    max: 1,
    name: `${name}-heartbeat`,
    statementMs: DATABASE_LIMITS.heartbeatMs,
    queryMs: DATABASE_LIMITS.heartbeatMs,
    logger: options.logger,
  });
  const db = drizzleNodePg({ client: pool, schema }) as unknown as Database;
  return {
    db,
    heartbeat: drizzleNodePg({ client: heartbeatPool, schema }) as unknown as Database,
    mode: "postgres",
    async migrate() {
      const connection = await pool.connect();
      let restored = false;
      try {
        // A migration may take longer than any statement of a running server.
        await connection.query("select set_config('statement_timeout', '0', false)");
        await connection.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
        try {
          const locked = drizzleNodePg({ client: connection, schema });
          await migrateChecked(locked as unknown as Database, () =>
            migrateNodePg(locked, { migrationsFolder: MIGRATIONS_FOLDER }),
          );
        } finally {
          await connection.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK]);
          // Back to the limit every other statement runs under, before the pool hands it on.
          await connection.query("select set_config('statement_timeout', $1, false)", [
            String(DATABASE_LIMITS.statementMs),
          ]);
          restored = true;
        }
      } finally {
        // One whose limit could not be restored is closed rather than kept.
        connection.release(!restored);
      }
    },
    ready: () => schemaState(db),
    signals: (logger) => postgresSignals(url, db, logger, `${name}-listen`),
    close: async () => {
      await Promise.all([pool.end(), heartbeatPool.end()]);
    },
  };
}
