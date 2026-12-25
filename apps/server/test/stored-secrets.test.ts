import { DEFAULT_ADMISSION, datasourceRoutes, newId, subscriptionRoutes } from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configured } from "../src/channels/settings.ts";
import { channelConfigs, signInProviders } from "../src/db/schema.ts";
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
      "This server does not have the secret key some stored secrets were saved with, so it cannot read them: Password of the data source Warehouse. What needs one of them is refused. Add the key they were saved with to NOVI_SECRET_KEY, after the one there, separated by a comma. If that key is lost, so are they: an administrator enters each again.",
    );
  });

  it("names those of sign-in providers and delivery channels too", async () => {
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
      id: "smtp",
      revision: 1,
      settings: {
        version: 1,
        value: {},
        secrets: {
          password: secrets.seal("relay", { entity: "channel", id: "smtp", field: "password" }),
        },
      },
    });
    expect(await withKeys(OTHER)).toContain(
      "cannot read them: Password of the data source Warehouse; Client secret of the sign-in provider Acme ID; Password of the delivery channel Email. What",
    );
    expect(await withKeys(TEST_KEY)).toBeNull();
  });

  it("leaves out a record of another version, saying so once, and refuses only what uses it", async () => {
    const { db } = server.services;
    const [saved] = await db.select().from(channelConfigs);
    const as = (settings: unknown) =>
      db.execute(
        sql`update channel_configs set settings = ${JSON.stringify(settings)}::jsonb where id = 'smtp'`,
      );
    await as({ version: 999, relays: [] });
    try {
      const before = server.logs.lines.length;
      expect(await withKeys(OTHER)).toContain(
        "Client secret of the sign-in provider Acme ID. What",
      );
      expect(await withKeys(TEST_KEY)).toBeNull();
      const [email] = await admin.ok(subscriptionRoutes.channels, {});
      expect(email).toMatchObject({ id: "smtp", ready: false });
      expect(server.logs.lines.slice(before).filter(({ level }) => level === "warn")).toMatchObject(
        [{ kind: "delivery channel", id: "smtp" }],
      );
      await expect(configured(server.services, "smtp")).rejects.toMatchObject({
        code: "unsupported",
      });
    } finally {
      await as(saved?.settings);
    }
    expect(await withKeys(OTHER)).toContain("Password of the delivery channel Email");
  });

  it("are asked for again where they are used, by the same rule as a sign-in provider's", async () => {
    const { services } = server;
    const before = services.secrets;
    const [warehouse] = (await admin.ok(datasourceRoutes.list, {})).datasources.filter(
      ({ name }) => name === "Warehouse",
    );
    if (warehouse === undefined) throw new Error("There is no Warehouse.");
    const params = { id: warehouse.id };
    services.secrets = createSecretBox([OTHER]);
    try {
      const read = await admin.ok(datasourceRoutes.get, { params });
      expect(read.secrets.password).toEqual({ set: true, lost: true });
      const settings = { host: "h2", database: "d" };
      const { settingsVersion } = read;
      const message =
        "The saved Password cannot be read with this server's secret key. Enter it again, or remove it.";
      const refused = { code: "invalid-request", message, details: { field: "password" } };
      expect(
        await admin.fails(
          datasourceRoutes.test,
          { body: { engine: "fake", settings, datasourceId: warehouse.id } },
          "invalid-request",
        ),
      ).toMatchObject(refused);
      expect(
        await admin.fails(
          datasourceRoutes.update,
          { params, body: { settingsVersion, settings } },
          "invalid-request",
        ),
      ).toMatchObject(refused);
      const saved = await admin.ok(datasourceRoutes.update, {
        params,
        body: { settingsVersion, settings: { ...settings, password: "typed again" } },
      });
      expect(saved.secrets.password).toEqual({ set: true });
      expect(await withKeys(OTHER)).not.toContain("Warehouse");
    } finally {
      services.secrets = before;
    }
  });

  it("counts what it does not name of many", async () => {
    for (let n = 10; n < 22; n++) await addSource(`Source ${n}`, "password");
    expect(await withKeys(OTHER)).toContain(
      `Password of 12 data sources (${Array.from({ length: 10 }, (_, n) => `Source ${n + 10}`).join(", ")}, and 2 more);`,
    );
  });
});
