import type { Driver } from "@novi/connectors";
import { datasourceRoutes, NoviError } from "@novi/core";
import { postgres } from "@novi/sql";
import { eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createConnectionManager } from "../src/datasources/connections.ts";
import { testSettings } from "../src/datasources/datasources.ts";
import type { Database } from "../src/db/database.ts";
import { dataSources } from "../src/db/schema.ts";
import { createEngineRegistry } from "../src/engines.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { createFakeDriver, permissiveContext } from "./support/fake-driver.ts";
import { createTestServer, TEST_KEY, type TestClient, type TestServer } from "./support/server.ts";
import { settled, waitFor } from "./support/waiting.ts";

/**
 * Pools: one per generation of a source's settings, leased by every use. A
 * replaced pool keeps serving the runs that started on it and closes when
 * they end (or at a bound); no pool is ever left open behind a newer one.
 */

let server: TestServer;
let admin: TestClient;
let sourceId: string;

beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
  server.fake.password = "pw";
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Shop",
      engine: "fake",
      settings: { host: "h", database: "d", password: "pw" },
      access: "query",
    },
  });
  sourceId = source.id;
});
afterAll(() => server.stop());

/** Raises the source's settings version, as saving a new connection does. */
async function changeSettings(): Promise<void> {
  await server.services.db
    .update(dataSources)
    .set({ settingsVersion: sql`${dataSources.settingsVersion} + 1` })
    .where(eq(dataSources.id, sourceId));
}

/** A manager of its own over the test server's database, to count its pools from a clean start. */
function manager(retireAfterMs = 60_000, db: Database = server.services.db) {
  return createConnectionManager({
    db,
    secrets: createSecretBox([TEST_KEY]),
    engines: createEngineRegistry([{ driver: createFakeDriver(server.fake), dialect: postgres }]),
    connectContext: permissiveContext,
    logger: memoryLogger(),
    workRoot: null,
    retireAfterMs,
  });
}

describe("pools", () => {
  it("lets a run in flight finish on the pool it started on, which closes when it ends", async () => {
    const pools = manager();
    const before = { connects: server.fake.connects.length, closes: server.fake.closes };
    const running = await pools.lease(sourceId);
    await changeSettings();
    const next = await pools.lease(sourceId);
    expect(next.connection).not.toBe(running.connection);
    expect(server.fake.connects.length - before.connects).toBe(2);
    // The old pool waits for its run.
    expect(server.fake.closes - before.closes).toBe(0);
    running.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.fake.closes - before.closes).toBe(1);
    next.release();
    await pools.closeAll();
    expect(server.fake.closes - before.closes).toBe(2);
  });

  it("opens one pool per generation however many uses race, and closes every replaced one", async () => {
    const pools = manager();
    const before = { connects: server.fake.connects.length, closes: server.fake.closes };
    const first = await Promise.all(Array.from({ length: 8 }, () => pools.lease(sourceId)));
    const racing = Array.from({ length: 8 }, () => pools.lease(sourceId));
    await changeSettings();
    const second = await Promise.all([
      ...racing,
      ...Array.from({ length: 8 }, () => pools.lease(sourceId)),
    ]);
    const opened = server.fake.connects.length - before.connects;
    expect(opened).toBe(2);
    for (const lease of [...first, ...second]) lease.release();
    await pools.closeAll();
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.fake.closes - before.closes).toBe(opened);
  });

  it("never replaces a newer pool with one for settings read before it", async () => {
    const pools = manager();
    await changeSettings();
    const newer = await pools.lease(sourceId);
    const before = server.fake.connects.length;
    // A use that read the source before the change asks for the pool after it was opened.
    await server.services.db
      .update(dataSources)
      .set({ settingsVersion: sql`${dataSources.settingsVersion} - 1` })
      .where(eq(dataSources.id, sourceId));
    const stale = await pools.lease(sourceId);
    expect(stale.connection).toBe(newer.connection);
    expect(server.fake.connects.length).toBe(before);
    await changeSettings();
    newer.release();
    stale.release();
    await pools.closeAll();
  });

  it("keeps the pool a use opened for the new settings before the change's own notice came", async () => {
    const pools = manager();
    const old = await pools.lease(sourceId);
    // The change is committed, and a run leases before the one who made it says so.
    await changeSettings();
    const first = await pools.lease(sourceId);
    const before = { connects: server.fake.connects.length, closes: server.fake.closes };
    await pools.invalidate(sourceId);
    const second = await pools.lease(sourceId);
    // One pool for one generation of the settings: two would share its work folder.
    expect(second.connection).toBe(first.connection);
    expect(server.fake.connects.length).toBe(before.connects);
    for (const lease of [old, first, second]) lease.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.fake.closes - before.closes).toBe(1);
    await pools.closeAll();
  });

  it("opens no pool for a source deleted while a use was reading it", async () => {
    const doomed = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Doomed",
        engine: "fake",
        settings: { host: "h", database: "d", password: "pw" },
        access: "query",
      },
    });
    // The use's read of the source is answered, and held back from it until the delete is done.
    let read: Promise<unknown> = Promise.resolve();
    let answer = () => {};
    const held = new Proxy(server.services.db, {
      get(target, key, receiver) {
        if (key !== "select") return Reflect.get(target, key, receiver);
        return (...columns: Parameters<Database["select"]>) => ({
          from: (table: typeof dataSources) => ({
            where: (condition: SQL | undefined) => {
              read = target
                .select(...columns)
                .from(table)
                .where(condition)
                .then((rows) => rows);
              const gate = new Promise<void>((resolve) => {
                answer = resolve;
              });
              return read.then(async (rows) => {
                await gate;
                return rows;
              });
            },
          }),
        });
      },
    });
    const pools = manager(60_000, held);
    const before = server.fake.connects.length;
    const leasing = pools.lease(doomed.id);
    leasing.catch(() => {});
    await read;
    await server.services.db.delete(dataSources).where(eq(dataSources.id, doomed.id));
    await pools.forget(doomed.id);
    answer();
    await expect(leasing).rejects.toMatchObject({ code: "not-found" });
    expect(server.fake.connects.length).toBe(before);
    await pools.closeAll();
  });

  it("closes a replaced pool at the bound even if a use never ends", async () => {
    const pools = manager(50);
    const before = server.fake.closes;
    const stuck = await pools.lease(sourceId);
    await changeSettings();
    await pools.invalidate(sourceId);
    expect(server.fake.closes).toBe(before);
    await waitFor(() => server.fake.closes === before + 1, "the replaced pool is closed");
    stuck.release();
    await pools.closeAll();
  });

  it("does not keep a pool that failed to open", async () => {
    const pools = createConnectionManager({
      db: server.services.db,
      secrets: createSecretBox([TEST_KEY]),
      engines: createEngineRegistry([
        {
          driver: (() => {
            const base = createFakeDriver(server.fake);
            let failures = 1;
            return {
              ...base,
              async connect(config, context) {
                if (failures-- > 0) throw new NoviError("datasource-unavailable", "Not yet.");
                return base.connect(config, context);
              },
            };
          })(),
          dialect: postgres,
        },
      ]),
      connectContext: permissiveContext,
      logger: memoryLogger(),
      workRoot: null,
      retireAfterMs: 60_000,
    });
    await expect(pools.lease(sourceId)).rejects.toThrow("Not yet.");
    const lease = await pools.lease(sourceId);
    lease.release();
    await pools.closeAll();
  });
});

describe("trying a connection", () => {
  /** A driver whose connecting, or closing, takes as long as the test lets it. */
  function slowDriver(
    id: string,
    slow: "connect" | "close",
  ): Driver & { finish(): void; closed: () => number } {
    const base = createFakeDriver(server.fake, id);
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let closed = 0;
    return {
      ...base,
      async connect(config, context) {
        if (slow === "connect") await finished;
        const connection = await base.connect(config, context);
        return {
          ...connection,
          async close() {
            if (slow === "close") await finished;
            closed++;
          },
        };
      },
      finish,
      closed: () => closed,
    };
  }

  it("reports a connection that never finishes opening when the time limit passes, leaving nothing unhandled", async () => {
    const hanging = slowDriver("hanging", "connect");
    const local = await createTestServer({
      engines: [{ driver: hanging, dialect: postgres }],
    });
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listen);
    try {
      // It never opens: the time it is given ends the wait, when it is up and not before.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const timers = vi.spyOn(globalThis, "setTimeout");
      const tried = testSettings(
        local.services,
        { engine: "hanging", settings: { host: "h", database: "d", password: "pw" } },
        { timeoutMs: 50 },
      ).catch((error: unknown) => error);
      await waitFor(() => timers.mock.calls.some(([, ms]) => ms === 50), "the time it is given");
      await vi.advanceTimersByTimeAsync(49);
      expect(await settled(tried)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await tried).toMatchObject({ code: "datasource-unavailable" });
      timers.mockRestore();
      vi.useRealTimers();
      // It opens at last: it is closed then, by no one waiting.
      hanging.finish();
      await waitFor(() => hanging.closed() === 1, "the connection that opened late is closed");
      expect(unhandled).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      process.off("unhandledRejection", listen);
      await local.stop();
    }
  });

  it("answers without waiting for the connection to close", async () => {
    const lingering = slowDriver("lingering", "close");
    const local = await createTestServer({
      engines: [{ driver: lingering, dialect: postgres }],
    });
    try {
      const answer = await testSettings(local.services, {
        engine: "lingering",
        settings: { host: "h", database: "d", password: "pw" },
      });
      expect(answer).toEqual({ version: "Fake 1.0" });
      expect(lingering.closed()).toBe(0);
      lingering.finish();
    } finally {
      await local.stop();
    }
  });
});
