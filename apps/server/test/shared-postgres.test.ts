import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { DATABASE_LIMITS } from "../src/db/limits.ts";
import { SHARES_LOCK_TIMEOUT_MS } from "../src/pipeline/shares.ts";
import { type Cluster, POSTGRES_URL, startCluster } from "./support/cluster.ts";
import { run, sleep, waitFor } from "./support/cluster-runs.ts";

/**
 * What only a PostgreSQL server shows: each server with pools of its own,
 * `LISTEN` on a connection of its own, and sessions the database itself
 * ends. Skipped unless `NOVI_TEST_POSTGRES_URL` names a server the tests
 * may create databases on.
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

const TITLE =
  POSTGRES_URL === null
    ? "on a PostgreSQL server (skipped: set NOVI_TEST_POSTGRES_URL to run)"
    : "on a PostgreSQL server";

/** How many servers have a current row, by the database's clock. */
async function live(on: Cluster): Promise<number> {
  const rows = rowsOf(
    await on.db.execute(sql`select count(*)::int as n from servers where expires_at > now()`),
  );
  return Number(rows[0]?.n ?? 0);
}

describe.skipIf(POSTGRES_URL === null)(TITLE, () => {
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
});
