import { collectionRoutes, datasourceRoutes, metadataRoutes, questionRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tables } from "../src/db/schema.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import { createTestServer, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Whether there is any data a person may build a question on, which says
 * where a new question is offered: what the builder's lists would give
 * them, not a grant alone.
 */

const any = async (client: TestClient) => (await client.ok(metadataRoutes.anyToAsk, {})).any;

describe("any data to ask of", () => {
  let counted: CountedDatabase;
  let world: World;
  beforeAll(async () => {
    counted = await openCountedDatabase();
    world = await buildWorld({ database: counted.database });
  });
  afterAll(() => world.server.stop());

  it("is there for whoever may build on a table, and is told from one row", async () => {
    const { admin, analyst, seller, viewer } = world;
    expect(await any(admin)).toBe(true);
    expect(await any(analyst)).toBe(true);
    // One table of the source alone.
    expect(await any(seller)).toBe(true);
    // They see every answer, and may build none.
    expect(await any(viewer)).toBe(false);
    const read = await counted.measure(() => any(analyst));
    expect(read.byTable.tables?.rows).toBe(1);
    expect(read.byTable.questions).toBeUndefined();
  });

  it("is a saved question where no table is shown, and nothing once that is gone too", async () => {
    const { admin, analyst, seller, ids } = world;
    const { db } = world.server.services;
    await db.update(tables).set({ visible: false });
    const read = await counted.measure(() => any(analyst));
    expect(read.value).toBe(true);
    expect(read.byTable.questions?.rows).toBe(1);
    // Every list the builder would show them is empty now.
    for (const id of [ids.shared, ids.finance]) {
      const { revision } = await admin.ok(collectionRoutes.get, { params: { id } });
      await admin.ok(collectionRoutes.trash, { params: { id }, body: { revision } });
    }
    for (const client of [admin, analyst, seller]) {
      const { questions } = await client.ok(metadataRoutes.questions, {
        params: { id: ids.source },
      });
      expect(questions).toEqual([]);
      expect(await any(client)).toBe(false);
    }
    // One in someone's own items is theirs, and an administrator's by going to it alone.
    const own = (await analyst.me()).user.personalCollectionId;
    await analyst.ok(questionRoutes.create, {
      body: { name: "Mine", collectionId: own, query: world.orders() },
    });
    expect(await any(analyst)).toBe(true);
    expect(await any(admin)).toBe(false);
    await db.update(tables).set({ visible: true }).where(eq(tables.id, ids.customers));
    expect(await any(admin)).toBe(true);
    // Only the orders are the seller's to build on, and they are hidden.
    expect(await any(seller)).toBe(false);
  });
});

it("counts tables still being read for the first time, for whoever may build on them", async () => {
  const server = await createTestServer();
  try {
    const admin = await server.setupAdmin();
    const reader = await server.addUser(admin, { email: "reader@example.com", name: "Rea Reader" });
    expect(await any(admin)).toBe(false);
    server.fake.tables = [];
    const { id } = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Empty",
        engine: "fake",
        settings: { host: "shop", database: "shop", password: "right" },
        access: "query",
      },
    });
    expect(await any(admin)).toBe(true);
    expect(await any(reader)).toBe(true);
    await server.services.jobs.runDue();
    // Its first sync has ended, and found nothing.
    expect(await any(admin)).toBe(false);
    expect(await any(reader)).toBe(false);

    // Read again, its tables were known before.
    await admin.ok(datasourceRoutes.sync, { params: { id } });
    expect(await any(admin)).toBe(false);
  } finally {
    await server.stop();
  }
});
