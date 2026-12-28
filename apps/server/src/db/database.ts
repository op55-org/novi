import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { NoviError } from "@novi/core";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import pg from "pg";
import type { Logger } from "../platform/logger.ts";
import type { StopStep } from "../platform/stopping.ts";
import { fillDraftUses } from "./draft-documents.ts";
import {
  applicationDatabaseError,
  CommitUnknown,
  isConnectionLost,
  isUnreachable,
} from "./errors.ts";
import { DATABASE_LIMITS } from "./limits.ts";
import { fillQuestionDepths, fillQuestionReads } from "./question-reads.ts";
import * as schema from "./schema.ts";
import { embeddedSignals, postgresSignals, type Signals } from "./signals.ts";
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
  ready(): Promise<Readiness>;
  /**
   * Signals to the servers on this database (`signals.ts`): `LISTEN` on a
   * connection of its own in PostgreSQL mode, on the one session in embedded
   * mode. The caller closes them before the database.
   */
  signals(logger: Logger): Signals;
  close(step?: StopStep): Promise<void>;
}

/**
 * What a database a newer build of Novi has upgraded says of that build:
 * its release (null when the database does not say), and its newest
 * migration, which tells two builds of one release apart.
 */
export interface NeededRelease {
  release: string | null;
  migration?: string | undefined;
}

/**
 * Whether a server may serve its database, and when not, why, for its
 * operator. `needs` is set when a newer release has upgraded the database:
 * `reason` then names releases and schemas, so it is for the log, and
 * people are answered with `OLDER_SERVER_MESSAGE`. `unreachable` is set
 * when the database gave no answer, which says nothing of its schema.
 */
export type Readiness =
  | { ok: true }
  | { ok: false; reason: string; needs?: NeededRelease; unreachable?: true };

/** Thrown when the database's schema is not one this release may use; the message says what to do. */
export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}

/**
 * Thrown when a migration failed: the message names it, says the database
 * was left as it was, and what to do; `cause` is the database's error.
 */
export class MigrationError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = "MigrationError";
  }
}

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/**
 * Held while migrating, so servers starting together migrate one at a time.
 * An arbitrary constant; any other user of advisory locks must avoid it.
 */
const MIGRATION_LOCK = 7_366_840_111;

/**
 * This server's release: the `version` of its package, the one place it is
 * kept. Said in the log at every start, by what an older server refuses, and
 * to administrators in Admin, Settings.
 */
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

let newestMigration: { tag: string; when: number } | null = null;

/**
 * The newest migration this release ships: its tag, and its time, which the
 * database records. Read from its file once: a release's do not change.
 */
function expectedMigration(): { tag: string; when: number } {
  if (newestMigration === null) {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS_FOLDER}/meta/_journal.json`, "utf8")) as {
      entries: { tag: string; when: number }[];
    };
    const last = journal.entries.at(-1);
    newestMigration = { tag: last?.tag ?? "none", when: last?.when ?? 0 };
  }
  return newestMigration;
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

/**
 * Where the database's schema stands. The record of migrations missing
 * means no schema; any failure to read (the database does not answer, a
 * permission) is thrown. Nothing here fails on a database without the
 * schema, so it may run inside a transaction.
 */
async function inspectSchema(db: Executor): Promise<SchemaState> {
  const expected = expectedMigration();
  const [found] = rowsOf(
    await db.execute(
      sql`select to_regclass('drizzle.__drizzle_migrations') is not null as migrations, to_regclass('public.settings') is not null as settings`,
    ),
  );
  if (found?.migrations !== true) return { state: "missing" };
  const result = await db.execute(
    sql`select max(created_at)::text as latest from drizzle.__drizzle_migrations`,
  );
  const latest = Number(rowsOf(result)[0]?.latest ?? 0);
  if (latest < expected.when) return { state: "older" };
  if (latest === expected.when) return { state: "current" };
  let upgradedBy: { release: string; migration: string } | null = null;
  // A newer schema need not keep this record where this release looks for it.
  if (found.settings === true) {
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
  }
  return { state: "newer", upgradedBy };
}

/**
 * What to tell the operator of a server whose database a newer release has
 * upgraded. Two builds of one release (images made from different commits)
 * have the same number, so there the schemas are what is said to differ.
 */
function newerSchemaMessage(upgradedBy: { release: string; migration: string } | null): string {
  const newest = expectedMigration().tag;
  if (upgradedBy?.release === RELEASE) {
    return `The database was upgraded by a newer build of Novi ${RELEASE}, whose newest database schema is ${upgradedBy.migration}; this server is an older build of Novi ${RELEASE}, whose newest is ${newest}. Start the build that upgraded it, or a later one. To go back to this build, restore the backup taken before the upgrade.`;
  }
  const ours = `Novi ${RELEASE}, whose newest database schema is ${newest}`;
  const theirs =
    upgradedBy === null
      ? "a newer release of Novi"
      : `Novi ${upgradedBy.release} (schema ${upgradedBy.migration})`;
  const need = upgradedBy === null ? "the release that upgraded it" : `Novi ${upgradedBy.release}`;
  return `The database was upgraded by ${theirs}; this server is ${ours}. Start ${need} or a later one. To go back to this release, restore the backup taken before the upgrade.`;
}

/**
 * What a server answers everyone with once a newer release has upgraded its
 * database. It is said before anyone is known, so it names neither release
 * nor schema: the server's log has both (`newerSchemaMessage`).
 */
export const OLDER_SERVER_MESSAGE =
  "This Novi server is waiting to be replaced and serves nothing until then. Try again in a few minutes. If it still says this, tell whoever runs Novi: the server's log says what it needs.";

async function schemaState(db: Database): Promise<Readiness> {
  let found: SchemaState;
  try {
    found = await inspectSchema(db);
  } catch (error) {
    return {
      ok: false,
      reason: `The database could not be read: ${databaseFailure(error)}`,
      ...(isUnreachable(error) ? { unreachable: true as const } : {}),
    };
  }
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
      return {
        ok: false,
        reason: newerSchemaMessage(found.upgradedBy),
        needs: found.upgradedBy ?? { release: null },
      };
  }
}

/**
 * A database error in an operator's words: the common causes by their
 * codes, else the database's own message, which names no password. Never
 * the connection string.
 */
export function databaseFailure(error: unknown): string {
  const codes = new Set<string>();
  // The innermost error's own words: a query's wrapper adds its statement and values.
  let innermost = error;
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    innermost = current;
    if (typeof current === "object") {
      if ("code" in current && typeof current.code === "string") codes.add(current.code);
      if ("errors" in current && Array.isArray(current.errors)) {
        for (const each of current.errors) {
          if (typeof each === "object" && each && "code" in each) codes.add(String(each.code));
        }
      }
    }
    current = typeof current === "object" && "cause" in current ? current.cause : undefined;
  }
  const words: [string, string][] = [
    [
      "ECONNREFUSED",
      "nothing is listening at that address and port. Check that PostgreSQL is running and that the host and port are right.",
    ],
    ["ENOTFOUND", "no host has that name. Check the host in NOVI_DATABASE_URL."],
    ["EAI_AGAIN", "the host's name could not be looked up. Check the host and this machine's DNS."],
    [
      "ETIMEDOUT",
      "the database did not answer in time. Check the host, the port, and that a firewall lets this server reach it.",
    ],
    [
      "ECONNRESET",
      "the database closed the connection. Check that it accepts connections from this server, and its TLS settings.",
    ],
    [
      "28P01",
      "the database refused the password. Check the user and password in NOVI_DATABASE_URL.",
    ],
    [
      "28000",
      "the database does not let this user connect from here. Check its pg_hba.conf and the user.",
    ],
    ["3D000", "there is no such database. Create it, or check its name in NOVI_DATABASE_URL."],
    [
      "42501",
      "the user may not do this. Give it ownership of the database, or the rights to create and change tables in it.",
    ],
    [
      "53300",
      "the database has no connections left. Raise its max_connections, or lower what other clients use.",
    ],
    ["57P03", "the database is starting up or shutting down. Start Novi again once it is up."],
    [
      "57P01",
      "the database ended the connection (an administrator, a restart, or a failover). Start Novi again once it is up.",
    ],
  ];
  for (const [code, said] of words) if (codes.has(code)) return said;
  const message = innermost instanceof Error ? innermost.message : String(innermost);
  return `${message}.`.replace(/\.\.$/, ".");
}

/**
 * Brings the database up to this release, in one transaction: locks the
 * record of the release the schema is at (so a write transaction of
 * another server, which reads it first, waits for the upgrade and then
 * sees it), refuses a database a newer release has upgraded, applies the
 * migrations it lacks in order, writes the sort keys of rows that have
 * none (and of every row when the database's keys were written by other
 * rules: `sort-keys.ts`) and what each question's query names where it is
 * not written, and records this release. A migration that fails leaves the
 * database as it was (`MigrationError` names it). `db` is where it runs:
 * the connection holding the migration lock, in PostgreSQL mode.
 */
async function migrateChecked(db: Database): Promise<void> {
  const journal = JSON.parse(readFileSync(`${MIGRATIONS_FOLDER}/meta/_journal.json`, "utf8")) as {
    entries: { tag: string }[];
  };
  const files = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
  let applying: string | null = null;
  try {
    await db.transaction(async (tx) => {
      const [has] = rowsOf(
        await tx.execute(sql`select to_regclass('public.settings') is not null as has`),
      );
      if (has?.has === true) {
        await tx.execute(sql`select 1 from settings where key = ${SCHEMA_RELEASE_KEY} for update`);
      }
      const before = await inspectSchema(tx);
      if (before.state === "newer") throw new SchemaError(newerSchemaMessage(before.upgradedBy));
      await tx.execute(sql`create schema if not exists drizzle`);
      await tx.execute(
        sql`create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`,
      );
      const [last] = rowsOf(
        await tx.execute(
          sql`select max(created_at)::text as latest from drizzle.__drizzle_migrations`,
        ),
      );
      const latest = Number(last?.latest ?? 0);
      for (const [index, migration] of files.entries()) {
        if (migration.folderMillis <= latest) continue;
        applying = journal.entries[index]?.tag ?? `number ${index}`;
        for (const statement of migration.sql) {
          if (statement.trim() !== "") await tx.execute(sql.raw(statement));
        }
        await tx.execute(
          sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${migration.hash}, ${migration.folderMillis})`,
        );
      }
      applying = "writing sort keys";
      // Rows the migrations gave a sort key column, or whose keys other rules wrote, get their
      // keys before anything reads them, and questions and drafts what they name.
      await fillSortKeys(tx);
      await fillQuestionReads(tx);
      await fillQuestionDepths(tx);
      await fillDraftUses(tx);
      const value = JSON.stringify({ release: RELEASE, migration: expectedMigration().tag });
      await tx.execute(
        sql`insert into settings (key, value, updated_at) values (${SCHEMA_RELEASE_KEY}, ${value}::jsonb, now())
            on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      );
      applying = null;
    });
  } catch (error) {
    if (error instanceof SchemaError) throw error;
    const what =
      applying === null
        ? "Bringing the database up to date failed"
        : applying === "writing sort keys"
          ? "Bringing the database up to date failed while writing sort keys"
          : `Migration ${applying} failed`;
    throw new MigrationError(
      `${what}: ${databaseFailure(error)} The database was left as it was: nothing of this upgrade was kept. Fix the cause and start Novi again, or restore the backup taken before the upgrade and start the release that made it.`,
      { cause: error },
    );
  }
}

/**
 * Makes every transaction that may write read the record of the release
 * the schema is at first, for share: one that a migration has locked
 * waits for it, then sees the release it made. A transaction of a server
 * whose release is older than that is refused (`unavailable`), so a server
 * whose database moved ahead writes nothing more in a transaction, from
 * the moment the migration commits. A transaction whose connection is lost
 * once its work is done was lost committing, and fails as `CommitUnknown`.
 */
function fenced(db: Database): Database {
  const begin = db.transaction.bind(db);
  const expected = expectedMigration().tag;
  const transaction: Database["transaction"] = async (work, config) => {
    // Set once the work is done: a connection lost after it was lost committing.
    let done = false;
    try {
      return await begin(async (tx) => {
        if (config?.accessMode !== "read only") {
          const [row] = rowsOf(
            await tx.execute(
              sql`select value from settings where key = ${SCHEMA_RELEASE_KEY} for share`,
            ),
          );
          const value = row?.value;
          if (typeof value === "object" && value !== null) {
            const { migration } = value as Record<string, unknown>;
            if (typeof migration === "string" && migration !== expected) {
              throw new NoviError("unavailable", OLDER_SERVER_MESSAGE);
            }
          }
        }
        const result = await work(tx);
        done = true;
        return result;
      }, config);
    } catch (error) {
      if (done && isConnectionLost(error)) throw new CommitUnknown(error);
      throw error;
    }
  };
  return Object.assign(db, { transaction });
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
    migrate: () => migrateChecked(db),
    ready: () => schemaState(db),
    signals: (logger) => embeddedSignals(client, db, logger),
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

/**
 * A pool whose every connection keeps alive and carries the session limits
 * of `DATABASE_LIMITS`, and reads what is committed (`read committed`) unless
 * a transaction asks otherwise, whatever the database's default: what Novi
 * reads after taking a lock or a row must be what is committed then.
 */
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
        "select set_config('statement_timeout', $1, false), set_config('idle_in_transaction_session_timeout', $2, false), set_config('default_transaction_isolation', 'read committed', false)",
        [String(options.statementMs), String(DATABASE_LIMITS.idleInTransactionMs)],
      );
    },
  });
  // A connection says so when the database ends it (a restart, a failover, a proxy, the
  // idle-in-transaction limit), idle in the pool or held by a statement or a transaction.
  // The pool listens only while it is idle, so each listens for its own whole life: the work
  // on it fails as its statement does, and the pool drops it and opens another when one is
  // next needed. With nobody listening, the event would end the process, and every
  // statement it runs at the warehouses with it.
  pool.on("connect", (client) => {
    client.on("error", (error: Error & { code?: unknown }) => {
      // Its code (`ECONNRESET`, a SQLSTATE), or that it ended: never its text.
      options.logger?.warn(
        "A connection to the application database was lost. What ran on it failed; another is opened when one is needed.",
        { pool: options.name, code: typeof error.code === "string" ? error.code : "ended" },
      );
    });
  });
  // The pool's own report of an idle one that was lost, once it has dropped it: logged above.
  pool.on("error", () => {});
  markErrors(pool);
  return pool;
}

/**
 * Marks every error the pool, or a connection of it, rejects a call with as
 * the application database's (`applicationDatabaseError`): a lost
 * connection or a deadlock here is a passing moment of Novi's own
 * database, never mistaken for a data source's error that looks the same.
 */
function markErrors(pool: pg.Pool): void {
  const marked = (result: unknown): unknown =>
    result instanceof Promise
      ? result.catch((error: unknown) => {
          throw applicationDatabaseError(error);
        })
      : result;
  type Call = (...args: unknown[]) => unknown;
  const query = pool.query.bind(pool) as Call;
  const connect = pool.connect.bind(pool) as Call;
  Object.assign(pool, {
    query: (...args: unknown[]) => marked(query(...args)),
    connect: (...args: unknown[]) => marked(connect(...args)),
  });
  pool.on("connect", (client) => {
    const clientQuery = client.query.bind(client) as Call;
    Object.assign(client, { query: (...args: unknown[]) => marked(clientQuery(...args)) });
  });
}

/**
 * The database over `pool`, whose transactions give their connection back
 * however they end. Drizzle's own over a pool takes one and does not give
 * it back when `begin` itself fails, as it does when the database went away
 * just before: the pool would have one place fewer for good, and closing it
 * would never end.
 */
function pooled(pool: pg.Pool): Database {
  const db = drizzleNodePg({ client: pool, schema }) as unknown as Database;
  const transaction: Database["transaction"] = async (work, config) => {
    const client = await pool.connect();
    try {
      const own = drizzleNodePg({ client, schema }) as unknown as Database;
      return await own.transaction(work, config);
    } finally {
      client.release();
    }
  };
  return Object.assign(db, { transaction });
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
  const db = fenced(pooled(pool));
  return {
    db,
    heartbeat: pooled(heartbeatPool),
    mode: "postgres",
    async migrate() {
      const connection = await pool.connect();
      let restored = false;
      try {
        // A migration may take longer than any statement of a running server.
        await connection.query("select set_config('statement_timeout', '0', false)");
        await connection.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
        try {
          await migrateChecked(
            drizzleNodePg({ client: connection, schema }) as unknown as Database,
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
    close: async (step) => {
      const pending = new Set<string>();
      step?.(() => [...pending]);
      const close = async (name: string, pool: pg.Pool) => {
        pending.add(name);
        try {
          await pool.end();
        } finally {
          pending.delete(name);
        }
      };
      await Promise.all([
        close("PostgreSQL application pool", pool),
        close("PostgreSQL heartbeat pool", heartbeatPool),
      ]);
    },
  };
}
