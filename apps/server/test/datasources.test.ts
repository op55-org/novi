import {
  DEFAULT_CACHE_TTL_SECONDS,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  metadataRoutes,
  NoviError,
  permissionRoutes,
  runRoutes,
  type TableMetadata,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataSources } from "../src/db/schema.ts";
import type { FakeTable } from "./support/fake-driver.ts";
import { openGatedDatabase } from "./support/gate.ts";
import { runError } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { readField, tablesWithFields } from "./support/tables.ts";

const PASSWORD = "s3cr3t-pässword";

const ORDERS: FakeTable = {
  schema: "public",
  name: "orders",
  columns: [
    { name: "id", baseType: "integer", primaryKey: true, nullable: false },
    { name: "customer_id", baseType: "integer" },
    { name: "total", baseType: "decimal", databaseType: "numeric(12,2)" },
    { name: "created_at", baseType: "datetime", temporalStorage: "instant" },
    { name: "status", baseType: "string" },
  ],
  foreignKeys: [
    {
      column: "customer_id",
      references: { schema: "public", table: "customers", column: "id" },
      enforced: true,
    },
  ],
};
const CUSTOMERS: FakeTable = {
  schema: "public",
  name: "customers",
  columns: [
    { name: "id", baseType: "integer", primaryKey: true, nullable: false },
    { name: "email", baseType: "string" },
    { name: "customerName", baseType: "string" },
    { name: "country", baseType: "string" },
  ],
};
const SALARIES: FakeTable = {
  schema: "hr",
  name: "salaries",
  columns: [
    { name: "id", baseType: "integer", primaryKey: true },
    { name: "amount", baseType: "decimal" },
  ],
};

let server: TestServer;
let admin: TestClient;
let member: TestClient;
let sourceId: string;

/** Every answer the server gave in this file, to check none holds the password. */
const answers: unknown[] = [];

beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
  member = await server.addUser(admin, { email: "member@example.com", name: "Member" });
  server.fake.password = PASSWORD;
  server.fake.tables = [ORDERS, CUSTOMERS, SALARIES];
});
afterAll(() => server.stop());

/** The tables the client may see, with their fields, as the list and its reads answer them. */
const tablesOf = async (client: TestClient) => {
  const tables = await tablesWithFields(client, sourceId);
  answers.push(tables);
  return tables;
};
const byName = (tables: TableMetadata[], name: string) => {
  const table = tables.find((candidate) => candidate.name === name);
  if (!table) throw new Error(`No table ${name}`);
  return table;
};

describe("engines", () => {
  it("lists the registered drivers with their forms, for administrators", async () => {
    const { engines, fileRoots } = await admin.ok(datasourceRoutes.engines, {});
    // The folders file sources may open files from, as the operator set them, for the forms to show.
    expect(fileRoots).toEqual([
      server.services.config.filesDir,
      ...server.services.config.fileRoots,
    ]);
    expect(engines).toEqual([
      expect.objectContaining({
        id: "fake",
        displayName: "Fake engine",
        capabilities: expect.objectContaining({ readOnly: "transaction" }),
      }),
    ]);
    expect(engines[0]?.form.sections[0]?.controls.map((control) => control.kind)).toContain(
      "secret",
    );
    await member.fails(datasourceRoutes.engines, {}, "forbidden");
  });
});

describe("adding a data source", () => {
  it.each([
    ["not said", {}, DEFAULT_CACHE_TTL_SECONDS],
    ["Off", { cacheTtlSeconds: null }, null],
    ["an hour", { cacheTtlSeconds: 3600 }, 3600],
  ])("keeps its results for the default only where that is %s", async (said, body, kept) => {
    const added = await admin.ok(datasourceRoutes.create, {
      body: {
        name: `Kept, ${said}`,
        engine: "fake",
        settings: { host: "h", database: "d" },
        access: "none",
        ...body,
      },
    });
    expect(added.cacheTtlSeconds).toBe(kept);
    // Another change says nothing of it, and leaves it.
    const renamed = await admin.ok(datasourceRoutes.update, {
      params: { id: added.id },
      body: { description: "Changed", revision: added.revision },
    });
    expect(renamed.cacheTtlSeconds).toBe(kept);
    await admin.ok(datasourceRoutes.delete, { params: { id: added.id } });
  });

  it("checks the form against the driver's", async () => {
    const base = { name: "Bad", engine: "fake", access: "query" as const };
    await admin.fails(
      datasourceRoutes.create,
      { body: { ...base, settings: { database: "shop" } } },
      "invalid-request",
    );
    await admin.fails(
      datasourceRoutes.create,
      { body: { ...base, settings: { host: "h", database: "d", port: "5432" } } },
      "invalid-request",
    );
    await admin.fails(
      datasourceRoutes.create,
      { body: { ...base, settings: { host: "h", database: "d", sneaky: true } } },
      "invalid-request",
    );
    await admin.fails(
      datasourceRoutes.create,
      { body: { ...base, engine: "oracle", settings: {} } },
      "invalid-request",
    );
  });

  it("stores secrets sealed, never returns them, and gives Everyone the chosen access", async () => {
    const created = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Warehouse",
        engine: "fake",
        settings: { host: "db.internal", database: "shop", password: PASSWORD, ssl: false },
        access: "query",
      },
    });
    answers.push(created);
    sourceId = created.id;
    expect(created.settings).toEqual({ host: "db.internal", database: "shop", ssl: false });
    expect(created.secrets).toEqual({ password: { set: true } });
    expect(created.sync.status).toBe("pending");

    const [row] = await server.services.db
      .select()
      .from(dataSources)
      .where(eq(dataSources.id, sourceId));
    expect(row?.secrets.password).toMatch(/^nv1\./);
    expect(JSON.stringify(row)).not.toContain(PASSWORD);

    const grants = await admin.ok(permissionRoutes.data, { params: { id: sourceId } });
    expect(grants.grants).toEqual([
      {
        groupId: EVERYONE_GROUP_ID,
        datasourceId: sourceId,
        scope: { kind: "source" },
        level: "query",
      },
    ]);
  });

  it("offers no key comparisons when the engine is unavailable", async () => {
    const change = (engine: string) =>
      server.services.db.update(dataSources).set({ engine }).where(eq(dataSources.id, sourceId));
    await change("unavailable");
    try {
      const detail = await admin.ok(datasourceRoutes.get, { params: { id: sourceId } });
      expect(detail.engineAvailable).toBe(false);
      expect(detail.keyTypes).toEqual([]);
    } finally {
      await change("fake");
    }
  });

  it("refuses a second source with the same name, ignoring case", async () => {
    await admin.fails(
      datasourceRoutes.create,
      {
        body: {
          name: "warehouse",
          engine: "fake",
          settings: { host: "h", database: "d" },
          access: "none",
        },
      },
      "conflict",
    );
  });

  it("keeps adding, changing, and removing sources to administrators", async () => {
    await member.fails(
      datasourceRoutes.create,
      {
        body: {
          name: "Mine",
          engine: "fake",
          settings: { host: "h", database: "d" },
          access: "query",
        },
      },
      "forbidden",
    );
    await member.fails(datasourceRoutes.get, { params: { id: sourceId } }, "forbidden");
    await member.fails(
      datasourceRoutes.update,
      { params: { id: sourceId }, body: { name: "Mine" } },
      "forbidden",
    );
    await member.fails(datasourceRoutes.delete, { params: { id: sourceId } }, "forbidden");
    await member.fails(datasourceRoutes.testSaved, { params: { id: sourceId } }, "forbidden");
    await member.fails(datasourceRoutes.sync, { params: { id: sourceId } }, "forbidden");
  });
});

describe("sync", () => {
  it("runs as a job after a source is added, with names and types people can read", async () => {
    await server.services.jobs.runDue();
    const detail = await admin.ok(datasourceRoutes.get, { params: { id: sourceId } });
    expect(detail.sync).toMatchObject({ status: "ok", lastError: null });
    expect(detail.sync.lastSyncedAt).not.toBeNull();

    const tables = await tablesOf(admin);
    expect(tables.map((table) => `${table.schema}.${table.name}`).sort()).toEqual([
      "hr.salaries",
      "public.customers",
      "public.orders",
    ]);
    const orders = byName(tables, "orders");
    expect(orders.displayName).toBe("Orders");
    expect(
      orders.fields.map((field) => [field.name, field.displayName, field.semanticType]),
    ).toEqual([
      ["id", "ID", "key"],
      ["customer_id", "Customer ID", "foreign-key"],
      ["total", "Total", "currency"],
      ["created_at", "Created at", "created-at"],
      ["status", "Status", "category"],
    ]);
    expect(orders.fields[1]?.foreignKey).toEqual({
      schema: "public",
      table: "customers",
      column: "id",
      declaredBy: "database",
      enforced: true,
    });
    expect(orders.fields[3]?.temporalStorage).toBe("instant");
    const customers = byName(tables, "customers");
    expect(customers.fields.map((field) => field.displayName)).toContain("Customer name");
    expect(customers.fields.find((field) => field.name === "email")?.semanticType).toBe("email");
  });

  it("opened the pool once, with the decrypted password", async () => {
    expect(server.fake.connects).toHaveLength(1);
    expect(server.fake.connects[0]?.config.password).toBe(PASSWORD);
    expect(server.fake.connects[0]?.context.sourceTimeZone).toBe("UTC");
    await admin.ok(datasourceRoutes.testSaved, { params: { id: sourceId } });
    expect(server.fake.connects).toHaveLength(1);
  });

  it("keeps an administrator's edits, marks what disappeared, and keeps a returning table's identity", async () => {
    const before = await tablesOf(admin);
    const orders = byName(before, "orders");
    const status = orders.fields.find((field) => field.name === "status")!;
    await admin.ok(metadataRoutes.updateTable, {
      params: { id: orders.id },
      body: {
        expected: orders,
        displayName: "Sales orders",
        description: "One row per checkout.",
      },
    });
    const edited = await admin.ok(metadataRoutes.updateField, {
      params: { id: status.id },
      body: {
        expected: status,
        displayName: "Order status",
        semanticType: null,
        visibility: "details",
      },
    });
    expect(edited).toMatchObject({
      displayName: "Order status",
      semanticType: null,
      visibility: "details",
    });

    server.fake.tables = [
      {
        ...ORDERS,
        columns: [
          ...ORDERS.columns.filter((column) => column.name !== "total"),
          { name: "discount", baseType: "decimal" },
        ],
      },
      CUSTOMERS,
    ];
    await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    await server.services.jobs.runDue();

    const after = await tablesOf(admin);
    expect(after.map((table) => table.name).sort()).toEqual(["customers", "orders"]);
    const ordersAfter = byName(after, "orders");
    expect(ordersAfter.id).toBe(orders.id);
    expect(ordersAfter.displayName).toBe("Sales orders");
    expect(ordersAfter.description).toBe("One row per checkout.");
    expect(ordersAfter.fields.map((field) => field.name)).toEqual([
      "id",
      "customer_id",
      "created_at",
      "status",
      "discount",
    ]);
    const statusAfter = ordersAfter.fields.find((field) => field.name === "status")!;
    expect(statusAfter).toMatchObject({
      id: status.id,
      displayName: "Order status",
      semanticType: null,
      visibility: "details",
    });
    expect(ordersAfter.fields.find((field) => field.name === "discount")?.semanticType).toBe(
      "currency",
    );

    server.fake.tables = [ORDERS, CUSTOMERS, SALARIES];
    await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    await server.services.jobs.runDue();
    const restored = await tablesOf(admin);
    expect(byName(restored, "salaries").id).toBe(byName(before, "salaries").id);
    const total = byName(restored, "orders").fields.find((field) => field.name === "total");
    expect(total?.id).toBe(orders.fields.find((field) => field.name === "total")?.id);
  });

  it("records a failure an administrator can act on, and recovers", async () => {
    server.fake.introspectError = new NoviError(
      "datasource-unavailable",
      "The database refused the connection: is it running?",
    );
    await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    await server.services.jobs.runDue();
    const failed = await admin.ok(datasourceRoutes.get, { params: { id: sourceId } });
    expect(failed.sync).toMatchObject({
      status: "failed",
      lastError: "The database refused the connection: is it running?",
    });
    server.fake.introspectError = undefined;
    const status = async () => {
      await server.services.jobs.runDue();
      return (await admin.ok(datasourceRoutes.get, { params: { id: sourceId } })).sync.status;
    };
    // It is tried again by itself after a pause, and at once when an administrator asks.
    expect(await status()).toBe("failed");
    await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    expect(await status()).toBe("ok");
  });

  it("queues each source again when its interval has passed, and not before", async () => {
    await server.services.jobs.runDue();
    const connectsBefore = server.fake.connects.length;
    const { jobs } = await import("../src/db/schema.ts");
    const count = async () =>
      (await server.services.db.select().from(jobs)).filter((job) => job.kind === "sync").length;
    const before = await count();
    server.clock.advance(30 * 60 * 1000);
    await server.services.jobs.runDue();
    expect(await count()).toBe(before);
    server.clock.advance(31 * 60 * 1000);
    await server.services.jobs.runDue();
    expect(await count()).toBe(before + 1);
    expect(server.fake.connects.length).toBe(connectsBefore);
  });
});

describe("putting edits back", () => {
  it("tells administrators which values they changed, and nobody else", async () => {
    const orders = byName(await tablesOf(admin), "orders");
    expect(orders.edited).toEqual(["displayName", "description"]);
    const status = orders.fields.find((field) => field.name === "status")!;
    expect(status.edited).toEqual(["displayName", "semanticType", "visibility"]);
    expect(orders.fields.find((field) => field.name === "id")?.edited).toEqual([]);

    const seen = byName(await tablesOf(member), "orders");
    expect(seen).not.toHaveProperty("edited");
    expect(seen.fields.every((field) => !("edited" in field))).toBe(true);
  });

  it("puts a table's values back to what sync found, one at a time", async () => {
    server.fake.tables = [
      { ...ORDERS, description: "Checkouts, from the shop's database." },
      CUSTOMERS,
      SALARIES,
    ];
    await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    await server.services.jobs.runDue();
    const orders = byName(await tablesOf(admin), "orders");
    // The administrator's description holds through the sync.
    expect(orders.description).toBe("One row per checkout.");

    const named = await admin.ok(metadataRoutes.updateTable, {
      params: { id: orders.id },
      body: { expected: orders, reset: ["displayName"] },
    });
    expect(named).toMatchObject({
      displayName: "Orders",
      description: "One row per checkout.",
      edited: ["description"],
    });
    const described = await admin.ok(metadataRoutes.updateTable, {
      params: { id: orders.id },
      body: { expected: named, reset: ["description"], visible: false },
    });
    expect(described).toMatchObject({
      description: "Checkouts, from the shop's database.",
      visible: false,
      edited: ["visible"],
    });
    const shown = await admin.ok(metadataRoutes.updateTable, {
      params: { id: orders.id },
      body: { expected: described, reset: ["visible"] },
    });
    expect(shown).toMatchObject({ visible: true, edited: [] });
  });

  it("puts a field's values back, inferring its meaning again", async () => {
    const orders = byName(await tablesOf(admin), "orders");
    const status = orders.fields.find((field) => field.name === "status")!;
    const restored = await admin.ok(metadataRoutes.updateField, {
      params: { id: status.id },
      body: { expected: status, reset: ["displayName", "semanticType", "visibility"] },
    });
    expect(restored).toMatchObject({
      displayName: "Status",
      semanticType: "category",
      visibility: "visible",
      edited: [],
    });

    const created = orders.fields.find((field) => field.name === "created_at")!;
    const customer = orders.fields.find((field) => field.name === "customer_id")!;
    const withTime = await admin.ok(metadataRoutes.updateField, {
      params: { id: created.id },
      body: {
        expected: created,
        temporalStorage: "local",
        display: { format: { time: "%Y-%m-%d" } },
      },
    });
    const withKey = await admin.ok(metadataRoutes.updateField, {
      params: { id: customer.id },
      body: {
        expected: customer,
        foreignKey: { schema: "hr", table: "salaries", column: "id" },
        semanticType: "category",
      },
    });
    const storage = await admin.ok(metadataRoutes.updateField, {
      params: { id: created.id },
      body: { expected: withTime, reset: ["temporalStorage", "display"] },
    });
    expect(storage).toMatchObject({ temporalStorage: "instant", display: null, edited: [] });
    const key = await admin.ok(metadataRoutes.updateField, {
      params: { id: customer.id },
      body: { expected: withKey, reset: ["foreignKey", "semanticType"] },
    });
    expect(key).toMatchObject({
      foreignKey: { schema: "public", table: "customers", column: "id", declaredBy: "database" },
      semanticType: "foreign-key",
      edited: [],
    });
  });

  it("saves a key only to a column the source has that holds the same kind of value", async () => {
    const orders = byName(await tablesOf(admin), "orders");
    const customer = orders.fields.find((field) => field.name === "customer_id")!;
    const status = orders.fields.find((field) => field.name === "status")!;
    const before = customer.foreignKey;
    const refused: [
      field: string,
      key: { schema: string | null; table: string; column: string },
      said: string,
    ][] = [
      // A number looked up among texts, and a text among numbers.
      [
        customer.id,
        { schema: "public", table: "customers", column: "email" },
        "Customer ID cannot refer to Customers · Email. Their stored values cannot be matched exactly. Choose another column.",
      ],
      [
        status.id,
        { schema: "hr", table: "salaries", column: "amount" },
        "Status cannot refer to Salaries · Amount. Their stored values cannot be matched exactly. Choose another column.",
      ],
      // A column, a table, and a schema the source does not have.
      [
        customer.id,
        { schema: "public", table: "customers", column: "gone" },
        "Customer ID cannot refer to customers → gone. Choose a column this data source has.",
      ],
      [
        customer.id,
        { schema: "public", table: "gone", column: "id" },
        "Customer ID cannot refer to gone → id. Choose a column this data source has.",
      ],
      [
        customer.id,
        { schema: null, table: "customers", column: "id" },
        "Customer ID cannot refer to customers → id. Choose a column this data source has.",
      ],
    ];
    for (const [id, foreignKey, said] of refused) {
      const error = await admin.fails(
        metadataRoutes.updateField,
        {
          params: { id },
          body: {
            expected: id === customer.id ? customer : status,
            foreignKey,
            displayName: "Renamed with it",
          },
        },
        "invalid-request",
      );
      expect(error.message).toBe(said);
    }
    // Nothing of a refused change is kept, the name sent with it included.
    const after = byName(await tablesOf(admin), "orders");
    expect(after.fields.find((field) => field.name === "customer_id")).toMatchObject({
      foreignKey: before,
      displayName: customer.displayName,
    });
    expect(after.fields.find((field) => field.name === "status")?.foreignKey).toBeNull();
    // Whole numbers and decimals compare, and a text refers to a text.
    const kept = await admin.ok(metadataRoutes.updateField, {
      params: { id: customer.id },
      body: {
        expected: customer,
        foreignKey: { schema: "hr", table: "salaries", column: "amount" },
      },
    });
    expect(kept.foreignKey).toMatchObject({
      table: "salaries",
      column: "amount",
      declaredBy: "admin",
    });
    const text = await admin.ok(metadataRoutes.updateField, {
      params: { id: status.id },
      body: {
        expected: status,
        foreignKey: { schema: "public", table: "customers", column: "country" },
      },
    });
    expect(text.foreignKey).toMatchObject({ table: "customers", column: "country" });
    await admin.ok(metadataRoutes.updateField, {
      params: { id: customer.id },
      body: { expected: kept, reset: ["foreignKey"] },
    });
    await admin.ok(metadataRoutes.updateField, {
      params: { id: status.id },
      body: { expected: text, foreignKey: null },
    });
  });

  it("refuses to change and put back the same value at once", async () => {
    const orders = byName(await tablesOf(admin), "orders");
    await admin.fails(
      metadataRoutes.updateTable,
      {
        params: { id: orders.id },
        body: { expected: orders, displayName: "Sales", reset: ["displayName"] },
      },
      "invalid-request",
    );
    server.fake.tables = [ORDERS, CUSTOMERS, SALARIES];
    await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    await server.services.jobs.runDue();
  });

  it("counts a source's tables for administrators only", async () => {
    const [source] = (await admin.ok(datasourceRoutes.list, {})).datasources;
    expect(source?.tableCount).toBe(3);
    expect((await admin.ok(datasourceRoutes.get, { params: { id: sourceId } })).tableCount).toBe(3);
    const [seen] = (await member.ok(datasourceRoutes.list, {})).datasources;
    expect(seen).not.toHaveProperty("tableCount");
  });
});

describe("testing connections", () => {
  it("says what to check when unsaved settings fail", async () => {
    const error = await admin.fails(
      datasourceRoutes.test,
      {
        body: {
          engine: "fake",
          settings: { host: "db.internal", database: "shop", password: "wrong" },
        },
      },
      "datasource-unavailable",
    );
    expect(error.message).toMatch(/refused the password for db\.internal/);
    const ok = await admin.ok(datasourceRoutes.test, {
      body: {
        engine: "fake",
        settings: { host: "db.internal", database: "shop", password: PASSWORD },
      },
    });
    expect(ok.version).toBe("Fake 1.0");
  });

  it("uses the saved password when editing a source leaves it out", async () => {
    const ok = await admin.ok(datasourceRoutes.test, {
      body: {
        engine: "fake",
        settings: { host: "db.internal", database: "shop" },
        datasourceId: sourceId,
      },
    });
    expect(ok.version).toBe("Fake 1.0");
  });
});

describe("changing a data source", () => {
  const read = () => admin.ok(datasourceRoutes.get, { params: { id: sourceId } });

  it("keeps a secret left out, reopens the pool when the connection changes, and clears a secret set to null", async () => {
    const closesBefore = server.fake.closes;
    const kept = await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: {
        settings: { host: "db2.internal", database: "shop" },
        settingsVersion: (await read()).settingsVersion,
      },
    });
    answers.push(kept);
    expect(kept.settings).toEqual({ host: "db2.internal", database: "shop" });
    expect(kept.secrets.password).toEqual({ set: true });
    expect(server.fake.closes).toBe(closesBefore + 1);

    await admin.ok(datasourceRoutes.testSaved, { params: { id: sourceId } });
    expect(server.fake.connects.at(-1)?.config).toEqual({
      host: "db2.internal",
      database: "shop",
      password: PASSWORD,
    });

    const renamed = await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: {
        name: "Shop warehouse",
        timeZone: "Europe/Podgorica",
        settingsVersion: kept.settingsVersion,
        revision: kept.revision,
      },
    });
    expect(renamed).toMatchObject({ name: "Shop warehouse", timeZone: "Europe/Podgorica" });
    // Whoever may use it is told too: its questions say their times on that clock.
    const [seen] = (await member.ok(datasourceRoutes.list, {})).datasources;
    expect(seen?.timeZone).toBe("Europe/Podgorica");
    await admin.ok(datasourceRoutes.testSaved, { params: { id: sourceId } });
    expect(server.fake.connects.at(-1)?.context.sourceTimeZone).toBe("Europe/Podgorica");

    const cleared = await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: {
        settings: { host: "db2.internal", database: "shop", password: null },
        settingsVersion: renamed.settingsVersion,
      },
    });
    expect(cleared.secrets.password).toEqual({ set: false });
    await admin.fails(
      datasourceRoutes.testSaved,
      { params: { id: sourceId } },
      "datasource-unavailable",
    );
    await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: {
        settings: { host: "db2.internal", database: "shop", password: PASSWORD },
        settingsVersion: cleared.settingsVersion,
      },
    });
  });

  it("needs the connection's revision to change it, and refuses an older one", async () => {
    const before = await read();
    await admin.fails(
      datasourceRoutes.update,
      { params: { id: sourceId }, body: { settings: { host: "elsewhere", database: "shop" } } },
      "invalid-request",
    );
    await admin.fails(
      datasourceRoutes.update,
      { params: { id: sourceId }, body: { timeZone: "Asia/Tokyo" } },
      "invalid-request",
    );
    // Another administrator changes the password first.
    const changed = await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: {
        settings: { host: before.settings.host ?? null, database: "shop", password: "rotated" },
        settingsVersion: before.settingsVersion,
      },
    });
    expect(changed.settingsVersion).toBe(before.settingsVersion + 1);
    await admin.fails(
      datasourceRoutes.update,
      {
        params: { id: sourceId },
        body: {
          settings: { host: "elsewhere", database: "shop" },
          settingsVersion: before.settingsVersion,
        },
      },
      "conflict",
    );
    // A change that leaves the connection alone needs only the source's own revision, and keeps
    // the new password.
    const renamed = await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: { name: "Shop warehouse 2", timeZone: changed.timeZone, revision: changed.revision },
    });
    expect(renamed.settingsVersion).toBe(changed.settingsVersion);
    await admin.ok(datasourceRoutes.testSaved, { params: { id: sourceId } }).catch(() => null);
    expect(server.fake.connects.at(-1)?.config.password).toBe("rotated");
    await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: {
        settings: { host: before.settings.host ?? null, database: "shop", password: PASSWORD },
        settingsVersion: renamed.settingsVersion,
      },
    });
  });

  it("needs the source's own revision to change its other properties, and refuses an older one", async () => {
    const before = await read();
    await admin.fails(
      datasourceRoutes.update,
      { params: { id: sourceId }, body: { description: "Orders and refunds" } },
      "invalid-request",
    );
    // One administrator renames it; another, who read it before, changes its description.
    const renamed = await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: { name: "Shop orders", revision: before.revision },
    });
    expect(renamed.revision).toBe(before.revision + 1);
    for (const body of [
      { description: "Orders and refunds" },
      { syncIntervalMinutes: 30 },
      { profiling: !before.profiling },
      { schemas: ["public"] },
      { statementLimit: 3 },
      { cacheTtlSeconds: 60 },
    ]) {
      const refused = await admin.fails(
        datasourceRoutes.update,
        { params: { id: sourceId }, body: { ...body, revision: before.revision } },
        "conflict",
      );
      expect(refused.message).toBe(
        "Someone changed this data source while you were editing. Reload it and make your changes again.",
      );
    }
    const after = await read();
    expect(after).toMatchObject({
      name: "Shop orders",
      description: before.description,
      syncIntervalMinutes: before.syncIntervalMinutes,
      profiling: before.profiling,
      schemas: before.schemas,
      statementLimit: before.statementLimit,
      cacheTtlSeconds: before.cacheTtlSeconds,
    });
    // A change to the connection is not one of them: a form read before it still saves them.
    await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: {
        settings: { host: before.settings.host ?? null, database: "shop" },
        settingsVersion: after.settingsVersion,
      },
    });
    const described = await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: { description: "Orders and refunds", revision: after.revision },
    });
    expect(described).toMatchObject({ name: "Shop orders", description: "Orders and refunds" });
    await admin.ok(datasourceRoutes.update, {
      params: { id: sourceId },
      body: { name: before.name, description: before.description, revision: described.revision },
    });
  });

  it("lets a rename that read the source before a change to the connection keep that change", async () => {
    const { database, gate } = await openGatedDatabase();
    const local = await createTestServer({ database });
    try {
      local.fake.password = PASSWORD;
      const owner = await local.setupAdmin();
      const created = await owner.ok(datasourceRoutes.create, {
        body: {
          name: "Shop",
          engine: "fake",
          settings: { host: "db.internal", database: "shop", password: PASSWORD },
          access: "query",
        },
      });
      // The rename stops just before its transaction, having read whatever it reads first.
      const held = gate.hold({ transaction: true });
      const renaming = owner.call(datasourceRoutes.update, {
        params: { id: created.id },
        body: { name: "Shop warehouse", revision: created.revision },
      });
      await held.reached;
      await owner.ok(datasourceRoutes.update, {
        params: { id: created.id },
        body: {
          settings: { host: "db3.internal", database: "shop", password: "rotated" },
          settingsVersion: created.settingsVersion,
        },
      });
      held.release();
      expect((await renaming).status).toBe(200);
      const after = await owner.ok(datasourceRoutes.get, { params: { id: created.id } });
      expect(after).toMatchObject({
        name: "Shop warehouse",
        settings: { host: "db3.internal", database: "shop" },
        settingsVersion: created.settingsVersion + 1,
      });
      await owner.ok(datasourceRoutes.testSaved, { params: { id: created.id } }).catch(() => null);
      expect(local.fake.connects.at(-1)?.config).toMatchObject({
        host: "db3.internal",
        password: "rotated",
      });
    } finally {
      await local.stop();
    }
  });
});

describe("asking for a sync", () => {
  it("answers with the queued job, or the one already waiting", async () => {
    const first = await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    expect(first.status).toBe("queued");
    const again = await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    expect(again).toEqual(first);
    await server.services.jobs.runDue();
    const next = await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    expect(next.jobId).not.toBe(first.jobId);
    await server.services.jobs.runDue();
  });

  it("is followed until its job has ended, whatever the source says meanwhile", async () => {
    const { database, gate } = await openGatedDatabase();
    const local = await createTestServer({ database });
    try {
      const owner = await local.setupAdmin();
      const reader = await local.addUser(owner, { email: "reader@example.com", name: "Reader" });
      local.fake.introspectError = new NoviError("datasource-unavailable", "The source is away.");
      const { id } = await owner.ok(datasourceRoutes.create, {
        body: {
          name: "Shop",
          engine: "fake",
          settings: { host: "db.internal", database: "shop", password: "right" },
          access: "query",
        },
      });
      const sync = async () => (await owner.ok(datasourceRoutes.get, { params: { id } })).sync;
      expect(await sync()).toMatchObject({ status: "pending", job: "queued" });

      // A server has taken the job, and has yet to say so on the source.
      const taken = gate.hold({ transaction: true });
      const attempt = local.services.jobs.runNext();
      await taken.reached;
      expect(await sync()).toMatchObject({ status: "pending", job: "running" });
      // The source says that the attempt failed, and the job has yet to say that another follows.
      const ending = gate.hold({ statement: /^update "jobs" set "status"/ });
      taken.release();
      await ending.reached;
      expect(await sync()).toMatchObject({ status: "failed", job: "running" });
      const { datasources } = await owner.ok(datasourceRoutes.list, {});
      expect(datasources[0]?.sync).toMatchObject({ status: "failed", job: "running" });
      // Only administrators follow it.
      const seen = await reader.ok(datasourceRoutes.list, {});
      expect(seen.datasources[0]?.sync).toMatchObject({ status: "failed" });
      expect(seen.datasources[0]?.sync).not.toHaveProperty("job");
      ending.release();
      await attempt;
      expect(await sync()).toMatchObject({ status: "failed", job: "queued" });

      // The next attempt runs whole while an answer is put together: its end is in the answer.
      delete local.fake.introspectError;
      local.clock.advance(60_000);
      const asked = gate.hold({ statement: /^select .* from "jobs"/ });
      const answer = sync();
      await asked.reached;
      expect(await local.services.jobs.runNext()).toBe(true);
      asked.release();
      expect(await answer).toMatchObject({ status: "ok" });
      expect(await answer).not.toHaveProperty("job");
    } finally {
      await local.stop();
    }
  });
});

describe("what people see", () => {
  it("lists only the sources a person may use, with what they may do", async () => {
    const mine = await member.ok(datasourceRoutes.list, {});
    expect(mine.datasources).toEqual([
      expect.objectContaining({
        id: sourceId,
        engineName: "Fake engine",
        access: { sourceLevel: "query", canQuery: true, canWriteNative: false },
        // The builder needs what the engine supports.
        capabilities: expect.objectContaining({ structured: true, native: true, binds: true }),
      }),
    ]);
    answers.push(mine);
    const hidden = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Finance",
        engine: "fake",
        settings: { host: "f", database: "f" },
        access: "none",
      },
    });
    expect(
      (await member.ok(datasourceRoutes.list, {})).datasources.map((source) => source.id),
    ).toEqual([sourceId]);
    expect((await admin.ok(datasourceRoutes.list, {})).datasources).toHaveLength(2);
    // A source they may not use answers as one that is not there, on each route of its tables.
    await member.fails(
      metadataRoutes.tableList,
      { params: { id: hidden.id }, query: {} },
      "not-found",
    );
    await member.fails(
      metadataRoutes.tableFields,
      { params: { id: hidden.id }, body: { tables: [{ schema: "public", name: "orders" }] } },
      "not-found",
    );
  });

  it("limits metadata to the tables a person's grants allow", async () => {
    const all = await tablesOf(member);
    expect(all).toHaveLength(3);
    const salaries = byName(all, "salaries");
    const { revision } = await admin.ok(permissionRoutes.data, { params: { id: sourceId } });
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: sourceId },
      body: {
        revision,
        grants: [
          {
            groupId: EVERYONE_GROUP_ID,
            datasourceId: sourceId,
            scope: { kind: "source" },
            level: "query",
          },
          {
            groupId: EVERYONE_GROUP_ID,
            datasourceId: sourceId,
            scope: { kind: "schema", schema: "hr" },
            level: "none",
          },
        ],
      },
    });
    const limited = await tablesOf(member);
    expect(limited.map((table) => table.name).sort()).toEqual(["customers", "orders"]);
    // Asked for by id or by name, the table they may no longer see is left out.
    const asked = await member.ok(metadataRoutes.tableFields, {
      params: { id: sourceId },
      body: { tableIds: [salaries.id], tables: [{ schema: "hr", name: "salaries" }] },
    });
    expect(asked.tables).toEqual([]);
    await member.fails(metadataRoutes.table, { params: { id: salaries.id } }, "not-found");
    expect(
      limited.every((table) => table.access.level === "query" && !table.access.rowsLimited),
    ).toBe(true);
    expect((await tablesOf(admin)).map((table) => table.id)).toContain(salaries.id);
    await member.fails(
      metadataRoutes.updateTable,
      { params: { id: salaries.id }, body: { expected: salaries, displayName: "Pay" } },
      "forbidden",
    );
    const customer = byName(limited, "orders").fields.find((f) => f.name === "customer_id");
    if (!customer) throw Error();
    await admin.ok(metadataRoutes.updateField, {
      params: { id: customer.id },
      body: {
        expected: await readField(admin, sourceId, customer.id),
        foreignKey: { schema: "hr", table: "salaries", column: "id" },
      },
    });
    server.fake.tables = [
      ORDERS,
      CUSTOMERS,
      {
        ...SALARIES,
        columns: [{ name: "id", baseType: "float", databaseType: "double precision" }],
      },
    ];
    await admin.ok(datasourceRoutes.sync, { params: { id: sourceId } });
    await server.services.jobs.runDue();
    const issues = async (who: TestClient) =>
      (
        await who.ok(metadataRoutes.tableList, {
          params: { id: sourceId },
          query: { checkKeys: "true" },
        })
      ).tables.find((t) => t.name === "orders")?.keyIssues;
    expect(await issues(admin)).toEqual({ fields: [customer.id], hidden: 0 });
    expect(await issues(member)).toEqual({ fields: [], hidden: 1 });
    const shown = byName(await tablesOf(member), "orders").fields.find((f) => f.id === customer.id);
    expect(shown?.foreignKey).toBeNull();
    await admin.ok(metadataRoutes.updateField, {
      params: { id: customer.id },
      body: { expected: await readField(admin, sourceId, customer.id), reset: ["foreignKey"] },
    });
    expect(await issues(member)).toBeUndefined();
  });
});

describe("removing a data source", () => {
  it("removes it with its tables and grants, and closes its pool", async () => {
    const extra = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Temporary",
        engine: "fake",
        settings: { host: "t", database: "t", password: PASSWORD },
        access: "query",
      },
    });
    await server.services.jobs.runDue();
    const closes = server.fake.closes;
    await admin.ok(datasourceRoutes.delete, { params: { id: extra.id } });
    expect(server.fake.closes).toBe(closes + 1);
    await admin.fails(datasourceRoutes.get, { params: { id: extra.id } }, "not-found");
    await admin.fails(permissionRoutes.data, { params: { id: extra.id } }, "not-found");
  });
});

describe("secrets", () => {
  it("never appear in a response or a log line", () => {
    expect(JSON.stringify(answers)).not.toContain(PASSWORD);
    expect(JSON.stringify(server.logs.lines)).not.toContain(PASSWORD);
  });
});

describe("what a source that cannot be reached says, and to whom", () => {
  const WHERE = "Nothing accepted the connection at db.internal:5432. Check the host and port.";

  it("tells where it is, and what its driver said, only to those who administer it", async () => {
    const own = await createTestServer();
    try {
      own.fake.password = "pw";
      own.fake.tables = [ORDERS];
      const owner = await own.setupAdmin();
      const person = await own.addUser(owner, { email: "pat@example.com", name: "Pat" });
      const source = await owner.ok(datasourceRoutes.create, {
        body: {
          name: "Warehouse",
          engine: "fake",
          settings: { host: "db.internal", database: "finance", password: "pw" },
          access: "query",
        },
      });
      await own.services.jobs.runDue();
      own.fake.unreachable = WHERE;
      await owner.ok(datasourceRoutes.sync, { params: { id: source.id } });
      await own.services.jobs.runDue();
      const query = {
        type: "structured" as const,
        version: 1 as const,
        datasourceId: source.id,
        source: { type: "table" as const, schema: "public", table: "orders" },
        stages: [{}],
      };

      const listed = async (client: TestClient) =>
        (await client.ok(datasourceRoutes.list, {})).datasources.find(
          (each) => each.id === source.id,
        )?.sync;
      const ran = async (client: TestClient) =>
        (await runError(client, runRoutes.adHoc, { body: { query } })).message;
      // Who asks, what they ask, what they receive.
      const table: [string, () => Promise<unknown>, unknown][] = [
        [
          "an administrator lists the sources",
          () => listed(owner),
          expect.objectContaining({ status: "failed", lastError: WHERE }),
        ],
        [
          "a person who may query it lists the sources",
          () => listed(person),
          {
            status: "failed",
            startedAt: expect.any(String),
            lastSyncedAt: expect.any(String),
            lastError: null,
            progress: null,
          },
        ],
        [
          "the person reads the source",
          async () =>
            (await person.call(datasourceRoutes.get, { params: { id: source.id } })).status,
          403,
        ],
        [
          "the person tests its connection",
          async () =>
            (await person.call(datasourceRoutes.testSaved, { params: { id: source.id } })).status,
          403,
        ],
        ["an administrator runs a question on it", () => ran(owner), WHERE],
        [
          "the person runs a question on it",
          () => ran(person),
          "Novi could not reach this data source. Ask an administrator to check its connection.",
        ],
      ];
      for (const [who, ask, receives] of table) {
        expect({ who, received: await ask() }).toEqual({ who, received: receives });
      }
    } finally {
      await own.stop();
    }
  });
});
