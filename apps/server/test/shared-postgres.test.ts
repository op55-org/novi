import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { datasourceRoutes, healthRoutes, runRoutes } from "@novi/core";
import { eq, SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it } from "vitest";
import type { NoviApp } from "../src/app.ts";
import { type Database, rowsOf } from "../src/db/database.ts";
import { DATABASE_LIMITS } from "../src/db/limits.ts";
import { executionWaiters, servers, sourceShares } from "../src/db/schema.ts";
import { SHARES_LOCK_SPACE, SHARES_LOCK_TIMEOUT_MS } from "../src/pipeline/shares.ts";
import {
  type Cluster,
  type ClusterServer,
  ON_POSTGRES,
  POSTGRES_URL,
  startCluster,
} from "./support/cluster.ts";
import { opening, run, sleep, waitFor } from "./support/cluster-runs.ts";
import { TestClient } from "./support/server.ts";

/**
 * What only a PostgreSQL server shows: each server with pools of its own,
 * `LISTEN` on a connection of its own, and sessions the database itself
 * ends. Run on the PostgreSQL server of the run (`support/cluster.ts`);
 * skipped, saying how to get one, where there is none.
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

/**
 * Holds every connection of `server`'s pool (four in the cluster) in a
 * statement for `seconds`. Resolves once the database runs all four, with
 * what resolves when they are given back.
 */
async function holdPool(
  on: Cluster,
  server: number,
  seconds: number,
): Promise<{ released: Promise<unknown> }> {
  const db = on.servers[server]?.database.db;
  const name = on.servers[server]?.name;
  if (!db || !name) throw new Error("No such server.");
  const released = Promise.all(
    Array.from({ length: 4 }, () =>
      db.transaction((tx) => tx.execute(sql`select pg_sleep(${seconds})`)).catch(() => null),
    ),
  );
  await waitFor(async () => {
    const rows = rowsOf(
      await on.db.execute(
        sql`select count(*)::int as n from pg_stat_activity
            where application_name = ${name} and query like 'select pg_sleep%'`,
      ),
    );
    return Number(rows[0]?.n) === 4;
  });
  return { released };
}

/** How many servers have a current row, by the database's clock. */
async function live(on: Cluster): Promise<number> {
  const rows = rowsOf(
    await on.db.execute(sql`select count(*)::int as n from servers where expires_at > now()`),
  );
  return Number(rows[0]?.n ?? 0);
}

describe.skipIf(POSTGRES_URL === null)(ON_POSTGRES, () => {
  it("outlives the database ending a server's idle and listening connections", {
    timeout: 60_000,
  }, async () => {
    cluster = await startCluster({
      database: "postgres",
      servers: 2,
      statementLimit: 2,
      delayMs: 20,
      timing: { heartbeatMs: 200, leaseMs: 3_000, pollMs: 200, fastPollMs: 50 },
    });
    const on = cluster;
    expect((await run(on, 0, "analyst", on.native("select 1 as n"))).error).toBeNull();
    const name = on.servers[0]?.name as string;
    // The database ends every connection of server 0 that is not in a statement: its
    // pool's idle ones, its heartbeat's, and the one it listens on.
    await on.db.execute(
      sql`select pg_terminate_backend(pid) from pg_stat_activity
          where datname = current_database() and application_name like ${`${name}%`}
          and state <> 'active' and pid <> pg_backend_pid()`,
    );
    await sleep(1_500);
    expect(await live(on)).toBe(2);
    expect(on.servers[0]?.novi.services.membership?.current).toBe(true);
    // It runs, and hears the other server's signals again.
    expect((await run(on, 0, "analyst", on.native("select 2 as n"))).error).toBeNull();
    const listening = await on.db.execute(
      sql`select count(*)::int as n from pg_stat_activity
          where datname = current_database() and application_name = ${`${name}-listen`}`,
    );
    expect(Number(rowsOf(listening)[0]?.n)).toBe(1);
    const shared = await Promise.all([
      run(on, 0, "analyst", on.native("select 'shared' as n")),
      run(on, 1, "analyst", on.native("select 'shared' as n")),
    ]);
    for (const answer of shared) expect(answer.error).toBeNull();
  });

  it("outlives the database ending a connection in the middle of a transaction", {
    timeout: 60_000,
  }, async () => {
    cluster = await startCluster({
      database: "postgres",
      servers: 1,
      statementLimit: 2,
      delayMs: 10,
      timing: { heartbeatMs: 200, leaseMs: 5_000, pollMs: 100, fastPollMs: 50 },
    });
    const on = cluster;
    const server = on.servers[0];
    // A transaction of the server's pool waits between two statements, as one of a suspended
    // server does, and the database ends its session meanwhile.
    const ended = opening();
    const database: Database | undefined = server?.database.db;
    if (!database) throw new Error("The cluster has no server.");
    const transaction = database.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      await ended.promise;
      await tx.execute(sql`select 2`);
    });
    const outcome = transaction.then(
      () => "committed",
      () => "failed",
    );
    await waitFor(async () => {
      const killed = rowsOf(
        await on.db.execute(
          sql`select pg_terminate_backend(pid) as done from pg_stat_activity
              where datname = current_database() and application_name = ${server?.name as string}
                and state = 'idle in transaction'`,
        ),
      );
      return killed.length === 1;
    });
    await sleep(300);
    ended.open();
    // The transaction fails; the process goes on, and serves.
    expect(await outcome).toBe("failed");
    expect((await run(on, 0, "analyst", on.native("select 'after' as n"))).error).toBeNull();
    expect(
      server?.logs.lines.some(
        (line) =>
          line.msg ===
          "A connection to the application database was lost. What ran on it failed; another is opened when one is needed.",
      ),
    ).toBe(true);
  });

  it("changes a source's cache lifetime while a write replaces one of its entries", {
    timeout: 60_000,
  }, async () => {
    const { on, server, query, held, change, cachedEntries } =
      await lifetimeAgainstAWrite("before its insert");
    // The entry is there first, so the write replaces it.
    expect((await run(on, 0, "analyst", query)).error).toBeNull();
    const write = held.start();
    let changed: Awaited<ReturnType<typeof change>> | undefined;
    try {
      await held.reached;
      // An administrator changes the source's cache lifetime meanwhile, and waits for the write.
      const changing = change();
      await waitFor(async () => (await lockWaiters(on, server)) >= 1, 60_000);
      held.release();
      // Neither waits for the other for good: both are done, and the change removed the entry.
      expect((await write).error).toBeNull();
      changed = await changing;
    } finally {
      held.end();
    }
    expect(changed?.status).toBe(200);
    expect(held.deadlocks()).toBe(0);
    expect(
      server.logs.lines.filter(
        (line) => line.level === "error" || String(line.msg).includes("stored"),
      ),
    ).toEqual([]);
    expect(await cachedEntries()).toBe(0);
  });

  it("keeps no result a write made under the old lifetime, though it commits after the change began", {
    timeout: 60_000,
  }, async () => {
    const { on, server, held, change, cachedEntries } =
      await lifetimeAgainstAWrite("after its insert");
    // The first entry of its statement: written under the lifetime of 600 seconds, not committed.
    const write = held.start();
    let changed: Awaited<ReturnType<typeof change>> | undefined;
    try {
      await held.reached;
      const changing = change();
      let settled = false;
      void changing.finally(() => {
        settled = true;
      });
      // The change either waits for the write, or is done before it commits.
      await waitFor(async () => settled || (await lockWaiters(on, server)) >= 1, 60_000);
      held.release();
      expect((await write).error).toBeNull();
      changed = await changing;
    } finally {
      held.end();
    }
    expect(changed?.status).toBe(200);
    expect(held.deadlocks()).toBe(0);
    // Nothing is kept under the lifetime the change ended: the write's entry went with it.
    expect(await cachedEntries()).toBe(0);
  });

  it("waits out a server frozen inside a rebalance until the database ends its session", {
    timeout: 60_000,
  }, async () => {
    // A lease shorter than the freeze: the claim of a statement running meanwhile is renewed
    // only because a round waiting for the frozen lock gives up after a while.
    const timing = { heartbeatMs: 200, leaseMs: 4_000, pollMs: 200, fastPollMs: 50 };
    expect(timing.leaseMs).toBeLessThan(DATABASE_LIMITS.idleInTransactionMs);
    expect(timing.leaseMs).toBeGreaterThan(SHARES_LOCK_TIMEOUT_MS + 3 * timing.heartbeatMs);
    cluster = await startCluster({
      database: "postgres",
      servers: 2,
      statementLimit: 2,
      delayMs: 20,
      timing,
      runLimits: { perUser: 50, queueWaitMs: 30_000 },
    });
    const on = cluster;
    // Server 0 runs a statement through the freeze, and server 1 waits on it.
    const gate = opening();
    on.source.hold = (text) => (text.includes("'through'") ? gate.promise : null);
    const through = on.native("select 'through' as n");
    const first = run(on, 0, "analyst", through);
    await waitFor(() => on.source.running === 1);
    const second = run(on, 1, "analyst", through);
    await waitFor(async () => (await on.db.select().from(executionWaiters)).length === 1);
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./support/frozen-lock-holder.ts", import.meta.url)),
        on.url as string,
        on.datasourceId,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("LOCKED")) resolve();
        });
        child.on("exit", () => reject(new Error("The lock holder ended before it held the lock.")));
      });
      child.kill("SIGSTOP");
      const frozenAt = Date.now();
      // Server 0 wants a place it does not hold: its rebalance cannot have the lock.
      const waiting = run(on, 0, "analyst", on.native("select 'after the freeze' as n"));
      const samples: number[] = [];
      while (Date.now() - frozenAt < DATABASE_LIMITS.idleInTransactionMs - 500) {
        samples.push(await live(on));
        await sleep(250);
      }
      // Both servers stayed up meanwhile, and nothing ran on a place nobody could divide.
      expect(Math.min(...samples)).toBe(2);
      expect(on.source.running).toBe(1);
      // The database ends the frozen session, and the lock with it.
      const answer = await waiting;
      const waited = Date.now() - frozenAt;
      expect(answer.error).toBeNull();
      expect(waited).toBeLessThan(
        DATABASE_LIMITS.idleInTransactionMs + SHARES_LOCK_TIMEOUT_MS + 3_000,
      );
      console.info(
        `A server frozen holding a source's lock: the others stayed current, and a run waiting for a place there got it ${waited} ms after the freeze (the database ends an idle transaction after ${DATABASE_LIMITS.idleInTransactionMs} ms).`,
      );
      await waitFor(async () => (await live(on)) === 2);
      // Server 0 kept its claim through the freeze: the statement ran once, for both.
      gate.open();
      for (const answer of await Promise.all([first, second])) expect(answer.error).toBeNull();
      expect(on.source.received.filter((s) => s.text.includes("'through'"))).toHaveLength(1);
    } finally {
      gate.open();
      child.kill("SIGKILL");
    }
  });

  it("divides places by what is committed, on a database whose default isolation is repeatable read", {
    timeout: 60_000,
  }, async () => {
    cluster = await startCluster({
      database: "postgres",
      defaultIsolation: "repeatable read",
      servers: 2,
      statementLimit: 1,
      delayMs: 10,
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 100, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 30_000 },
    });
    const on = cluster;
    // The database's default, which a server's sessions set aside for their own.
    const set = rowsOf(
      await on.db.execute(
        sql`select array_to_string(setconfig, ',') as config from pg_db_role_setting
            where setdatabase = (select oid from pg_database where datname = current_database())`,
      ),
    );
    expect(String(set[0]?.config)).toContain("default_transaction_isolation=repeatable read");
    const isolation = rowsOf(
      await on.servers[0]?.database.db.execute(sql`show default_transaction_isolation`),
    );
    expect(isolation[0]?.default_transaction_isolation).toBe("read committed");
    const gate = opening();
    on.source.hold = () => gate.promise;
    // The test holds the source's lock, so both servers' rounds for the one place queue
    // behind it, each having begun its transaction; then it lets go.
    const letGo = opening();
    let locked = () => {};
    const holding = on.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${SHARES_LOCK_SPACE}, hashtext(${on.datasourceId}))`,
      );
      locked();
      await letGo.promise;
    });
    await new Promise<void>((resolve) => {
      locked = resolve;
    });
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    const b = run(on, 1, "analyst", on.native("select 'b' as n"));
    let held = 0;
    try {
      await waitFor(async () => {
        const waiting = rowsOf(
          await on.db.execute(
            sql`select count(*)::int as n from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
                  and query like '%pg_advisory_xact_lock%'`,
          ),
        );
        return Number(waiting[0]?.n) === 2;
      }, 60_000);
      letGo.open();
      await holding;
      // One round takes the place; the other, after it, reads that it is taken. Once both
      // rows are written, what they say the servers hold is within the limit.
      const rows = async () =>
        on.db
          .select({ held: sourceShares.held })
          .from(sourceShares)
          .where(eq(sourceShares.datasourceId, on.datasourceId));
      await waitFor(async () => (await rows()).length === 2);
      held = (await rows()).reduce((sum, row) => sum + row.held, 0);
      gate.open();
      for (const answer of await Promise.all([a, b])) expect(answer.error).toBeNull();
    } finally {
      letGo.open();
      gate.open();
    }
    expect(held).toBe(1);
    expect(on.source.peak).toBe(1);
  });

  it("gives up what a server holds while its pool cannot serve, and takes it again after", {
    timeout: 90_000,
  }, async () => {
    const timing = { heartbeatMs: 200, leaseMs: 2_000, pollMs: 100, fastPollMs: 50 };
    cluster = await startCluster({
      database: "postgres",
      servers: 2,
      statementLimit: 1,
      delayMs: 10,
      timing,
      runLimits: { perUser: 50, queueWaitMs: 60_000 },
    });
    const on = cluster;
    const gate = opening();
    on.source.hold = (text) => (text.includes("'a'") ? gate.promise : null);
    // Server 0 runs 'a' on the only place.
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    await waitFor(() => on.source.running === 1);
    const membership = on.servers[0]?.novi.services.membership;
    try {
      const heldFrom = Date.now();
      const held = await holdPool(on, 0, 20);
      // It cannot serve: not ready, within the bound readiness waits (asked as a load balancer
      // asks, without a session).
      const ready = await new TestClient(on.servers[0]?.novi as NoviApp).call(
        healthRoutes.ready,
        {},
      );
      expect(ready.status).toBe(503);
      // Within about a lease it gives up its places: server 1's run gets the place.
      const c = run(on, 1, "analyst", on.native("select 'c' as n"));
      await waitFor(() => on.source.received.some((s) => s.text.includes("'c'")), 20_000);
      const tookMs = Date.now() - heldFrom;
      console.info(
        `A server whose pool was held: another server's run had its place ${tookMs} ms later (a lease is ${timing.leaseMs} ms).`,
      );
      expect(membership?.current).toBe(false);
      expect((await c).error).toBeNull();
      // It says why, as an operator can act on it.
      expect(
        on.servers[0]?.logs.lines.some((line) =>
          String(line.msg).startsWith(
            "This server's connections to the application database answered nothing for",
          ),
        ),
      ).toBe(true);
      // A run asked of it meanwhile is told to try again, not that the server failed.
      const asked = await on
        .client(0, "analyst")
        .call(runRoutes.adHoc, { body: { query: on.native("select 'b' as n") } });
      expect(Date.now() - heldFrom).toBeLessThan(20_000);
      expect(asked.status).toBe(503);
      expect(asked.body).toMatchObject({
        error: { code: "unavailable", message: expect.stringContaining("Try again") },
      });
      await held.released;
      // Its pool answers again: it rejoins, is ready, and its run ends.
      await waitFor(() => membership?.current === true, 20_000);
      expect(on.servers[0]?.logs.lines.map((line) => line.msg)).toContain(
        "This server's connections to the application database answer again; it joined the other servers again.",
      );
      expect((await on.client(0, "admin").call(healthRoutes.ready, {})).status).toBe(200);
      gate.open();
      expect((await a).error).toBeNull();
    } finally {
      gate.open();
    }
  });

  it("keeps a server current while its pool is busy, by a heartbeat on a connection of its own", {
    timeout: 60_000,
  }, async () => {
    cluster = await startCluster({
      database: "postgres",
      servers: 2,
      statementLimit: 2,
      delayMs: 10,
      timing: { heartbeatMs: 200, leaseMs: 5_000, pollMs: 100, fastPollMs: 50 },
    });
    const on = cluster;
    const id = on.servers[0]?.novi.services.membership?.id as string;
    const seen = async () =>
      (
        await on.db.select({ at: servers.seenAt }).from(servers).where(eq(servers.id, id))
      )[0]?.at.getTime() ?? 0;
    // Its pool is busy for two seconds, less than a lease.
    const held = await holdPool(on, 0, 2);
    await sleep(300);
    const early = await seen();
    await sleep(1_200);
    const late = await seen();
    await held.released;
    // Its heartbeat renewed its row meanwhile, and it stayed current.
    expect(late).toBeGreaterThan(early);
    expect(on.servers[0]?.novi.services.membership?.current).toBe(true);
  });
});

/** Statements of `server`'s connections waiting for a lock. */
async function lockWaiters(on: Cluster, server: ClusterServer): Promise<number> {
  const waiting = rowsOf(
    await on.db.execute(
      sql`select count(*)::int as n from pg_stat_activity
          where datname = current_database() and application_name = ${server.name}
            and wait_event_type = 'Lock'`,
    ),
  );
  return Number(waiting[0]?.n);
}

/**
 * One server whose source keeps results for 600 seconds, a write of a
 * result held `at` a point of its transaction, and a change of the
 * source's lifetime to 300 seconds by an administrator. Every try of a
 * transaction the database gives up in a deadlock is counted before
 * `transaction` runs it again: a retry would hide one from the outcome.
 */
async function lifetimeAgainstAWrite(at: "before its insert" | "after its insert") {
  cluster = await startCluster({
    database: "postgres",
    servers: 1,
    statementLimit: 2,
    delayMs: 10,
    cacheTtlSeconds: 600,
  });
  const on = cluster;
  const server = on.servers[0] as ClusterServer;
  const query = on.native("select 'kept' as n");
  const reached = opening();
  const gate = opening();
  let holding = false;
  let deadlocks = 0;
  type Work = (tx: unknown) => Promise<unknown>;
  const db = server.database.db as unknown as {
    transaction: (work: Work, ...rest: unknown[]) => Promise<unknown>;
  };
  const original = db.transaction;
  const dialect = new PgDialect();
  const inserts = (statement: unknown) =>
    statement instanceof SQL &&
    dialect.sqlToQuery(statement).sql.startsWith('insert into "stored_results"');
  db.transaction = (work: Work, ...rest: unknown[]) =>
    original
      .call(
        db,
        (tx: unknown) =>
          work(
            new Proxy(tx as object, {
              get(target, property, receiver) {
                const value = Reflect.get(target, property, receiver);
                if (property !== "execute" || typeof value !== "function") {
                  return typeof value === "function" ? value.bind(target) : value;
                }
                return async (statement: unknown) => {
                  if (!holding || !inserts(statement)) return value.call(target, statement);
                  if (at === "before its insert") {
                    reached.open();
                    await gate.promise;
                    return value.call(target, statement);
                  }
                  const result = await value.call(target, statement);
                  reached.open();
                  await gate.promise;
                  return result;
                };
              },
            }),
          ),
        ...rest,
      )
      .catch((error: unknown) => {
        if (sqlStateOf(error) === "40P01") deadlocks++;
        throw error;
      });
  const admin = on.client(0, "admin");
  return {
    on,
    server,
    query,
    held: {
      /** Runs `query` fresh, its write held at the point. */
      start() {
        holding = true;
        return run(on, 0, "analyst", query, true);
      },
      reached: reached.promise,
      release: () => gate.open(),
      /** Lets every write go, and holds none from now on. */
      end() {
        gate.open();
        holding = false;
        db.transaction = original;
      },
      deadlocks: () => deadlocks,
    },
    async change() {
      const { revision } = await admin.ok(datasourceRoutes.get, {
        params: { id: on.datasourceId },
      });
      return admin.call(datasourceRoutes.update, {
        params: { id: on.datasourceId },
        body: { cacheTtlSeconds: 300, revision },
      });
    },
    async cachedEntries() {
      const [left] = rowsOf(
        await on.db.execute(
          sql`select count(*)::int as n from stored_results where kind = 'cache'`,
        ),
      );
      return Number(left?.n);
    },
  };
}

/** The SQLSTATE of an error or of what it wraps (Drizzle wraps the driver's in `cause`). */
function sqlStateOf(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (typeof current !== "object") return undefined;
    if ("code" in current && typeof current.code === "string") return current.code;
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}
