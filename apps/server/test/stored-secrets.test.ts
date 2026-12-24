import { datasourceRoutes, DEFAULT_ADMISSION, newId } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { channelConfigs, dataSources, signInProviders } from "../src/db/schema.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { unreadableSecrets } from "../src/services/stored-secrets.ts";
import { createTestServer, TEST_KEY, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What a server says as it starts of stored secrets its key cannot read:
 * a database restored beside another key.
 */

const OTHER = Buffer.alloc(32, 9);

let server: TestServer;
let admin: TestClient;
beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
});
afterAll(() => server.stop());

const withKeys = (...keys: Buffer[]) =>
  unreadableSecrets({ ...server.services, secrets: createSecretBox(keys) });

async function addSource(name: string, password?: string) {
  await admin.ok(datasourceRoutes.create, {
    body: {
      name,
      engine: "fake",
      settings: { host: "h", database: "d", ...(password === undefined ? {} : { password }) },
      access: "none",
    },
  });
}

describe("stored secrets the server has no key for", () => {
  it("says nothing where there are none, or every key is there", async () => {
    expect(await withKeys(OTHER)).toBeNull();
    await addSource("No password");
    expect(await withKeys(OTHER)).toBeNull();
    await addSource("Warehouse", "warehouse-password");
    expect(await withKeys(TEST_KEY)).toBeNull();
    expect(await withKeys(OTHER, TEST_KEY)).toBeNull();
  });

  it("names what each belongs to and what to do, and nothing of the secrets", async () => {
    const said = await withKeys(OTHER);
    expect(said).toBe(
      "This server does not have the secret key some stored secrets were saved with, so it cannot read them: the password of the data source Warehouse. What needs them is refused until it can; everything else works. Add the key they were saved with to NOVI_SECRET_KEY, after the one there, separated by a comma. If that key is lost, so are they: an administrator enters each again.",
    );
    const { db, secrets } = server.services;
    const now = server.clock.now();
    const id = newId();
    await db.insert(signInProviders).values({
      id,
      type: "oidc",
      name: "Acme ID",
      slug: "oidc",
      enabled: false,
      settings: {},
      secret: secrets.seal("{}", { entity: "sign-in-provider", id, field: "secrets" }),
      admission: { version: 1, rules: DEFAULT_ADMISSION },
      groupMappings: { version: 1, mappings: [] },
      attributeMappings: { version: 1, mappings: [] },
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(channelConfigs).values({
      id: "email",
      revision: 1,
      settings: {
        version: 1,
        value: {},
        secrets: {
          password: secrets.seal("relay", { entity: "channel", id: "email", field: "password" }),
        },
      },
    });
    expect(await withKeys(OTHER)).toContain(
      "cannot read them: the password of the data source Warehouse; the secret of the sign-in provider Acme ID; the password of the delivery channel Email. What",
    );
    expect(await withKeys(TEST_KEY)).toBeNull();
  });

  it("counts what it does not name of many", async () => {
    await server.services.db.delete(dataSources);
    for (let n = 10; n < 22; n++) await addSource(`Source ${n}`, "password");
    expect(await withKeys(OTHER)).toContain(
      `the passwords of 12 data sources (${Array.from({ length: 10 }, (_, n) => `Source ${n + 10}`).join(", ")}, and 2 more);`,
    );
  });
});
