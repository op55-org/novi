import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnectContext } from "@novi/connectors";
import { authRoutes, DEFAULT_CACHE_TTL_SECONDS, datasourceRoutes, searchRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { ensureSampleDatasource } from "../src/datasources/sample.ts";
import type { DatabaseHandle } from "../src/db/database.ts";
import { settings, tables } from "../src/db/schema.ts";
import { builtinEngines } from "../src/engines.ts";
import { ensureSetupLink } from "../src/identity/accounts.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createPasswordHasher } from "../src/platform/passwords.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { testDatabase } from "./support/embedded.ts";
import { ORIGIN, TEST_KEY, TestClient } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

/** A server with the real drivers and the real file rules, over a data directory of its own. */
async function realServer(dataDir: string, shared?: DatabaseHandle) {
  const database = shared ?? (await testDatabase());
  const config = loadConfig({
    NOVI_SITE_URL: ORIGIN,
    NOVI_SECRET_KEY: TEST_KEY.toString("base64"),
    NOVI_DATA_DIR: dataDir,
  });
  const novi = createApp({
    config,
    db: database.db,
    ready: database.ready,
    engines: builtinEngines(),
    connectContext: ({ sourceTimeZone, session, languages }) =>
      createConnectContext({
        fileRoots: [config.filesDir, ...config.fileRoots],
        deniedDirectories: [config.dataDir],
        sourceTimeZone,
        session,
        languages,
      }),
    logger: memoryLogger("debug"),
    secrets: createSecretBox([TEST_KEY]),
    passwords: createPasswordHasher({ cost: { ln: 4, r: 8, p: 1 } }),
    validateResponses: true,
    webDist: null,
  });
  return {
    novi,
    config,
    async admin() {
      const link = await ensureSetupLink(novi.services);
      const client = new TestClient(novi, { origin: config.site.origin });
      await client.ok(authRoutes.setup, {
        body: {
          token: link!.split("#token=")[1]!,
          email: "admin@example.com",
          name: "Ada Admin",
          password: "correct horse",
        },
      });
      return client;
    },
    async stop() {
      await novi.close();
      if (!shared) await database.close();
    },
  };
}

describe("the sample data source", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "novi-sample-"));
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  it("is added once to a new installation, synced, and never added again", async () => {
    const server = await realServer(dataDir);
    try {
      await ensureSampleDatasource(server.novi.services);
      const admin = await server.admin();

      const sources = await admin.ok(datasourceRoutes.list, {});
      expect(sources.datasources.map((source) => source.name)).toEqual(["Sample data"]);
      const sample = sources.datasources[0]!;
      expect(sample.engine).toBe("sqlite");
      const { cacheTtlSeconds } = await admin.ok(datasourceRoutes.get, {
        params: { id: sample.id },
      });
      expect(cacheTtlSeconds).toBe(DEFAULT_CACHE_TTL_SECONDS);
      // What its engine can run, from its dialect: the builder offers only these.
      expect(sample.functions).toContain("count");
      expect(sample.functions).not.toContain("median");
      expect(sample.functions).not.toContain("approx-distinct");
      // And what the engine that combines it with other sources can, which has a median.
      expect(sample.combines).toEqual(expect.arrayContaining(["count", "median"]));
      // Its one language, SQL, with how it writes strings, names, and comments, from its dialect:
      // the editor reads tags with it.
      expect(sample.languages).toEqual([
        {
          id: "sql",
          displayName: "SQL",
          syntax: builtinEngines().find((engine) => engine.driver.id === sample.engine)?.dialect
            ?.syntax,
          sql: true,
        },
      ]);

      // The sync it queued reads the real file through the real driver.
      await server.novi.services.jobs.runDue();
      const tables = await tablesWithFields(admin, sample.id);
      const names = tables.map((table) => table.name).sort();
      expect(names).toEqual([
        "customers",
        "order_items",
        "orders",
        "page_views",
        "products",
        "reviews",
      ]);
      const orders = tables.find((table) => table.name === "orders")!;
      expect(orders.displayName).toBe("Orders");
      expect(orders.fields.some((field) => field.foreignKey?.table === "customers")).toBe(true);

      // A second start changes nothing; a deleted sample stays deleted.
      await ensureSampleDatasource(server.novi.services);
      expect((await admin.ok(datasourceRoutes.list, {})).datasources).toHaveLength(1);
      await admin.ok(datasourceRoutes.delete, { params: { id: sample.id } });
      await ensureSampleDatasource(server.novi.services);
      expect((await admin.ok(datasourceRoutes.list, {})).datasources).toHaveLength(0);
    } finally {
      await server.stop();
    }
  });

  it("is all there is until something else is connected or uploaded, as Home says to administrators", async () => {
    const files = mkdtempSync(join(tmpdir(), "novi-sample-alone-"));
    const server = await realServer(files);
    const { db } = server.novi.services;
    try {
      await ensureSampleDatasource(server.novi.services);
      const admin = await server.admin();
      const offered = async () => (await admin.ok(searchRoutes.home, {})).connectData;
      expect(await offered()).toBe(true);

      // It is told by what was recorded, not by what it is called.
      const [sample] = (await admin.ok(datasourceRoutes.list, {})).datasources;
      const { revision } = await admin.ok(datasourceRoutes.get, { params: { id: sample!.id } });
      await admin.ok(datasourceRoutes.update, {
        params: { id: sample!.id },
        body: { revision, name: "Our shop" },
      });
      expect(await offered()).toBe(true);

      // A table someone uploaded is data of their own, wherever it is.
      await server.novi.services.jobs.runDue();
      const { id: userId } = (await admin.me()).user;
      const upload = (uploadedBy: string | null) =>
        db.update(tables).set({ uploadedBy }).where(eq(tables.name, "reviews"));
      await upload(userId);
      expect(await offered()).toBe(false);
      await upload(null);
      expect(await offered()).toBe(true);

      const second = join(server.config.filesDir, "second.sqlite");
      copyFileSync(join(server.config.filesDir, "sample.sqlite"), second);
      const other = await admin.ok(datasourceRoutes.create, {
        body: { name: "Second", engine: "sqlite", settings: { path: second }, access: "none" },
      });
      expect(await offered()).toBe(false);

      // With neither, there is nothing at all, and as much reason to connect something.
      for (const { id } of [other, sample!])
        await admin.ok(datasourceRoutes.delete, { params: { id } });
      expect(await offered()).toBe(true);
    } finally {
      await server.stop();
      rmSync(files, { recursive: true, force: true });
    }
  });

  it("is added once when servers sharing a database start at the same moment", async () => {
    const shared = mkdtempSync(join(tmpdir(), "novi-sample-shared-"));
    const database = await testDatabase();
    const first = await realServer(shared, database);
    const second = await realServer(shared, database);
    try {
      await Promise.all([
        ensureSampleDatasource(first.novi.services),
        ensureSampleDatasource(second.novi.services),
      ]);
      const admin = await first.admin();
      const sources = (await admin.ok(datasourceRoutes.list, {})).datasources;
      expect(sources.map((source) => source.name)).toEqual(["Sample data"]);

      // The server that added it stopped before recording the offer: the next start records it.
      await database.db.delete(settings);
      await ensureSampleDatasource(second.novi.services);
      expect((await admin.ok(datasourceRoutes.list, {})).datasources).toHaveLength(1);
      const offers = await database.db.select().from(settings);
      expect(offers.map((offer) => offer.value)).toEqual([{ datasourceId: sources[0]?.id }]);

      // Then a deleted sample stays deleted.
      await admin.ok(datasourceRoutes.delete, { params: { id: sources[0]!.id } });
      await ensureSampleDatasource(first.novi.services);
      expect((await admin.ok(datasourceRoutes.list, {})).datasources).toHaveLength(0);
    } finally {
      await first.stop();
      await second.stop();
      await database.close();
      rmSync(shared, { recursive: true, force: true });
    }
  });
});
