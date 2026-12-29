import { randomBytes } from "node:crypto";
import { datasourceRoutes } from "@novi/core";
import pg from "pg";
import { type DatabaseHandle, openPostgresDatabase } from "../../src/db/database.ts";
import type { Logger } from "../../src/platform/logger.ts";
import { POSTGRES_URL } from "./cluster.ts";
import type { TestClient } from "./server.ts";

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
export async function freshDatabase(encoding?: "SQL_ASCII"): Promise<FreshDatabase> {
  if (POSTGRES_URL === null) throw new Error("No PostgreSQL server: set NOVI_TEST_POSTGRES_URL.");
  const name = `novi_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: POSTGRES_URL });
  await admin.connect();
  // Made here of letters and digits; quoted as an identifier all the same.
  await admin.query(
    encoding
      ? `create database "${name}" template template0 encoding 'SQL_ASCII' lc_collate 'C' lc_ctype 'C'`
      : `create database "${name}"`,
  );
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

/**
 * A session of the test's own on a database, to hold locks where a test
 * wants another session to wait, and to see who waits.
 */
export interface TestSession {
  query(text: string, values?: unknown[]): Promise<Record<string, unknown>[]>;
  /** How many other sessions of the database are waiting for a lock now. */
  waiting(): Promise<number>;
  /**
   * Resolves once `done` says so, or once `count` sessions wait for a lock,
   * whichever comes first; true when `done` did.
   */
  settledOrWaiting(done: () => boolean, count: number): Promise<boolean>;
  end(): Promise<void>;
}

export async function testSession(url: string): Promise<TestSession> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const query = async (text: string, values: unknown[] = []) =>
    (await client.query(text, values)).rows as Record<string, unknown>[];
  const waiting = async () => {
    // Inside a transaction the statistics are read once; this session often is in one.
    await query("select pg_stat_clear_snapshot()");
    const [row] = await query(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'",
    );
    return Number(row?.n ?? 0);
  };
  return {
    query,
    waiting,
    async settledOrWaiting(done, count) {
      for (;;) {
        if (done()) return true;
        if ((await waiting()) >= count) return done();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    end: () => client.end(),
  };
}

/** Whether a promise has settled, read at any moment. */
export function watch<T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let settled = false;
  const watched = promise.finally(() => {
    settled = true;
  });
  watched.catch(() => {});
  return { promise: watched, settled: () => settled };
}

/** Register one of the test databases as a query source. */
export async function addPostgres(client: TestClient, address: string, name: string) {
  const url = new URL(address);
  return (
    await client.ok(datasourceRoutes.create, {
      body: {
        name,
        engine: "postgres",
        settings: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
          tls: "disable",
        },
        timeZone: null,
        // Off: what a test asks reaches the engine.
        cacheTtlSeconds: null,
        access: "none",
        profiling: false,
      },
    })
  ).id;
}
