import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { healthRoutes, runRoutes } from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { NoviApp } from "../src/app.ts";
import { rowsOf } from "../src/db/database.ts";
import { DATABASE_LIMITS } from "../src/db/limits.ts";
import { servers } from "../src/db/schema.ts";
import { SHARES_LOCK_TIMEOUT_MS } from "../src/pipeline/shares.ts";
import { type Cluster, ON_POSTGRES, POSTGRES_URL, startCluster } from "./support/cluster.ts";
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

  it("waits out a server frozen inside a rebalance until the database ends its session", {
    timeout: 60_000,
  }, async () => {
    cluster = await startCluster({
      database: "postgres",
      servers: 2,
      statementLimit: 2,
      delayMs: 20,
      timing: { heartbeatMs: 200, leaseMs: 3_000, pollMs: 200, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 30_000 },
    });
    const on = cluster;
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
      expect(on.source.running).toBe(0);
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
    } finally {
      child.kill("SIGKILL");
    }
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
