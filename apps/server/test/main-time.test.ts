import {
  DEFAULT_INSTANCE_SETTINGS,
  datasourceRoutes,
  metadataRoutes,
  settingsRoutes,
  type TableMetadata,
  tableStateSchema,
  toRelationInfo,
} from "@novi/core";
import { newQuery } from "@novi/query";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditEvents, tables } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import type { FakeTable } from "./support/fake-driver.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A table's main time column: read from what each driver reports by a rule
 * that knows no engine, an administrator's to set, change, clear, and put
 * back, kept through every later sync; and what it and the row estimate
 * tell people and agents of a large table.
 */

let world: World;
/** The world's own tables, which every sync goes on listing. */
let shop: FakeTable[] = [];

const EVENTS: FakeTable = {
  schema: "public",
  name: "events",
  rowEstimate: 4_000_000_000,
  mainTime: "at",
  columns: [
    { name: "id", baseType: "integer", primaryKey: true },
    { name: "at", baseType: "datetime", temporalStorage: "instant" },
    { name: "day", baseType: "date", temporalStorage: "date" },
    { name: "kind", baseType: "string" },
    { name: "sent", baseType: "integer" },
    { name: "region", baseType: "string" },
  ],
};

/** Reads the source again, with the events table as the database has it now. */
async function sync(events: Partial<FakeTable> | null = {}): Promise<void> {
  world.server.fake.tables = [...shop, ...(events === null ? [] : [{ ...EVENTS, ...events }])];
  await world.admin.ok(datasourceRoutes.sync, { params: { id: world.ids.source } });
  await world.server.services.jobs.runDue();
}

async function events(client: TestClient = world.admin): Promise<TableMetadata> {
  const { tables: found } = await client.ok(metadataRoutes.tableFields, {
    params: { id: world.ids.source },
    body: { tables: [{ schema: "public", name: "events" }] },
  });
  if (!found[0]) throw new Error("There is no events table.");
  return found[0];
}

/** Changes the table from how it is read now. */
async function change(changes: { mainTime?: string | null; reset?: "mainTime"[] }): Promise<TableMetadata> {
  const table = await events();
  return world.admin.ok(metadataRoutes.updateTable, {
    params: { id: table.id },
    body: { expected: table, ...changes },
  });
}

beforeAll(async () => {
  world = await buildWorld();
  shop = world.server.fake.tables;
  await turnOnAgents(world.admin, { results: "rows" });
}, 60_000);
afterAll(async () => {
  await world?.server.stop();
});
beforeEach(async () => {
  await sync();
  if ((await events()).edited?.length) await change({ reset: ["mainTime"] });
});

describe("the main time column a sync reads", () => {
  it("is what the driver reports, and follows it from sync to sync", async () => {
    expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
    await sync({ mainTime: "day" });
    expect(await events()).toMatchObject({ mainTime: "day", edited: [] });
    await sync({ mainTime: null });
    expect(await events()).toMatchObject({ mainTime: null, edited: [] });
    // A table whose engine keeps it by no time has none.
    const orders = await world.admin.ok(metadataRoutes.table, {
      params: { id: world.ids.orders },
    });
    expect(orders).toMatchObject({ mainTime: null, rowEstimate: null });
  });
});

describe("an administrator's main time column", () => {
  it("outlasts a sync that reports another, and one that reports none", async () => {
    expect(await change({ mainTime: "day" })).toMatchObject({
      mainTime: "day",
      edited: ["mainTime"],
    });
    for (const reported of ["at", null, "at"]) {
      await sync({ mainTime: reported });
      expect(await events()).toMatchObject({ mainTime: "day", edited: ["mainTime"] });
    }
  });

  it("may be none, which a sync does not undo", async () => {
    expect(await change({ mainTime: null })).toMatchObject({ mainTime: null, edited: ["mainTime"] });
    await sync();
    expect(await events()).toMatchObject({ mainTime: null, edited: ["mainTime"] });
  });

  it("goes back to what the last sync found, and is sync's again", async () => {
    await change({ mainTime: null });
    await sync({ mainTime: "day" });
    expect(await change({ reset: ["mainTime"] })).toMatchObject({ mainTime: "day", edited: [] });
    await sync({ mainTime: "at" });
    expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
  });

  it("is kept while its column is gone, and opens nothing until it is back", async () => {
    await change({ mainTime: "day" });
    const without = EVENTS.columns.filter((column) => column.name !== "day");
    await sync({ columns: without });
    const gone = await events();
    expect(gone.mainTime).toBe("day");
    const opens = (table: TableMetadata) =>
      newQuery(
        world.ids.source,
        { type: "table", schema: "public", table: "events" },
        {
          metadata: { table: () => toRelationInfo(table) },
          opening: DEFAULT_INSTANCE_SETTINGS,
        },
      ).stages[0]?.filters?.length ?? 0;
    expect(opens(gone)).toBe(0);
    await sync();
    expect(opens(await events())).toBe(1);
  });

  it("is a field of the table that holds dates or times", async () => {
    const table = await events();
    const refused = (mainTime: string) =>
      world.admin.fails(
        metadataRoutes.updateTable,
        { params: { id: table.id }, body: { expected: table, mainTime } },
        "invalid-request",
      );
    expect((await refused("kind")).message).toBe(
      "Kind does not hold dates or times. Choose a field that does, or say how this one stores times first.",
    );
    expect((await refused("nothing")).message).toContain("has no field nothing");
    expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
    // Once a number is said to hold times, it can be one.
    const sent = table.fields.find((field) => field.name === "sent");
    if (!sent) throw Error();
    await world.admin.ok(metadataRoutes.updateField, {
      params: { id: sent.id },
      body: { expected: sent, temporalStorage: "epoch-seconds" },
    });
    expect(await change({ mainTime: "sent" })).toMatchObject({ mainTime: "sent" });
  });

  it("is refused where the table changed since it was read, saying how it is now", async () => {
    const read = await events();
    await change({ mainTime: "day" });
    const refusal = await world.admin.fails(
      metadataRoutes.updateTable,
      { params: { id: read.id }, body: { expected: read, mainTime: null } },
      "conflict",
    );
    expect(refusal.details?.current).toEqual(tableStateSchema.parse(await events()));
    expect(await events()).toMatchObject({ mainTime: "day" });
    // So is one started before a sync that found another.
    await change({ reset: ["mainTime"] });
    const before = await events();
    await sync({ mainTime: "day" });
    await world.admin.fails(
      metadataRoutes.updateTable,
      { params: { id: before.id }, body: { expected: before, mainTime: null } },
      "conflict",
    );
  });

  it.each(["analyst", "seller", "viewer"] as const)(
    "is not for %s to set, whatever they may read",
    async (person) => {
      const table = await events();
      for (const body of [
        { mainTime: "day" },
        { mainTime: null },
        { reset: ["mainTime" as const] },
      ]) {
        await world[person].fails(
          metadataRoutes.updateTable,
          { params: { id: table.id }, body: { expected: table, ...body } },
          "forbidden",
        );
      }
      expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
    },
  );

  it("is audited as a change of the table", async () => {
    const table = await change({ mainTime: "day" });
    const written = await world.server.services.db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "table.update"), eq(auditEvents.entityId, table.id)));
    expect(written.map((event) => event.details)).toContainEqual({
      changed: ["mainTime"],
      reset: [],
    });
  });
});

describe("what people and agents are told of a large table", () => {
  type Told = { rowEstimate: number | null; large: boolean; mainTime: string | null };
  /** What the two tools that describe a table say of the events table. */
  async function told(): Promise<Told[]> {
    const client = await connect(
      world.server,
      (await makeToken(world.analyst, ["data:read"])).secret,
    );
    try {
      const table = await events();
      const described = structured(
        await client.callTool({ name: "describe_table", arguments: { tableId: table.id } }),
      ) as { data: { table: Told } };
      const listed = structured(
        await client.callTool({
          name: "list_tables",
          arguments: { dataSourceId: world.ids.source, words: "events" },
        }),
      ) as { data: { tables: Told[] } };
      return [described.data.table, ...listed.data.tables].map(
        ({ rowEstimate, large, mainTime }) => ({ rowEstimate, large, mainTime }),
      );
    } finally {
      await client.close();
    }
  }
  const twice = (of: Told) => [of, of];

  it("is its size, whether that counts as large here, and its main time column", async () => {
    expect(await told()).toEqual(
      twice({ rowEstimate: 4_000_000_000, large: true, mainTime: "at" }),
    );
    // Large as the installation's setting says.
    const { revision } = await world.admin.ok(settingsRoutes.get, {});
    const set = await world.admin.ok(settingsRoutes.update, {
      body: { revision, largeTableRows: null },
    });
    try {
      expect(await told()).toEqual(
        twice({ rowEstimate: 4_000_000_000, large: false, mainTime: "at" }),
      );
    } finally {
      await world.admin.ok(settingsRoutes.update, {
        body: { revision: set.revision, largeTableRows: DEFAULT_INSTANCE_SETTINGS.largeTableRows },
      });
    }
  });

  it("is never that a table is large to someone who sees only some of its rows", async () => {
    // The seller sees orders of one region: how many there are in all is not told, large or not.
    const large = shop.map((table) =>
      table.name === "orders" ? { ...table, rowEstimate: 4_000_000_000 } : table,
    );
    world.server.fake.tables = [...large, EVENTS];
    await world.admin.ok(datasourceRoutes.sync, { params: { id: world.ids.source } });
    await world.server.services.jobs.runDue();
    const client = await connect(
      world.server,
      (await makeToken(world.seller, ["data:read"])).secret,
    );
    try {
      const described = structured(
        await client.callTool({
          name: "describe_table",
          arguments: { tableId: world.ids.orders },
        }),
      );
      expect(described).toMatchObject({
        data: { table: { rowEstimate: null, large: false, rowsLimited: true } },
      });
    } finally {
      await client.close();
    }
  });

  it("adds nothing to a query an agent asks about", async () => {
    const client = await connect(
      world.server,
      (await makeToken(world.analyst, ["data:read"])).secret,
    );
    try {
      const checked = structured(
        await client.callTool({
          name: "check_query",
          arguments: {
            query: newQuery(world.ids.source, {
              type: "table",
              schema: "public",
              table: "events",
            }),
          },
        }),
      ) as { ok: boolean; data: { sentence: string } };
      expect(checked.ok).toBe(true);
      expect(checked.data.sentence).not.toMatch(/previous/);
    } finally {
      await client.close();
    }
  });
});

describe("a database from before tables had main times", () => {
  it("has none until its next sync, which finds it", async () => {
    const id = (await events()).id;
    // As the migration leaves a table synced before it.
    await world.server.services.db
      .update(tables)
      .set({ mainTime: null, found: { description: null } })
      .where(eq(tables.id, id));
    expect(await events()).toMatchObject({ mainTime: null, edited: [] });
    expect(await change({ reset: ["mainTime"] })).toMatchObject({ mainTime: null, edited: [] });
    await sync();
    expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
  });
});
