import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  authRoutes,
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  healthRoutes,
  metadataRoutes,
  newId,
  questionRoutes,
  ROOT_COLLECTION_ID,
  settingsRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, type NoviApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createDriverRegistry } from "../src/datasources/driver-registry.ts";
import { type DatabaseHandle, openPostgresDatabase } from "../src/db/database.ts";
import { ensureSetupLink } from "../src/identity/accounts.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createPasswordHasher } from "../src/platform/passwords.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { createFakeDriver, fakeState, permissiveContext } from "./support/fake-driver.ts";
import { manualClock, ORIGIN, TEST_KEY, TestClient } from "./support/server.ts";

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
 */

let pglite: PGlite;
let socket: PGLiteSocketServer;
let database: DatabaseHandle;
let novi: NoviApp;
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
  socket = new PGLiteSocketServer({ db: pglite, port: 0, host: "127.0.0.1" });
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
  novi = createApp({
    config,
    db: database.db,
    ready: database.ready,
    drivers: createDriverRegistry([createFakeDriver(fake)]),
    connectContext: permissiveContext,
    logger: memoryLogger(),
    secrets: createSecretBox([TEST_KEY]),
    clock: manualClock(),
    passwords: createPasswordHasher({ cost: { ln: 4, r: 8, p: 1 } }),
    validateResponses: true,
  });
});

afterAll(async () => {
  await novi?.close();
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
    const { tables } = await admin.ok(metadataRoutes.tables, { params: { id: source.id } });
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
});
