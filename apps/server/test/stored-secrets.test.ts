import {
  DEFAULT_ADMISSION,
  dashboardRoutes,
  datasourceRoutes,
  newId,
  publicLinkRoutes,
  ROOT_COLLECTION_ID,
  subscriptionRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { configured } from "../src/channels/settings.ts";
import { channelConfigs, dataSources, signInProviders } from "../src/db/schema.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { unreadableSecrets } from "../src/services/stored-secrets.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { createTestServer, TEST_KEY, type TestClient, type TestServer } from "./support/server.ts";
import { confirmed } from "./support/subscribing.ts";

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

  it("names the public links whose address it cannot give, and says what is done instead", async () => {
    const collectionId = ROOT_COLLECTION_ID;
    const { id } = await admin.ok(dashboardRoutes.create, { body: { name: "Shop", collectionId } });
    await sharing(admin);
    const target = { kind: "dashboard" as const, id };
    const kept = await makeLink(admin, target);
    const said = await withKeys(OTHER);
    expect(said).toContain("; Address of the public link Website. What needs one of them");
    expect(said).toMatch(
      /each again\. A public link goes on working, and one whose address is needed again is stopped and made anew\.$/,
    );
    expect(await withKeys(TEST_KEY)).toBeNull();
    await admin.ok(publicLinkRoutes.stop, { params: { id: kept.id }, body: { linkRevision: 1 } });
    expect(await withKeys(OTHER)).not.toContain("ublic link");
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
    const opened = vi.spyOn(services.secrets, "open");
    const [row] = await services.db
      .select({ secrets: dataSources.secrets })
      .from(dataSources)
      .where(eq(dataSources.id, warehouse.id));
    const old = row?.secrets.password ?? "";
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
      expect(opened.mock.calls.map(([sealed]) => sealed)).toContain(old);
      opened.mockClear();
      const replaced = { ...settings, password: "typed again" };
      await admin.call(datasourceRoutes.test, {
        body: { engine: "fake", settings: replaced, datasourceId: warehouse.id },
      });
      const saved = await admin.ok(datasourceRoutes.update, {
        params,
        body: { settingsVersion, settings: replaced },
      });
      expect(saved.secrets.password).toEqual({ set: true });
      // One replaced whole is let go without a look at it.
      expect(opened.mock.calls.map(([sealed]) => sealed)).not.toContain(old);
      expect(await withKeys(OTHER)).not.toContain("Warehouse");
    } finally {
      services.secrets = before;
    }
  });

  it("keep a delivery channel from being offered, chosen, tested, or sent by until it is whole", async () => {
    const own = await createTestServer();
    try {
      const { services } = own;
      const ada = await own.setupAdmin();
      const smtp = services.channels.get("smtp");
      if (smtp === undefined) throw new Error("There is no email channel.");
      const sent = vi.spyOn(smtp, "test").mockResolvedValue();
      const settings = {
        host: "relay.invalid",
        port: 587,
        security: "starttls",
        user: "novi",
        from: "novi@example.com",
      };
      const test = (revision: number, password?: string) =>
        ada.call(subscriptionRoutes.test, {
          body: { id: "smtp", revision, value: { ...settings, ...(password ? { password } : {}) } },
        });
      const { id } = await ada.ok(dashboardRoutes.create, {
        body: { name: "Sales", collectionId: ROOT_COLLECTION_ID },
      });
      const item = { kind: "dashboard" as const, id };
      const save = async () =>
        ada.call(
          subscriptionRoutes.save,
          await confirmed(ada, null, {
            version: 1,
            item,
            channel: "smtp",
            people: [(await ada.me()).user.id],
            groups: [],
            parameters: {},
            tabId: null,
            csv: false,
            schedule: { frequency: "daily", hour: 8, minute: 0 },
          }),
        );
      /** What everyone is told of the channel. */
      const told = async () => {
        const [channel] = await ada.ok(subscriptionRoutes.channels, {});
        const { ready } = await ada.ok(subscriptionRoutes.status, {});
        const { channels } = await ada.ok(subscriptionRoutes.options, { body: item });
        return { channel, ready, offered: channels.map((each) => each.id) };
      };
      const NOT_OFFERED = { ready: false, offered: [] };

      expect(await told()).toMatchObject({
        channel: { ready: false, secrets: {} },
        ...NOT_OFFERED,
      });
      expect((await test(0, "relay-password")).status).toBe(200);
      expect(await told()).toMatchObject({
        channel: { ready: true, secrets: { password: { set: true } } },
        ready: true,
        offered: ["smtp"],
      });
      expect((await save()).status).toBe(200);

      // Its key is lost: the field says so, and nothing goes by it.
      services.secrets = createSecretBox([OTHER]);
      expect(await told()).toMatchObject({
        channel: { ready: false, revision: 1, secrets: { password: { set: true, lost: true } } },
        ...NOT_OFFERED,
      });
      expect((await save()).status).toBe(400);
      const cannotRead =
        "The saved Password cannot be read with this server's secret key. Enter it again, or remove it.";
      await expect(configured(services, "smtp")).rejects.toMatchObject({ message: cannotRead });
      sent.mockClear();
      expect(await test(1)).toMatchObject({
        status: 400,
        body: { error: { message: cannotRead, details: { field: "password" } } },
      });
      expect(sent).not.toHaveBeenCalled();
      expect((await test(1, "typed again")).status).toBe(200);
      expect((await test(1, "of an older page")).status).toBe(409);
      expect(await told()).toMatchObject({ channel: { ready: true }, ready: true });

      // One a newer release saved is as little of use, and is not written over.
      await services.db.execute(
        sql`update channel_configs set settings = '{"version": 999}'::jsonb where id = 'smtp'`,
      );
      expect(await told()).toMatchObject({ channel: { ready: false }, ...NOT_OFFERED });
      expect((await save()).status).toBe(400);
      expect((await test(0, "typed again")).status).toBe(501);
    } finally {
      await own.stop();
    }
  });

  it("counts what it does not name of many", async () => {
    for (let n = 10; n < 22; n++) await addSource(`Source ${n}`, "password");
    expect(await withKeys(OTHER)).toContain(
      `Password of 12 data sources (${Array.from({ length: 10 }, (_, n) => `Source ${n + 10}`).join(", ")}, and 2 more);`,
    );
  });
});
