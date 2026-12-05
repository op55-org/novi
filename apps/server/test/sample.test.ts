import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinDrivers, createConnectContext, createDriverRegistry } from "@novi/connectors";
import { authRoutes, datasourceRoutes, metadataRoutes } from "@novi/core";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { ensureSampleDatasource } from "../src/datasources/sample.ts";
import { openEmbeddedDatabase } from "../src/db/database.ts";
import { ensureSetupLink } from "../src/identity/accounts.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createPasswordHasher } from "../src/platform/passwords.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { ORIGIN, TEST_KEY, TestClient } from "./support/server.ts";

/** A server with the real drivers and the real file rules, over a data directory of its own. */
async function realServer(dataDir: string) {
  const database = await openEmbeddedDatabase(null);
  await database.migrate();
  const config = loadConfig({
    NOVI_SITE_URL: ORIGIN,
    NOVI_SECRET_KEY: TEST_KEY.toString("base64"),
    NOVI_DATA_DIR: dataDir,
  });
  const novi = createApp({
    config,
    db: database.db,
    ready: database.ready,
    drivers: createDriverRegistry(builtinDrivers()),
    connectContext: ({ sourceTimeZone }) =>
      createConnectContext({
        fileRoots: [config.filesDir, ...config.fileRoots],
        deniedDirectories: [config.dataDir],
        sourceTimeZone,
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
      await database.close();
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

      // The sync it queued reads the real file through the real driver.
      await server.novi.services.jobs.runDue();
      const tables = await admin.ok(metadataRoutes.tables, { params: { id: sample.id } });
      const names = tables.tables.map((table) => table.name).sort();
      expect(names).toEqual([
        "customers",
        "order_items",
        "orders",
        "page_views",
        "products",
        "reviews",
      ]);
      const orders = tables.tables.find((table) => table.name === "orders")!;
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
});
