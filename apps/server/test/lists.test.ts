import {
  collectionRoutes,
  dashboardRoutes,
  type Item,
  MAX_DASHBOARD_BYTES,
  MAX_QUESTION_BYTES,
  metadataRoutes,
  newId,
  questionRoutes,
  searchRoutes,
  trashRoutes,
  userRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions } from "../src/db/schema.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Lists come a part at a time, from where the part before ended: search,
 * a collection's items, the trash, people, and a data source's tables. A
 * part judges a bounded number of candidates, so it may hold none while
 * more remain; the list ends only when `nextCursor` is null, and following
 * the cursors gives every visible thing once, in order.
 */

/** Every item of a list, part by part, and the parts' sizes. */
async function everyPart<T>(
  read: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<{ items: T[]; sizes: number[] }> {
  const items: T[] = [];
  const sizes: number[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const part = await read(cursor);
    items.push(...part.items);
    sizes.push(part.items.length);
    if (part.nextCursor === null) return { items, sizes };
    cursor = part.nextCursor;
  }
  throw new Error("The list did not end.");
}

describe("lists read a part at a time", () => {
  let world: World;
  /** Questions the viewer may see, named to sort after many they may not. */
  const seen: string[] = [];

  beforeAll(async () => {
    world = await buildWorld();
    // 1,100 questions in Finance, which the viewer may not see, all matching "Report".
    const [template] = await world.server.services.db
      .select()
      .from(questions)
      .where(eq(questions.id, world.ids.financeQuestion));
    if (!template) throw new Error("No question to copy.");
    const rows = Array.from({ length: 1100 }, (_, index) => ({
      ...template,
      id: newId(),
      name: `Report ${String(index).padStart(4, "0")}`,
    }));
    for (let start = 0; start < rows.length; start += 200) {
      await world.server.services.db.insert(questions).values(rows.slice(start, start + 200));
    }
    for (const name of ["Report zz one", "Report zz two", "Report zz three"]) {
      const made = await world.admin.ok(questionRoutes.create, {
        body: { name, collectionId: world.ids.shared, query: world.orders() },
      });
      seen.push(made.id);
    }
  }, 120_000);
  afterAll(() => world.server.stop());

  it("never says nothing was found while candidates remain, and finds each once", async () => {
    const parts = await everyPart(async (cursor) =>
      world.viewer.ok(searchRoutes.search, {
        query: { q: "Report", limit: 2, ...(cursor ? { cursor } : {}) },
      }),
    );
    expect(parts.items.map((item) => item.name)).toEqual([
      "Report zz one",
      "Report zz three",
      "Report zz two",
    ]);
    // The first part judged as many candidates as one request may, found none, and went on.
    expect(parts.sizes[0]).toBe(0);
    expect(parts.sizes.at(-1)).toBeLessThanOrEqual(2);
    // An analyst may see them all.
    const all = await everyPart(async (cursor) =>
      world.analyst.ok(searchRoutes.search, {
        query: { q: "Report", limit: 100, ...(cursor ? { cursor } : {}) },
      }),
    );
    expect(all.items).toHaveLength(1103);
    expect(new Set(all.items.map((item) => item.id)).size).toBe(1103);
  });

  it("ranks the name that is the words first, then names starting with them", async () => {
    const { items } = await world.analyst.ok(searchRoutes.search, {
      query: { q: "report zz two", limit: 5 },
    });
    expect(items[0]?.name).toBe("Report zz two");
  });

  it("pages a collection's items, collections first, then the others by name", async () => {
    for (const name of ["Beta", "Alpha"]) {
      await world.admin.ok(collectionRoutes.create, {
        body: { name, parentId: world.ids.shared },
      });
    }
    const parts = await everyPart(async (cursor) =>
      world.analyst.ok(collectionRoutes.items, {
        params: { id: world.ids.shared },
        query: { limit: 3, ...(cursor ? { cursor } : {}) },
      }),
    );
    const names = parts.items.map((item: Item) => `${item.type}:${item.name}`);
    expect(names.slice(0, 2)).toEqual(["collection:Alpha", "collection:Beta"]);
    const rest = parts.items.slice(2).map((item) => item.name.toLowerCase());
    expect(rest).toEqual([...rest].sort());
    expect(new Set(parts.items.map((item) => item.id)).size).toBe(parts.items.length);
    expect(parts.sizes.slice(0, -1).every((size) => size === 3)).toBe(true);
  });

  it("pages the trash, the most recently trashed first", async () => {
    for (const id of seen) {
      const { revision } = await world.admin.ok(questionRoutes.get, { params: { id } });
      await world.admin.ok(questionRoutes.trash, { params: { id }, body: { revision } });
      world.server.clock.advance(1000);
    }
    const parts = await everyPart(async (cursor) =>
      world.admin.ok(trashRoutes.list, { query: { limit: 2, ...(cursor ? { cursor } : {}) } }),
    );
    expect(parts.items.map((item) => item.id)).toEqual([...seen].reverse());
  });

  it("refuses a cursor that is not one it gave", async () => {
    for (const cursor of ["nonsense", Buffer.from('["x"]').toString("base64url")]) {
      await world.admin.fails(trashRoutes.list, { query: { cursor } }, "invalid-request");
    }
  });

  it("pages people, with what was typed and how many match", async () => {
    const first = await world.admin.ok(userRoutes.list, { query: { limit: 2 } });
    expect(first.users).toHaveLength(2);
    expect(first.total).toBe(4);
    const all = await everyPart(async (cursor) => {
      const part = await world.admin.ok(userRoutes.list, {
        query: { limit: 2, ...(cursor ? { cursor } : {}) },
      });
      return { items: part.users, nextCursor: part.nextCursor };
    });
    expect(all.items.map((user) => user.name)).toEqual([
      "Ada Admin",
      "Ana Analyst",
      "Sam Seller",
      "Vic Viewer",
    ]);
    // By a group's name too.
    const sales = await world.admin.ok(userRoutes.list, { query: { q: "sales" } });
    expect(sales.users.map((user) => user.name)).toEqual(["Sam Seller"]);
    expect(sales).toMatchObject({ total: 1, nextCursor: null });
    expect(await world.admin.ok(userRoutes.attributes, {})).toEqual({ names: ["region"] });
    await world.viewer.fails(userRoutes.list, { query: {} }, "forbidden");
  });
});

describe("a data source's tables", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  const listed = async (client: TestClient) =>
    (
      await everyPart(async (cursor) => {
        const part = await client.ok(metadataRoutes.tableList, {
          params: { id: world.ids.source },
          query: { limit: 1, ...(cursor ? { cursor } : {}) },
        });
        return { items: part.tables, nextCursor: part.nextCursor };
      })
    ).items;

  const cases: { who: "admin" | "analyst" | "viewer"; tables: string[] }[] = [
    { who: "admin", tables: ["hr.salaries", "public.customers", "public.orders"] },
    { who: "analyst", tables: ["hr.salaries", "public.customers", "public.orders"] },
    { who: "viewer", tables: ["public.customers", "public.orders"] },
  ];

  it.each(cases)("lists to $who what they may see, without fields", async ({ who, tables }) => {
    const list = await listed(world[who]);
    expect(list.map((table) => `${table.schema}.${table.name}`)).toEqual(tables);
    expect(list.every((table) => !("fields" in table))).toBe(true);
  });

  it("gives one table, or several, with fields, and refuses what the person may not see", async () => {
    const orders = await world.viewer.ok(metadataRoutes.table, {
      params: { id: world.ids.orders },
    });
    expect(orders.fields.map((field) => field.name)).toContain("customer_id");
    await world.viewer.fails(
      metadataRoutes.table,
      { params: { id: world.ids.salaries } },
      "not-found",
    );
    const batch = await world.viewer.ok(metadataRoutes.tableFields, {
      params: { id: world.ids.source },
      body: { tableIds: [world.ids.salaries, world.ids.orders, world.ids.customers] },
    });
    expect(batch.tables.map((table) => table.name)).toEqual(["orders", "customers"]);
    // A foreign key keeps naming a table the person may see.
    const key = batch.tables[0]?.fields.find((field) => field.name === "customer_id");
    expect(key?.foreignKey).toMatchObject({ table: "customers" });
    await world.seller.ok(metadataRoutes.tableFields, {
      params: { id: world.ids.source },
      body: { tableIds: [world.ids.orders] },
    });
  });
});

describe("how large a question or dashboard may be", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("refuses a question past the limit, saying what the limit is", async () => {
    const huge = "x".repeat(MAX_QUESTION_BYTES);
    const error = await world.analyst.fails(
      questionRoutes.create,
      {
        body: {
          name: "Too big",
          collectionId: world.ids.shared,
          query: world.orders(),
          visualization: { type: "table", settings: { note: huge } },
        },
      },
      "invalid-request",
    );
    expect(error.message).toContain("256 KB");
  });

  it("refuses a dashboard past the limit, saying what the limit is", async () => {
    const made = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Big", collectionId: world.ids.shared },
    });
    const text = "y".repeat(9000);
    const cards = Array.from({ length: 130 }, (_, index) => ({
      id: newId(),
      tabId: null,
      kind: "text" as const,
      text,
      x: 0,
      y: index * 2,
      w: 6,
      h: 2,
    }));
    expect(JSON.stringify(cards).length).toBeGreaterThan(MAX_DASHBOARD_BYTES);
    const error = await world.analyst.fails(
      dashboardRoutes.save,
      {
        params: { id: made.id },
        body: {
          revision: made.revision,
          name: made.name,
          description: null,
          parameters: [],
          tabs: [],
          cards,
        },
      },
      "invalid-request",
    );
    expect(error.message).toContain("1,024 KB");
  });
});
