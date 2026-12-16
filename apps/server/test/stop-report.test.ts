import { describe, expect, it, vi } from "vitest";
import { POSTGRES_URL, startCluster } from "./support/cluster.ts";
import { opening } from "./support/cluster-runs.ts";
import { buildSampleWorld } from "./support/sample-world.ts";
import { createTestServer } from "./support/server.ts";

it("names a slow job once during application close without its payload", {
  timeout: 60_000,
}, async () => {
  const server = await createTestServer();
  const { db, jobs } = server.services;
  const started = opening();
  const release = opening();
  jobs.register("delayed-job", async () => {
    started.open();
    await release.promise;
  });
  const id = await jobs.enqueue(db, { kind: "delayed-job", payload: { private: "hidden-value" } });
  const work = jobs.runDue();
  await started.promise;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const closing = server.close();
  try {
    vi.advanceTimersByTime(12_000);
    const warnings = server.logs.lines.filter((line) => line.waitingFor);
    expect(warnings).toMatchObject([{ waitingFor: [`job delayed-job ${id}`] }]);
    expect(JSON.stringify(warnings)).not.toContain("hidden-value");
  } finally {
    release.open();
    vi.useRealTimers();
    await Promise.all([closing, work]);
    await server.database.close();
  }
});

it("names the data source pool still draining", { timeout: 60_000 }, async () => {
  const world = await buildSampleWorld();
  const { server, ids } = world;
  const here = opening();
  const release = opening();
  const lease = await server.services.connections.lease(ids.source);
  const close = lease.connection.close.bind(lease.connection);
  vi.spyOn(lease.connection, "close").mockImplementation(async () => {
    here.open();
    await release.promise;
    await close();
  });
  lease.release();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stopping = world.stop();
  try {
    await here.promise;
    vi.advanceTimersByTime(12_000);
    expect(server.logs.lines.filter((line) => line.waitingFor)).toMatchObject([
      { waitingFor: [expect.stringContaining(`data source ${ids.source} pool`)] },
    ]);
  } finally {
    vi.useRealTimers();
    release.open();
    await stopping;
    vi.restoreAllMocks();
  }
});

describe.skipIf(POSTGRES_URL === null)("a slow PostgreSQL stop", () => {
  it.each(["notification listener", "application pool", "heartbeat pool"] as const)(
    "names the %s until it closes",
    { timeout: 60_000 },
    async (part) => {
      const cluster = await startCluster({
        database: "postgres",
        servers: 1,
        statementLimit: 2,
        timing: { heartbeatMs: 30_000, leaseMs: 120_000 },
      });
      const server = cluster.servers[0];
      if (!server) throw new Error("Missing server");
      const here = opening();
      const release = opening();
      const entered = opening();
      const target = part === "heartbeat pool" ? server.database.heartbeat : server.database.db;
      const holding =
        part === "notification listener"
          ? null
          : target.transaction(async () => {
              entered.open();
              await release.promise;
            });
      if (holding) await entered.promise;
      const listen = server.signals.close.bind(server.signals);
      const close = server.database.close.bind(server.database);
      vi.spyOn(server.signals, "close").mockImplementation(async (...args) => {
        if (!holding) {
          here.open();
          await release.promise;
        }
        return listen(...args);
      });
      vi.spyOn(server.database, "close").mockImplementation(async (...args) => {
        const closing = close(...args);
        here.open();
        return closing;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const stopped = cluster.retire(0);
      try {
        await here.promise;
        // Let the other pool finish, before asking what remains.
        await new Promise((resolve) => setImmediate(resolve));
        vi.advanceTimersByTime(12_000);
        expect(server.logs.lines.filter((line) => line.waitingFor)).toMatchObject([
          { waitingFor: [`PostgreSQL ${part}`] },
        ]);
      } finally {
        vi.useRealTimers();
        release.open();
        await Promise.all([holding, stopped]);
        vi.restoreAllMocks();
        await cluster.stop();
      }
    },
  );
});
