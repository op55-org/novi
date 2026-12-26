import { datasourceRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncedCopies } from "../src/db/schema.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What a data source Novi reads where it is says when it is asked for what
 * only a copied one has: a sync that can be stopped, and a copy to start
 * over. Nothing is written for it.
 */

const MISSING = "0193a000-0000-7000-8000-0000000000ff";

let server: TestServer;
let admin: TestClient;
let id: string;

beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
  ({ id } = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Shop",
      engine: "fake",
      access: "query",
      settings: { host: "db.internal", database: "shop" },
    },
  }));
});
afterAll(() => server.stop());

describe("a data source Novi does not copy", () => {
  it.each([
    [
      "stopping its sync",
      datasourceRoutes.stopSync,
      "Only the sync of a data source Novi copies can be stopped. A database's sync reads only its list of tables.",
    ],
    [
      "starting its copy over",
      datasourceRoutes.startCopyOver,
      "Only a data source Novi copies has a copy to start over. A database is read where it is.",
    ],
  ])(
    "refuses %s in words of its own, and one that is not there as not there",
    async (_, route, words) => {
      const refused = await admin.fails(route, { params: { id } }, "unsupported");
      expect(refused.message).toBe(words);
      const missing = await admin.fails(route, { params: { id: MISSING } }, "not-found");
      expect(missing.message).toBe("There is no such data source.");
      expect(await server.services.db.select().from(syncedCopies)).toEqual([]);
    },
  );
});
