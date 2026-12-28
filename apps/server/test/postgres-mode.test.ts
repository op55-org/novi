import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  authRoutes,
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  healthRoutes,
  newId,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
  settingsRoutes,
} from "@novi/core";
import { postgres } from "@novi/sql";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, type NoviApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { type DatabaseHandle, openPostgresDatabase, rowsOf } from "../src/db/database.ts";
import type { Signals } from "../src/db/signals.ts";
import { ensureSetupLink } from "../src/identity/accounts.ts";
import type { CachedResult, StoredEntry } from "../src/pipeline/cache.ts";
import { DatabaseResultStore } from "../src/pipeline/store.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createPasswordHasher } from "../src/platform/passwords.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { countingState, createCountingDriver } from "./support/counting-driver.ts";
import { createFakeDriver, fakeState, permissiveContext } from "./support/fake-driver.ts";
import { manualClock, ORIGIN, TEST_KEY, TestClient } from "./support/server.ts";
import { listedTables } from "./support/tables.ts";

/**
 * PostgreSQL mode's code path, over the wire protocol: the `pg` pool, the
 * node-postgres migrator under its advisory lock, and Drizzle's
 * node-postgres mapping of times and JSON. PGlite serves the protocol here
 * (one backend behind a multiplexer), so this cannot show what two real
 * sessions do at once: advisory lock exclusion and `SKIP LOCKED` between
 * servers need a PostgreSQL server.
 *
 * The pool has one connection, so a service that reads outside its own
 * transaction while holding it would hang here rather than pass.
 *
 * The server shares its query work as servers on one database do: its row
 * in `servers`, its part of each source's limit, its claims, and results
 * kept in the database as sealed chunks (`bytea` through `pg`). Several
 * servers at once are tested in `shared-runs.test.ts`.
 */

let pglite: PGlite;
let socket: PGLiteSocketServer;
let database: DatabaseHandle;
let signals: Signals;
let novi: NoviApp;
const counting = countingState(10);
const fake = fakeState([
  {
    schema: "public",
    name: "orders",
    columns: [
      { name: "id", baseType: "integer", primaryKey: true },
      { name: "created_at", baseType: "datetime", temporalStorage: "instant" },
    ],
  },
]);

beforeAll(async () => {
  pglite = await PGlite.create();
  // One connection for the pool, one for listening.
  socket = new PGLiteSocketServer({ db: pglite, port: 0, host: "127.0.0.1", maxConnections: 2 });
  await socket.start();
  const address = socket.getServerConn();
  database = await openPostgresDatabase(`postgres://postgres@${address}/postgres`, { poolSize: 1 });
  await database.migrate();
  await database.migrate();
  const config = loadConfig({
    NOVI_SITE_URL: ORIGIN,
    NOVI_DATABASE_URL: `postgres://postgres@${address}/postgres`,
    NOVI_SECRET_KEY: TEST_KEY.toString("base64"),
  });
  fake.password = "pw";
  const logger = memoryLogger();
  signals = database.signals(logger);
  novi = createApp({
    config,
    db: database.db,
    ready: database.ready,
    engines: [
      { driver: createFakeDriver(fake), dialect: postgres },
      { driver: createCountingDriver(counting), dialect: postgres },
    ],
    connectContext: permissiveContext,
    logger,
    secrets: createSecretBox([TEST_KEY]),
    clock: manualClock(),
    passwords: createPasswordHasher({ cost: { ln: 4, r: 8, p: 1 } }),
    validateResponses: true,
    signals,
    cluster: { timing: { heartbeatMs: 100, leaseMs: 2_000 } },
  });
  await novi.start();
});

afterAll(async () => {
  await novi?.close();
  await signals?.close();
  await database?.close();
  await socket?.stop();
  await pglite?.close();
});

describe("PostgreSQL mode", () => {
  it("is in PostgreSQL mode, migrated, and ready", async () => {
    expect(database.mode).toBe("postgres");
    expect(await database.ready()).toEqual({ ok: true });
    const client = new TestClient(novi);
    expect(await client.ok(healthRoutes.ready, {})).toEqual({ status: "ready" });
  });

  it("serves the main flows through the pg driver", async () => {
    const link = await ensureSetupLink(novi.services);
    const token = link!.split("#token=")[1]!;
    const admin = new TestClient(novi);
    const me = await admin.ok(authRoutes.setup, {
      body: {
        token,
        email: "admin@example.com",
        name: "Ada",
        password: "correct horse",
        siteName: "Acme",
      },
    });
    expect(me.isAdmin).toBe(true);
    expect(me.user.lastSignInAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(await admin.ok(settingsRoutes.get, {})).toMatchObject({ siteName: "Acme" });

    const source = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Shop",
        engine: "fake",
        settings: { host: "h", database: "d", password: "pw" },
        access: "query",
      },
    });
    await novi.services.jobs.runDue();
    const tables = await listedTables(admin, source.id);
    expect(tables.map((table) => table.name)).toEqual(["orders"]);
    expect(fake.connects.at(-1)?.config.password).toBe("pw");

    const collection = await admin.ok(collectionRoutes.create, {
      body: { name: "Reports", parentId: ROOT_COLLECTION_ID },
    });
    const question = await admin.ok(questionRoutes.create, {
      body: {
        name: "Orders",
        collectionId: collection.id,
        query: {
          type: "structured",
          version: 1,
          datasourceId: source.id,
          source: { type: "table", schema: "public", table: "orders" },
          stages: [{}],
        },
      },
    });
    const updated = await admin.ok(questionRoutes.update, {
      params: { id: question.id },
      body: { revision: 1, name: "All orders" },
    });
    expect(updated.revision).toBe(2);
    await admin.fails(
      questionRoutes.update,
      { params: { id: question.id }, body: { revision: 1, name: "x" } },
      "conflict",
    );

    const dashboard = await admin.ok(dashboardRoutes.create, {
      body: { name: "Board", collectionId: collection.id },
    });
    const saved = await admin.ok(dashboardRoutes.save, {
      params: { id: dashboard.id },
      body: {
        revision: 1,
        name: "Board",
        description: null,
        parameters: [],
        tabs: [],
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: question.id,
            x: 0,
            y: 0,
            w: 12,
            h: 6,
          },
        ],
      },
    });
    expect(saved.cards[0]).toMatchObject({ question: { available: true, name: "All orders" } });

    await admin.ok(authRoutes.signOut, {});
    await admin.fails(collectionRoutes.tree, {}, "unauthenticated");
  });

  it("shares its query work through the database", async () => {
    const count = async (table: string) =>
      Number(
        rowsOf(await database.db.execute(sql.raw(`select count(*)::int as n from ${table}`)))[0]?.n,
      );
    expect(await count("servers")).toBe(1);
    const admin = new TestClient(novi);
    // Signed in again: the test before signed the administrator out.
    await admin.ok(authRoutes.signIn, {
      body: { email: "admin@example.com", password: "correct horse" },
    });
    const source = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Warehouse",
        engine: "counting",
        settings: { host: "warehouse" },
        access: "query",
        profiling: false,
        statementLimit: 3,
        cacheTtlSeconds: 600,
      },
    });
    expect(source).toMatchObject({
      statementLimit: 3,
      defaultStatementLimit: 16,
      cacheTtlSeconds: 600,
    });
    const query = {
      type: "native" as const,
      version: 1 as const,
      datasourceId: source.id,
      text: "select 'kept' as n",
      tags: [],
    };
    const run = async () => {
      const response = await admin.call(runRoutes.adHoc, { body: { query } });
      return String(response.body);
    };
    expect(await run()).toContain('"fromCache":false');
    expect(await run()).not.toContain('"fromCache":false');
    expect(counting.received).toHaveLength(1);
    expect(await count("stored_results")).toBe(1);
    expect(await count("stored_result_chunks")).toBe(1);
    // The source's statement was claimed once, and its claim ended with the kept result.
    const claims = rowsOf(
      await database.db.execute(
        sql`select status, entry_id from shared_executions where datasource_id = ${source.id}`,
      ),
    );
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ status: "done" });
    expect(await count("source_shares")).toBeLessThanOrEqual(1);
    // What one server stored, another reads, through `pg` (bytea) and the secret box.
    const reader = new DatabaseResultStore({
      db: database.db,
      secrets: createSecretBox([TEST_KEY]),
      logger: memoryLogger(),
      clock: novi.services.clock,
      maxBytes: 64 * 1024 * 1024,
      codecBytes: 64 * 1024 * 1024,
    });
    const holding = (data: (number | null)[]) =>
      ({
        collected: {
          columns: [
            {
              name: "n",
              databaseType: "float8",
              baseType: "float" as const,
              encoding: "f64" as const,
              data,
            },
          ],
          rowCount: data.length,
          truncated: false,
          bytes: 16,
        },
        durationMs: 3,
        computedAt: novi.services.clock.now().getTime(),
      }) as CachedResult;
    const result = holding([1.5, -0.25, null]);
    const [versions] = rowsOf(
      await database.db.execute(
        sql`select settings_version, metadata_generation from data_sources where id = ${source.id}`,
      ),
    );
    const meta = {
      datasourceId: source.id,
      settingsVersion: Number(versions?.settings_version),
      metadataGeneration: Number(versions?.metadata_generation),
      expiresAt: novi.services.clock.now().getTime() + 60_000,
      spread: 1,
      kind: "cache" as const,
    };
    const written = await reader.write("a key", result, meta);
    expect(written).not.toBeNull();
    const found = await reader.find("a key", novi.services.clock.now().getTime());
    expect(found?.id).toBe(written?.id);
    expect(await reader.read(found as StoredEntry)).toEqual(result);
    // One that holds a number no result may is a miss, and is not kept for the next reader.
    await reader.write("another key", holding([1.5, Number.NaN, null]), meta);
    const refused = await reader.find("another key", novi.services.clock.now().getTime());
    expect(await reader.read(refused as StoredEntry)).toBeNull();
    expect(await reader.find("another key", novi.services.clock.now().getTime())).toBeNull();
    // Nothing stored tells the statement or its values.
    const stored = rowsOf(await database.db.execute(sql`select key from stored_results`));
    expect(JSON.stringify(stored)).not.toContain("kept");
  });
});
